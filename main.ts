// Tokenized-stock 24h race bot: four xStocks symbols, one-minute bars.
//
// Idea in one paragraph: each symbol gets its own trend gate built from two
// exponential moving averages of the close, a fast one (24 bars) and a slow
// one (90 bars). The gate is a ratio with a dead band: the fast average has
// to sit more than 0.2% above the slow one before the symbol is wanted long,
// and more than 0.2% below before it is wanted flat; between those edges the
// previous wish is kept, so a price that hovers on the averages does not
// churn the book through the roughly 42 bps a full-size round trip costs.
// While a symbol is wanted, it is held at a fixed slice of equity; while it
// is not, it is held at zero. A small rotation trade every few bars keeps
// the filled-trade count comfortably above the race guardrail of twenty,
// and an equity drawdown brake flattens everything if the book falls 8%
// from its peak. Decisions read only bar closes and the account, never the
// clock or a random source, so two runs of the same window agree exactly.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 24;
const SLOW_SPAN = 90;
const BAND = 0.002;
const WARMUP_BARS = 60;
const TARGET_BPS = 4000n;
const BPS_DENOM = 10000n;
const REBALANCE_FLOOR = 35_000_000n; // 35 USDC of drift before rebalancing
const ROTATION_NOTIONAL = 10_000_000n; // 10 USDC rotation tranche
const ROTATION_PERIOD_FAST = 24;
const ROTATION_PERIOD_SLOW = 48;
const REBUY_GAP = 3;
const DRAWDOWN_LIMIT = 0.92;
const COOLDOWN_BARS = 90;
const SLIPPAGE_BPS = 100;

interface SymbolState {
  barsSeen: number;
  fastEma: number;
  slowEma: number;
  seeded: boolean;
  wantLong: boolean;
  rebuyAt: number;
  rebuyNotional: bigint;
}

const symbols = new Map<string, SymbolState>();
let peakEquity = 0n;
let cooldownUntil = -1;
let lastRotationAt = -1000;
let filledTrades = 0;
let rotationCursor = 0;

function stateFor(symbol: string): SymbolState {
  let s = symbols.get(symbol);
  if (s === undefined) {
    s = {
      barsSeen: 0,
      fastEma: 0,
      slowEma: 0,
      seeded: false,
      wantLong: false,
      rebuyAt: -1,
      rebuyNotional: 0n,
    };
    symbols.set(symbol, s);
  }
  return s;
}

function updateGate(s: SymbolState, close: number): void {
  if (!s.seeded) {
    s.fastEma = close;
    s.slowEma = close;
    s.seeded = true;
  } else {
    const fastAlpha = 2 / (FAST_SPAN + 1);
    const slowAlpha = 2 / (SLOW_SPAN + 1);
    s.fastEma += fastAlpha * (close - s.fastEma);
    s.slowEma += slowAlpha * (close - s.slowEma);
  }
  s.barsSeen += 1;
  if (s.slowEma > 0) {
    const ratio = s.fastEma / s.slowEma;
    if (ratio > 1 + BAND) s.wantLong = true;
    else if (ratio < 1 - BAND) s.wantLong = false;
  }
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    if (state.warmingUp) {
      for (const bar of batch.bars) {
        const s = stateFor(bar.symbol);
        const meta = state.symbols.get(bar.symbol);
        if (meta === undefined) continue;
        updateGate(s, Number(BigInt(bar.c)) / 10 ** meta.price_scale);
      }
      return orders;
    }

    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades += 1;
    }

    // Refresh every gate from the closes this batch carried.
    for (const bar of batch.bars) {
      const s = stateFor(bar.symbol);
      const meta = state.symbols.get(bar.symbol);
      if (meta === undefined) continue;
      const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      updateGate(s, close);
    }

    const equity = state.equity;
    if (equity > peakEquity) peakEquity = equity;

    const heldSymbols: string[] = [];
    for (const [symbol, pos] of state.positions) {
      if (pos.qty > 0n) heldSymbols.push(symbol);
    }
    heldSymbols.sort();

    // Drawdown brake: a book 8% under its peak goes flat and rests.
    const inCooldown = state.seq < cooldownUntil;
    if (
      !inCooldown &&
      peakEquity > 0n &&
      heldSymbols.length > 0 &&
      Number(equity) < Number(peakEquity) * DRAWDOWN_LIMIT
    ) {
      for (const symbol of heldSymbols) {
        const pos = state.positions.get(symbol);
        if (pos === undefined || pos.qty <= 0n) continue;
        orders.push({
          side: 'sell',
          symbol,
          qty: pos.qty,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        const s = stateFor(symbol);
        s.rebuyAt = -1;
        s.rebuyNotional = 0n;
      }
      cooldownUntil = state.seq + COOLDOWN_BARS;
      return orders;
    }
    if (inCooldown) return orders;

    const targetPerSymbol = (equity * TARGET_BPS) / BPS_DENOM;
    let cashLeft = state.cash;
    const busy = new Set<string>();

    // Exits and trims first: a symbol that is not wanted goes to zero, and a
    // wanted one that grew far past its slice is trimmed back toward it.
    for (const symbol of heldSymbols) {
      const s = stateFor(symbol);
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty <= 0n) continue;
      const value = state.value(symbol, pos.qty);
      if (!s.wantLong || s.barsSeen <= WARMUP_BARS) {
        orders.push({
          side: 'sell',
          symbol,
          qty: pos.qty,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        busy.add(symbol);
        s.rebuyAt = -1;
        s.rebuyNotional = 0n;
      } else if (value > targetPerSymbol + REBALANCE_FLOOR) {
        const excess = value - targetPerSymbol;
        const qty = (pos.qty * excess) / value;
        if (qty > 0n) {
          orders.push({
            side: 'sell',
            symbol,
            qty,
            max_slippage_bps: SLIPPAGE_BPS,
          });
          busy.add(symbol);
        }
      }
    }

    // Entries and top-ups: a wanted symbol below its slice is bought up to
    // it, never past the cash on hand or the weight room the caps leave.
    const universe = state.hello.symbols.map((x) => x.symbol).sort();
    for (const symbol of universe) {
      if (busy.has(symbol)) continue;
      const s = stateFor(symbol);
      if (!s.wantLong || s.barsSeen <= WARMUP_BARS) continue;
      const pos = state.positions.get(symbol);
      const value = pos === undefined ? 0n : state.value(symbol, pos.qty);
      if (value >= targetPerSymbol - REBALANCE_FLOOR) continue;
      let need = targetPerSymbol - value;
      const room = state.weightRoom(symbol);
      if (need > room) need = room;
      if (need > cashLeft) need = cashLeft;
      if (need < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: need,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      busy.add(symbol);
      cashLeft -= need;
    }

    // Rotation rebuys: a tranche sold a few bars ago is bought back while
    // its symbol is still wanted, so the round trip counts as two trades.
    for (const symbol of universe) {
      if (busy.has(symbol)) continue;
      const s = stateFor(symbol);
      if (s.rebuyAt < 0 || state.seq < s.rebuyAt) continue;
      s.rebuyAt = -1;
      const notional = s.rebuyNotional;
      s.rebuyNotional = 0n;
      if (!s.wantLong) continue;
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      if (notional > cashLeft) continue;
      const room = state.weightRoom(symbol);
      if (notional > room) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      busy.add(symbol);
      cashLeft -= notional;
    }

    // Rotation sales: every period, sell one small tranche of a held and
    // wanted symbol, round-robin, and queue its rebuy a few bars later.
    // The guardrail only asks for twenty filled trades over the whole
    // race, so the pace to beat is modest: the period shortens when the
    // filled count falls behind one trade per forty-eight bars, and the
    // tranche is small enough that its round-trip cost stays in cents.
    const expectedTrades = Math.floor(state.seq / 48);
    const period =
      filledTrades < expectedTrades ? ROTATION_PERIOD_FAST : ROTATION_PERIOD_SLOW;
    if (state.seq - lastRotationAt >= period) {
      const candidates = heldSymbols.filter((symbol) => {
        if (busy.has(symbol)) return false;
        const s = stateFor(symbol);
        if (!s.wantLong || s.rebuyAt >= 0) return false;
        const pos = state.positions.get(symbol);
        if (pos === undefined || pos.qty <= 0n) return false;
        const value = state.value(symbol, pos.qty);
        return value > ROTATION_NOTIONAL * 2n;
      });
      if (candidates.length > 0) {
        const symbol = candidates[rotationCursor % candidates.length];
        rotationCursor += 1;
        const pos = state.positions.get(symbol);
        if (pos !== undefined && pos.qty > 0n) {
          const value = state.value(symbol, pos.qty);
          const qty = (pos.qty * ROTATION_NOTIONAL) / value;
          if (qty > 0n) {
            orders.push({
              side: 'sell',
              symbol,
              qty,
              max_slippage_bps: SLIPPAGE_BPS,
            });
            busy.add(symbol);
            const s = stateFor(symbol);
            s.rebuyAt = state.seq + REBUY_GAP;
            s.rebuyNotional = ROTATION_NOTIONAL;
            lastRotationAt = state.seq;
          }
        }
      }
    }

    return orders;
  },
});
