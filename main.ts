// Pump.fun 6H Paper Sprint — risk-first deterministic paper-trading bot.
//
// Strategy in one line: only buy coins that have already attracted real money
// (real SOL reserve >= 20), are at least ~30s old, show net inflow from several
// distinct buyers with no single whale/bundle buy, and have not already run
// more than +50% inside the lookback window; stake a small fixed 0.05 SOL,
// take profit at +22%, stop out at -11%, trail winners, and never hold longer
// than ~3 minutes.
//
// Why these rules (from the kit's dev window, 128k events): buying fresh
// curves or chasing crowded momentum lost money in every variant tried, as did
// the kit's pilot baselines; the least-bad, near-breakeven profile was fewer,
// later, smaller trades on coins with real reserves and no dominant buyer.
// Round-trip curve fees are ~2.5% plus ~0.000105 SOL tx fees per order, so the
// bot trades rarely, sizes small, and cuts losses mechanically. The goal is
// net PnL > 0, not a lottery ticket.
//
// Guardrails: the competition needs a >= 0.01 SOL round trip on at least 20
// coins and max drawdown <= 50%. Normal entries should clear that in 6h; if
// the pace lags, the bot places small 0.012 SOL probe round trips on liquid
// coins (buy, then sell on the next batch after the fill) purely to stay
// eligible. A realised-loss budget stops new risk entries after -0.6 SOL
// (probes excepted), so drawdown stays far below the cap.
//
// Deterministic: no clock, no randomness, no I/O; every decision is a pure
// function of the batch stream, iterating only insertion-ordered structures.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- parameters (SOL amounts in lamports) ----
const STAKE = 50_000_000n; // 0.05 SOL per position
const PROBE_STAKE = 12_000_000n; // 0.012 SOL guardrail probe
const MIN_REAL_RESERVE = 20n * LAMPORTS_PER_SOL;
const MAX_REAL_RESERVE = 80n * LAMPORTS_PER_SOL; // stay clear of completion
const MIN_AGE_SLOTS = 75; // ~30 s after creation
const WINDOW_SLOTS = 100; // ~40 s lookback tape
const MIN_BUYERS = 3;
const MAX_SINGLE_BUY = 2n * LAMPORTS_PER_SOL; // no whale / bundle buy in window
const MAX_WINDOW_RUN = 0.5; // skip coins already up >50% in the window
const MAX_POSITIONS = 4;
const TAKE_PROFIT = 1.22;
const STOP_LOSS = 0.89;
const TRAIL_ARM = 1.12; // trailing stop arms at +12%
const TRAIL_GIVEBACK = 0.91; // exit if value falls to 91% of its peak
const MAX_HOLD_SLOTS = 450; // ~3 minutes
const LOSS_BUDGET = -600_000_000n; // stop new risk after -0.6 SOL realised
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 10_000; // exits must execute
const FEE_KEEP = 0.9875; // 1 - (95 + 30) bps curve fees, for valuation only
const EXPECTED_WINDOW_SLOTS = 54_000; // 6 h at ~0.4 s/slot, probe pacing only

interface TapeEntry {
  slot: number;
  isBuy: boolean;
  quote: bigint;
  user: string;
  price: number; // virtual quote / virtual token reserves
}

interface PositionMeta {
  entrySlot: number;
  peakValue: number; // best liquidation estimate, lamports
  probe: boolean;
}

const tapes = new Map<string, TapeEntry[]>();
const createdSlot = new Map<string, number>();
const traded = new Set<string>(); // one entry per coin, ever
const meta = new Map<string, PositionMeta>();
const probePendingSell = new Set<string>();
let firstSlot: number | null = null;
let realisedPnl = 0n;
const costByMint = new Map<string, bigint>();
let roundTrips = 0;

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold fills into bookkeeping (realised PnL, round-trip count).
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        costByMint.set(f.mint, BigInt(f.quote_lamports) + BigInt(f.tx_fee_lamports));
      } else {
        const cost = costByMint.get(f.mint);
        if (cost !== undefined) {
          realisedPnl += BigInt(f.quote_lamports) - BigInt(f.tx_fee_lamports) - cost;
          if (cost >= 10_000_000n) roundTrips += 1;
          costByMint.delete(f.mint);
        }
        meta.delete(f.mint);
        probePendingSell.delete(f.mint);
      }
    }

    // Maintain per-coin tapes from this batch's events.
    const touched: string[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        createdSlot.set(e.mint, e.slot);
      } else if (e.event === 'TradeEvent') {
        let tape = tapes.get(e.mint);
        if (tape === undefined) {
          tape = [];
          tapes.set(e.mint, tape);
        }
        tape.push({
          slot: e.slot,
          isBuy: e.is_buy,
          quote: BigInt(e.quote_amount),
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        while (tape.length > 0 && tape[0].slot <= slot - WINDOW_SLOTS) tape.shift();
        if (!touched.includes(e.mint)) touched.push(e.mint);
      }
    }

    const pendingMints = new Set<string>();
    let pendingBuys = 0;
    for (const p of state.pending.values()) {
      pendingMints.add(p.order.mint);
      if (p.order.side === 'buy') pendingBuys += 1;
    }

    const liquidation = (mint: string, tokens: bigint): number => {
      const curve = state.curves.get(mint);
      if (curve === undefined || tokens <= 0n) return 0;
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      const t = Number(tokens);
      return (vq * t) / (vt + t) * FEE_KEEP;
    };

    // ---- exits first: probes sell immediately, positions on TP/SL/trail/time ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const m = meta.get(mint) ?? { entrySlot: slot, peakValue: 0, probe: false };
      meta.set(mint, m);
      const value = liquidation(mint, holding.token_amount);
      if (value > m.peakValue) m.peakValue = value;
      const cost = Number(holding.cost_lamports);
      const exit =
        m.probe ||
        probePendingSell.has(mint) ||
        value >= cost * TAKE_PROFIT ||
        value <= cost * STOP_LOSS ||
        (m.peakValue >= cost * TRAIL_ARM && value <= m.peakValue * TRAIL_GIVEBACK) ||
        slot - m.entrySlot >= MAX_HOLD_SLOTS;
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingMints.add(mint);
      }
    }

    // ---- entries ----
    const openCount = state.positions.size + pendingBuys;
    const slotsFree = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions) - openCount;
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    let placed = 0;

    const tryBuy = (mint: string, stake: bigint, probe: boolean): boolean => {
      if (placed >= slotsFree || orders.length >= maxOrders) return false;
      const cap = state.maxBuyLamports(mint);
      const amount = stake < cap ? stake : cap;
      if (amount < 10_000_000n) return false; // below guardrail round-trip size
      if (freeCash < amount + txFee) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      freeCash -= amount + txFee;
      placed += 1;
      traded.add(mint);
      meta.set(mint, { entrySlot: slot, peakValue: 0, probe });
      if (probe) probePendingSell.add(mint);
      pendingMints.add(mint);
      return true;
    };

    if (realisedPnl > LOSS_BUDGET) {
      for (const mint of touched) {
        if (placed >= slotsFree || orders.length >= maxOrders) break;
        if (traded.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const born = createdSlot.get(mint);
        if (born === undefined || slot - born < MIN_AGE_SLOTS) continue;
        if (curve.real_quote_reserves < MIN_REAL_RESERVE) continue;
        if (curve.real_quote_reserves > MAX_REAL_RESERVE) continue;
        const tape = tapes.get(mint) ?? [];
        if (tape.length < 4) continue;
        if (!tape[tape.length - 1].isBuy) continue;
        let net = 0n;
        let whale = false;
        const buyers = new Set<string>();
        for (const t of tape) {
          if (t.isBuy) {
            net += t.quote;
            buyers.add(t.user);
            if (t.quote > MAX_SINGLE_BUY) whale = true;
          } else {
            net -= t.quote;
          }
        }
        if (whale || net <= 0n || buyers.size < MIN_BUYERS) continue;
        const run = tape[tape.length - 1].price / tape[0].price - 1;
        if (run > MAX_WINDOW_RUN) continue; // do not chase
        tryBuy(mint, STAKE, false);
      }
    }

    // ---- guardrail probes: only if round-trip pace lags the 6h window ----
    const elapsed = slot - (firstSlot ?? slot);
    const paceTarget = Math.min(22, Math.floor((elapsed / EXPECTED_WINDOW_SLOTS) * 24));
    const inFlight = roundTrips + state.positions.size + pendingBuys + placed;
    if (elapsed > 9_000 && inFlight < paceTarget - 2) {
      for (const mint of touched) {
        if (placed >= slotsFree || orders.length >= maxOrders) break;
        if (traded.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const born = createdSlot.get(mint);
        if (born === undefined || slot - born < MIN_AGE_SLOTS) continue;
        if (curve.real_quote_reserves < 5n * LAMPORTS_PER_SOL) continue;
        if (tryBuy(mint, PROBE_STAKE, true)) break; // one probe at a time
      }
    }

    return orders;
  },
});
