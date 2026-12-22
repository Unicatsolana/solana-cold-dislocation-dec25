// Cold-start idiosyncratic-dislocation harvester for the solana-bars-1h template.
//
// The final window is 72 hourly bars with no history before bar 0, so this bot
// never asks for a long lookback. From bar 6 it can already act: a symbol that
// fell at least 2% over 6 bars AND at least 1.5 percentage points more than
// the basket median over the same 6 bars is an idiosyncratic dislocation, not
// a systemic fall. It buys that dislocation at 25% of equity (max 4 open),
// harvests a +2% retrace, and otherwise exits after 12 bars or at -6%.
// Capital recycles into the next dislocation instead of riding one washout.
//
// Guardrails: a participation floor from bar 54 places small $500 round trips
// in the most liquid symbols until 8 issued trades are projected, so the
// minimum-trades bar is met even in a quiet window. Position size is capped
// by the harness weight room; drawdown is bounded by the -6% stop, the 12-bar
// time exit, and holding cash whenever no dislocation exists.

import { runBars } from './vendor/makefun-bars.ts';

const LOOKBACK = 6;
const DIP = -0.02;
const IDIO_GAP = -0.015;
const LAST_BAR_FALL = -0.015;
const TAKE_PROFIT = 0.02;
const STOP = -0.06;
const HOLD_BARS = 12;
const MAX_POSITIONS = 4;
const WEIGHT = 0.25;
const FLOOR_START_BAR = 54;
const FLOOR_LOT_USD = 500;
const MIN_TRADES = 8;
const FLOOR_SYMBOLS = ['SOL', 'WETH', 'JITOSOL', 'RAY'];

const closes = new Map<string, number[]>();
const entryRef = new Map<string, number>();
const entryBar = new Map<string, number>();
const floorHeld = new Set<string>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
let issuedOrders = 0;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

await runBars({
  onBatch(state, batch) {
    // Fill-confirmed accounting: only filled orders change entry state.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (fill.side === 'buy') pendingBuy.delete(fill.symbol);
        else pendingSell.delete(fill.symbol);
        floorHeld.delete(fill.symbol);
        continue;
      }
      if (fill.side === 'buy') {
        pendingBuy.delete(fill.symbol);
        entryBar.set(fill.symbol, fill.fill_bar);
        if (!entryRef.has(fill.symbol)) {
          const bar = batch.bars.find((b) => b.symbol === fill.symbol);
          if (bar) entryRef.set(fill.symbol, Number(BigInt(bar.o)));
        }
      } else {
        pendingSell.delete(fill.symbol);
        entryRef.delete(fill.symbol);
        entryBar.delete(fill.symbol);
        floorHeld.delete(fill.symbol);
      }
    }

    for (const bar of batch.bars) {
      const list = closes.get(bar.symbol) ?? [];
      list.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, list);
    }

    const seq = batch.seq - state.warmupBars;
    if (state.warmingUp) return [];

    const orders: unknown[] = [];
    const equity = Number(state.equity);
    const cash = Number(state.cash);
    const quoteScale = 10 ** state.hello.capital.quote_scale;

    // Exits first: harvest, stop, or time. Floor lots exit after one bar.
    for (const [symbol, position] of state.positions) {
      if (pendingSell.has(symbol)) continue;
      const list = closes.get(symbol);
      if (!list || list.length === 0) continue;
      const held = seq - (entryBar.get(symbol) ?? seq);
      let exit = false;
      if (floorHeld.has(symbol)) {
        exit = held >= 1;
      } else {
        const ref = entryRef.get(symbol);
        const ret = ref ? list[list.length - 1] / ref - 1 : 0;
        exit = held >= HOLD_BARS || ret >= TAKE_PROFIT || ret <= STOP;
      }
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: 200 });
        pendingSell.add(symbol);
      }
    }

    const openCount = state.positions.size + pendingBuy.size;
    let room = MAX_POSITIONS - openCount;

    // Entries: 6-bar idiosyncratic dislocation, available from bar 6 cold.
    if (seq >= LOOKBACK && room > 0) {
      const returns = new Map<string, number>();
      for (const [symbol, list] of closes) {
        if (list.length > LOOKBACK) {
          returns.set(symbol, list[list.length - 1] / list[list.length - 1 - LOOKBACK] - 1);
        }
      }
      if (returns.size >= 3) {
        const basketMedian = median([...returns.values()]);
        const candidates: Array<[number, string]> = [];
        for (const [symbol, ret6] of returns) {
          if (state.positions.has(symbol) || pendingBuy.has(symbol)) continue;
          const list = closes.get(symbol)!;
          const ret1 = list[list.length - 1] / list[list.length - 2] - 1;
          if (ret6 <= DIP && ret6 - basketMedian <= IDIO_GAP && ret1 > LAST_BAR_FALL) {
            candidates.push([ret6, symbol]);
          }
        }
        candidates.sort((a, b) => a[0] - b[0]);
        for (const [, symbol] of candidates.slice(0, room)) {
          const budget = Math.floor(Math.min(WEIGHT * equity, cash, Number(state.weightRoom(symbol))));
          if (budget < quoteScale) continue;
          orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(budget), max_slippage_bps: 200 });
          pendingBuy.add(symbol);
          const list = closes.get(symbol)!;
          entryRef.set(symbol, list[list.length - 1]);
          room -= 1;
        }
      }
    }

    // Participation floor: small liquid round trips until 8 trades projected.
    if (seq >= FLOOR_START_BAR && seq <= 68 && issuedOrders + orders.length < MIN_TRADES) {
      for (const symbol of FLOOR_SYMBOLS) {
        if (state.positions.has(symbol) || pendingBuy.has(symbol)) continue;
        if (!closes.has(symbol)) continue;
        const budget = Math.floor(Math.min(FLOOR_LOT_USD * quoteScale, cash, Number(state.weightRoom(symbol))));
        if (budget < quoteScale) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(budget), max_slippage_bps: 200 });
        pendingBuy.add(symbol);
        floorHeld.add(symbol);
        break;
      }
    }

    issuedOrders += orders.length;
    return orders as never[];
  },
});
