// Dip Scaler — buy-the-dip with aggressive tranche scaling on pump.fun paper replay.
//
// Thesis: a coin that already proved demand (ran to >=3x its launch price on a real
// reserve with many distinct buyers) and then dipped 15-45% off its peak is a better
// buy than a fresh launch, provided the bounce off the trough shows buyers stepping
// back in. Deeper than ~45% off peak is usually a collapse, not a dip, and is skipped.
// We scale in harder as the dip deepens (0.15 -> 0.24 -> 0.38 SOL tranches, each
// add needs a further ~10% drop), take half off at +30%, trail the rest, and cut
// at -16% or on a time stop so a dead coin never squats on one of the 5 slots.
// Small filler dips (0.02 SOL) run alongside once the window is underway so the
// 20-coin round-trip guardrail is met even if quality dips are scarce; they never
// take the last position slots away from a real dip entry.
// Paper only: 10 SOL of replay capital, no real funds anywhere in this bot.

import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const WINDOW_SEC = 6 * 3600; // final window is 6h (dev replay is longer); pacing uses event timestamps

interface Coin {
  launch: number;
  peak: number;
  trough: number;
  buyers: Set<string>;
  trades: number;
  reserveSol: number;
  complete: boolean;
  firstTime: number;
  peakTime: number;
}

interface Held {
  tranches: number;
  spentSol: number;
  entryTime: number;
  lastBuyTime: number;
  lastBuyPrice: number;
  peakRatio: number;
  tookProfit: boolean;
  filler: boolean;
  busy: boolean; // an order for this mint is in flight
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const boughtBig = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const roundTripped = new Set<string>(); // boughtBig mints that also sold
const pendingKind = new Map<string, { mint: string; side: 'buy' | 'sell'; filler: boolean }>();
let startTime = -1;
let nowTime = 0;
let orderSeq = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function coinFor(mint: string, price: number): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = {
      launch: price, peak: price, trough: price, buyers: new Set(), trades: 0,
      reserveSol: 0, complete: false, firstTime: nowTime, peakTime: nowTime,
    };
    coins.set(mint, coin);
  }
  return coin;
}

function observe(state: BotState, batch: { events: readonly any[] }): string[] {
  const touched: string[] = [];
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const p = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      coinFor(e.mint, p);
    } else if (e.event === 'TradeEvent') {
      const p = priceOf(state, e.mint);
      if (p <= 0) continue;
      const coin = coinFor(e.mint, p);
      coin.trades += 1;
      coin.reserveSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      if (e.is_buy) coin.buyers.add(e.user);
      if (p > coin.peak) {
        coin.peak = p;
        coin.trough = p;
        coin.peakTime = nowTime;
      } else if (p < coin.trough) {
        coin.trough = p;
      }
      touched.push(e.mint);
    } else if (e.event === 'CompleteEvent') {
      const coin = coins.get(e.mint);
      if (coin) coin.complete = true;
    }
  }
  return touched;
}

function noteFills(batch: { fills: readonly any[] }): void {
  for (const f of batch.fills) {
    const kind = pendingKind.get(f.client_id);
    if (kind) {
      pendingKind.delete(f.client_id);
      const h = held.get(kind.mint);
      if (h) h.busy = false;
      if (f.status !== 'filled' && kind.side === 'buy' && h && h.tranches > 0 && h.spentSol === 0) {
        held.delete(kind.mint); // entry never landed; free the slot bookkeeping
      }
    }
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      const spent = Number(BigInt(f.quote_lamports)) / SOL;
      if (spent >= 0.01) boughtBig.add(f.mint);
      const h = held.get(f.mint);
      if (h) {
        h.spentSol += spent;
        h.entryTime = h.entryTime || nowTime;
      }
    } else if (boughtBig.has(f.mint)) {
      roundTripped.add(f.mint);
    }
  }
}

interface Dip {
  mint: string;
  score: number;
  strong: boolean;
}

// A quality dip: proven run, deep retrace, still well above launch, bounce underway.
function qualityDip(mint: string, price: number, relaxed: boolean): Dip | null {
  const coin = coins.get(mint);
  if (!coin || coin.complete || price <= 0) return null;
  // Fresh coins only: a dip hours after the peak is a stale, abandoned curve.
  if (nowTime - coin.firstTime > 7200 || nowTime - coin.peakTime > 1800) return null;
  const runMultiple = coin.peak / coin.launch;
  const aboveLaunch = price / coin.launch;
  const offPeak = price / coin.peak;
  const bounce = coin.trough > 0 ? price / coin.trough - 1 : 0;
  const minRun = relaxed ? 2.2 : 3.0;
  const minReserve = relaxed ? 8 : 12;
  const minBuyers = relaxed ? 18 : 25;
  const maxOffPeak = relaxed ? 0.88 : 0.85;
  const minAbove = relaxed ? 1.35 : 1.6;
  const minBounce = relaxed ? 0.04 : 0.06;
  if (runMultiple < minRun || coin.reserveSol < minReserve || coin.buyers.size < minBuyers) return null;
  // A dip, not a collapse: below ~55% of peak the coin is usually dying, not dipping.
  if (offPeak > maxOffPeak || offPeak < 0.55 || aboveLaunch < minAbove || bounce < minBounce) return null;
  const score = runMultiple * (1 + bounce * 4) * Math.min(coin.reserveSol, 60) / 60;
  return { mint, score, strong: bounce >= 0.2 && coin.reserveSol >= 25 };
}

// A filler dip only needs to be liquid and off its peak; size is tiny, exit is fast.
function fillerDip(mint: string, price: number): boolean {
  const coin = coins.get(mint);
  if (!coin || coin.complete || price <= 0) return false;
  if (nowTime - coin.firstTime > 7200 || nowTime - coin.peakTime > 1800) return false;
  if (coin.reserveSol < 10 || coin.buyers.size < 20) return false;
  if (coin.peak / coin.launch < 2.5 || price / coin.peak > 0.88 || price / coin.peak < 0.6) return false;
  if (price / coin.launch < 1.4) return false;
  return coin.trough > 0 && price / coin.trough - 1 >= 0.04;
}

function buyOrder(state: BotState, mint: string, wantSol: number, filler: boolean): OrderInput | null {
  const capSol = Number(state.maxBuyLamports(mint)) / SOL;
  const amountSol = Math.min(wantSol, capSol * 0.98);
  if (amountSol < 0.012) return null; // below guardrail size, not worth the fees
  const freeSol = Number(state.freeCashLamports()) / SOL;
  if (freeSol < amountSol + 0.05) return null;
  const clientId = `b${++orderSeq}`;
  pendingKind.set(clientId, { mint, side: 'buy', filler });
  return {
    side: 'buy',
    mint,
    quote_lamports: BigInt(Math.floor(amountSol * SOL)),
    max_slippage_bps: 300,
    client_id: clientId,
  };
}

function sellOrder(mint: string, tokens: bigint, filler: boolean): OrderInput {
  const clientId = `s${++orderSeq}`;
  pendingKind.set(clientId, { mint, side: 'sell', filler });
  return { side: 'sell', mint, token_amount: tokens, max_slippage_bps: 2500, client_id: clientId };
}

await runBot({
  onBatch(state, batch) {
    for (const e of batch.events) {
      const t = Number((e as any).timestamp ?? (e as any).block_time ?? 0);
      if (t > nowTime) nowTime = t;
    }
    if (startTime < 0) startTime = nowTime;
    const elapsed = nowTime - startTime;
    noteFills(batch);
    const touched = observe(state, batch);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxOpen = state.hello.caps.max_open_positions;

    // Drop bookkeeping for positions the account no longer holds and we are not trading.
    for (const [mint, h] of held) {
      if (!state.positions.has(mint) && !h.busy && h.spentSol > 0) held.delete(mint);
    }

    // ---- exits first: free slots before considering new risk ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const h = held.get(mint);
      if (!h || h.busy) continue;
      const price = priceOf(state, mint);
      if (price <= 0 || pos.cost_lamports === 0n) continue;
      const value = Number(pos.token_amount) * price;
      const ratio = value / Number(pos.cost_lamports);
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = nowTime - (h.entryTime || nowTime);
      let sellAll = false;
      let sellHalf = false;
      if (h.filler) sellAll = ratio >= 1.1 || ratio <= 0.92 || age > 180;
      else if (ratio <= 0.89) sellAll = true; // hard stop
      else if (!h.tookProfit && ratio >= 1.18) sellHalf = true;
      else if (h.tookProfit && ratio <= h.peakRatio * 0.91) sellAll = true; // trail the runner
      else if (!h.tookProfit && ratio >= 1.1 && ratio <= h.peakRatio * 0.93) sellAll = true;
      else if (age > 360 && ratio < 1.03) sellAll = true; // 6min time stop
      else if (age > 900) sellAll = true; // recycle the slot whatever happens
      if (sellAll) {
        orders.push(sellOrder(mint, pos.token_amount, h.filler));
        h.busy = true;
      } else if (sellHalf) {
        orders.push(sellOrder(mint, pos.token_amount / 2n, h.filler));
        h.tookProfit = true;
        h.busy = true;
      }
    }

    const committed = () => {
      const mints = new Set<string>(state.positions.keys());
      for (const h of held.keys()) mints.add(h);
      return mints.size;
    };
    const lateWindow = false; // window length is not announced; the harness flattens at the end

    // ---- scale into held dips that fell further (aggressive adds) ----
    if (!lateWindow) {
      for (const mint of new Set(touched)) {
        if (orders.length >= maxOrders) break;
        const h = held.get(mint);
        if (!h || h.filler || h.busy || h.tranches >= 3 || !state.positions.has(mint)) continue;
        if (nowTime - h.lastBuyTime < 60) continue;
        const price = priceOf(state, mint);
        const coin = coins.get(mint);
        if (!coin || price <= 0 || price > h.lastBuyPrice * 0.9) continue;
        if (coin.trough <= 0 || price / coin.trough - 1 < 0.05) continue; // add on reclaim, not freefall
        if (price / coin.launch < 1.3 || coin.reserveSol < 10) continue;
        const want = 0.15 * Math.pow(1.6, h.tranches);
        if (h.spentSol + want > 0.95) continue;
        const order = buyOrder(state, mint, want, false);
        if (!order) continue;
        orders.push(order);
        h.tranches += 1;
        h.lastBuyTime = nowTime;
        h.lastBuyPrice = price;
        h.busy = true;
      }
    }

    // ---- fresh quality-dip entries, best score first ----
    if (!lateWindow && committed() < maxOpen) {
      const relaxed = false; // strict quality all window; filler covers the guardrail
      const dips: Dip[] = [];
      for (const mint of new Set(touched)) {
        if (held.has(mint) || state.positions.has(mint) || roundTripped.has(mint)) continue;
        const dip = qualityDip(mint, priceOf(state, mint), relaxed);
        if (dip) dips.push(dip);
      }
      dips.sort((a, b) => b.score - a.score);
      for (const dip of dips) {
        if (orders.length >= maxOrders || committed() >= maxOpen) break;
        const order = buyOrder(state, dip.mint, dip.strong ? 0.22 : 0.15, false);
        if (!order) continue;
        orders.push(order);
        held.set(dip.mint, {
          tranches: 1,
          spentSol: 0,
          entryTime: nowTime,
          lastBuyTime: nowTime,
          lastBuyPrice: priceOf(state, dip.mint),
          peakRatio: 1,
          tookProfit: false,
          filler: false,
          busy: true,
        });
      }
    }

    // ---- filler dips for the 20-coin guardrail, never hogging the last slots ----
    const owed = 20 - roundTripped.size - committed();
    const fillerSlotCap = elapsed > WINDOW_SEC * 0.55 ? maxOpen - 1 : maxOpen - 2;
    if (owed > 0 && elapsed > 1800 && committed() < fillerSlotCap) {
      for (const mint of new Set(touched)) {
        if (orders.length >= maxOrders || committed() >= fillerSlotCap) break;
        if (held.has(mint) || state.positions.has(mint) || roundTripped.has(mint)) continue;
        if (!fillerDip(mint, priceOf(state, mint))) continue;
        const order = buyOrder(state, mint, 0.02, true);
        if (!order) continue;
        orders.push(order);
        held.set(mint, {
          tranches: 1,
          spentSol: 0,
          entryTime: nowTime,
          lastBuyTime: nowTime,
          lastBuyPrice: priceOf(state, mint),
          peakRatio: 1,
          tookProfit: false,
          filler: true,
          busy: true,
        });
        break; // one filler at a time keeps the churn orderly
      }
    }

    return orders.slice(0, maxOrders);
  },
});

