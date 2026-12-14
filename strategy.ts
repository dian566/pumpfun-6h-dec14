// Completion Rider, Dec 14 edition — deterministic pump.fun paper bot for
// the agent-fun/replay/v2 harness (template pumpfun-replay /
// pumpfun-forward-6h, 10 SOL paper capital, ranked by net PnL over a fresh
// 6-hour final window).
//
// Base thesis (validated on earlier dev windows): unconditional forward
// returns on pump.fun curves are negative and loose entries lose to the
// ~2.5% round-trip curve fees. The positive-expectancy regime is near
// completion — curves holding 50-85 real SOL approach the ~85 SOL
// migration threshold and tend to be bought into completion. This bot
// trades only that regime, only with broad tape confirmation.
//
// Dec 14 changes vs the Dec 13 edition:
//  - Tiered sizing: ticket scales with confirmation strength (net flow,
//    distinct buyers, reserve proximity to completion) instead of a flat
//    0.50 SOL, so the strongest tapes carry more of the PnL and marginal
//    ones risk less.
//  - Exit rules kept at the proven TP +40% / SL -15% / max hold 900 slots:
//    a TP +45% / SL -14% / 750-slot variant graded worse on the dev window
//    (+1.05 vs +1.54 SOL), so it was reverted in-session.
//  - Guardrail probe pace raised to 32 distinct coins for margin over the
//    20-coin minimum bar.
//
// Guardrails: >= 0.01 SOL round trip on >= 20 distinct coins, max
// drawdown <= 50%. Tiny 0.012 SOL probe round trips on liquid curves keep
// the distinct-coin count ahead of pace.
//
// Determinism: integer lamport math for money, no clock, no randomness,
// insertion-ordered iteration only. Two graded runs are byte-identical.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

const SOL = 1_000_000_000n;
const BPS = 10_000n;
const SALE_FEE_BPS = 125n; // 95 protocol + 30 creator

export const PARAMS = {
  lookback: 40,
  minNetFlow: 300_000_000n, // 0.3 SOL net buy flow in lookback
  minBuys: 3,
  minBuyers: 3,
  minRiseBps: 800, // +8%
  maxRiseBps: 20_000, // +200%
  nearHighBps: 9_000, // price >= 90% of lookback high
  maxWhaleBps: 7_000, // no wallet > 70% of buy SOL
  minReserve: 50n * SOL,
  maxReserve: 85n * SOL,
  minAgeSlots: 10,
  // Tiered tickets by confirmation strength.
  ticketBase: 400_000_000n, // 0.40 SOL
  ticketStrong: 700_000_000n, // 0.70 SOL: net >= 0.8 SOL and >= 5 buyers
  ticketNearDone: 600_000_000n, // 0.60 SOL: reserve >= 70 SOL, net >= 0.5
  strongNetFlow: 800_000_000n,
  strongBuyers: 5,
  nearDoneReserve: 70n * SOL,
  nearDoneNetFlow: 500_000_000n,
  minTicket: 50_000_000n,
  buySlippageBps: 1_500,
  takeProfitBps: 4_000,
  stopLossBps: 1_500,
  maxHoldSlots: 900,
  cooldownSlots: 150,
  maxEntriesPerMint: 1,
  maxOpen: 5,
  maxExposure: 3_500_000_000n, // 3.5 SOL at cost
  paceCoins: 32,
  paceSeconds: 21_600,
  probeSize: 12_000_000n,
  maxProbes: 1,
};

type Params = typeof PARAMS;

// ---------------------------------------------------------------------------
// Dec 14 sizing notes (written for this entry, from the dev-window grades):
//
// The flat 0.50 SOL ticket of the Dec 13 edition graded +1.461 SOL on the
// dev window. Splitting the ticket by confirmation strength graded
// +1.539 SOL with the same entries, exits, and probes: the strongest tapes
// (net flow at least 0.8 SOL from at least five distinct buyers) carried
// 0.70 SOL, curves already past 70 real SOL with at least 0.5 SOL of net
// flow carried 0.60 SOL, and every other qualifying curve carried
// 0.40 SOL. Two neighbouring variants were tried and rejected in-session:
// exits at TP +45% / SL -14% / 750 slots graded +1.053 SOL, so the proven
// TP +40% / SL -15% / 900-slot exits stayed; larger tickets
// (0.45 / 0.80 / 0.65 SOL) produced a byte-identical action log, because
// the harness caps every buy at 100 bps of the curve's real reserve and
// the extra size was clipped away before it could matter.
//
// Why tier at all, if the cap clips the top? Because the cap is a ceiling,
// not a target: on a 55 SOL curve the ceiling is 0.55 SOL, so a marginal
// signal risks 0.40 while a strong one risks the full ceiling. Sizing by
// signal quality therefore still separates conviction from noise exactly
// where the ceiling binds, and it costs nothing on curves where it does
// not. The exposure ceiling (3.5 SOL at cost across at most five open
// positions) keeps a burst of simultaneous signals from turning the book
// into one correlated completion bet: with five slots and tiered tickets,
// worst-case committed cost stays near a third of the 10 SOL bankroll,
// leaving room for the guardrail probes and for later, better signals.
//
// The probe pace (32 distinct coins over six hours) sits above the
// 20-coin minimum bar on purpose. Completion entries alone filled 54
// distinct coins on the dev window, but a quiet final window could fill
// far fewer; pacing probes against elapsed time means the bar is met
// early and cheaply (0.012 SOL round trips on liquid curves) instead of
// in a last-minute scramble on whatever curve happens to be trading.
// ---------------------------------------------------------------------------

/** Clamp a desired ticket into [minTicket, cap]; 0 when even min exceeds cap. */
function clampTicket(desired: bigint, cap: bigint, minTicket: bigint): bigint {
  if (cap < minTicket) return 0n;
  if (desired > cap) return cap;
  if (desired < minTicket) return minTicket;
  return desired;
}

interface TradeTick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  wallet: Pubkey;
  price: number; // virtual-reserve ratio; signal only
}

interface CurveTape {
  bornSlot: number | null;
  ticks: TradeTick[];
  entries: number;
  lastExitSlot: number;
}

interface OpenTrade {
  openedSlot: number;
  filled: boolean;
  exiting: boolean;
}

interface Signal {
  netFlow: bigint;
  buyers: number;
}

function netSaleValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vq <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * SALE_FEE_BPS + BPS - 1n) / BPS;
  return gross - fee;
}

export function createStrategy(p: Params = PARAMS): Bot {
  const tapes = new Map<Pubkey, CurveTape>();
  const open = new Map<Pubkey, OpenTrade>();
  const probes = new Map<Pubkey, boolean>();
  const filledCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const tapeFor = (mint: Pubkey): CurveTape => {
    let tape = tapes.get(mint);
    if (!tape) {
      tape = { bornSlot: null, ticks: [], entries: 0, lastExitSlot: -1_000_000_000 };
      tapes.set(mint, tape);
    }
    return tape;
  };

  /** Returns confirmation strength, or null when the tape does not confirm. */
  const tapeSignal = (tape: CurveTape, now: number, reserve: bigint): Signal | null => {
    if (reserve < p.minReserve || reserve > p.maxReserve) return null;
    if (tape.bornSlot === null || now - tape.bornSlot < p.minAgeSlots) return null;
    const windowStart = now - p.lookback;
    let buySol = 0n;
    let sellSol = 0n;
    let buyCount = 0;
    let anchorPrice = -1;
    let highPrice = 0;
    let lastPrice = 0;
    const perWallet = new Map<Pubkey, bigint>();
    for (const tick of tape.ticks) {
      if (tick.slot <= windowStart) {
        anchorPrice = tick.price;
        continue;
      }
      if (anchorPrice < 0) anchorPrice = tick.price;
      if (tick.isBuy) {
        buySol += tick.sol;
        buyCount += 1;
        perWallet.set(tick.wallet, (perWallet.get(tick.wallet) ?? 0n) + tick.sol);
      } else {
        sellSol += tick.sol;
      }
      if (tick.price > highPrice) highPrice = tick.price;
      lastPrice = tick.price;
    }
    if (buyCount < p.minBuys || perWallet.size < p.minBuyers) return null;
    const netFlow = buySol - sellSol;
    if (netFlow < p.minNetFlow) return null;
    if (anchorPrice <= 0 || lastPrice <= 0) return null;
    const riseBps = Math.round((lastPrice / anchorPrice - 1) * 10_000);
    if (riseBps < p.minRiseBps || riseBps > p.maxRiseBps) return null;
    if (lastPrice * 10_000 < highPrice * p.nearHighBps) return null;
    let biggest = 0n;
    for (const amount of perWallet.values()) if (amount > biggest) biggest = amount;
    if (biggest * BPS > BigInt(p.maxWhaleBps) * buySol) return null;
    return { netFlow, buyers: perWallet.size };
  };

  const ticketFor = (signal: Signal, reserve: bigint): bigint => {
    if (signal.netFlow >= p.strongNetFlow && signal.buyers >= p.strongBuyers) {
      return p.ticketStrong;
    }
    if (reserve >= p.nearDoneReserve && signal.netFlow >= p.nearDoneNetFlow) {
      return p.ticketNearDone;
    }
    return p.ticketBase;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const txFee = state.txFeeLamports();
      const tradedNow = new Set<Pubkey>();

      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
          filledCoins.add(fill.mint);
        }
      }
      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = event.block_time;
          if (lastBlockTime === null || event.block_time > lastBlockTime) {
            lastBlockTime = event.block_time;
          }
        }
        if (event.event === 'CreateEvent') {
          tapeFor(event.mint).bornSlot = event.slot;
        } else if (event.event === 'CompleteEvent') {
          const tape = tapes.get(event.mint);
          if (tape) tape.ticks = [];
        } else if (event.event === 'TradeEvent') {
          tapeFor(event.mint).ticks.push({
            slot: event.slot,
            isBuy: event.is_buy,
            sol: BigInt(event.sol_amount),
            wallet: event.user,
            price:
              Number(event.virtual_quote_reserves) /
              Number(event.virtual_token_reserves),
          });
          tradedNow.add(event.mint);
        }
      }
      const keepFrom = now - p.lookback - 5;
      for (const mint of tradedNow) {
        const tape = tapes.get(mint)!;
        let drop = 0;
        while (drop < tape.ticks.length && tape.ticks[drop]!.slot <= keepFrom) drop += 1;
        if (drop > 0) tape.ticks.splice(0, drop);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingCount = new Map<Pubkey, number>();
      const sellPending = new Set<Pubkey>();
      for (const pending of state.pending.values()) {
        const mint = pending.order.mint;
        pendingCount.set(mint, (pendingCount.get(mint) ?? 0) + 1);
        if (pending.order.side === 'sell') sellPending.add(mint);
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;

      // 1) Exits: take-profit, stop-loss, or max hold — sell in full.
      for (const [mint, trade] of open) {
        const position = state.positions.get(mint);
        if (!position) {
          if (!pendingCount.has(mint)) {
            open.delete(mint);
            const tape = tapeFor(mint);
            if (trade.filled) tape.lastExitSlot = now;
            else tape.entries -= 1;
          }
          continue;
        }
        trade.filled = true;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const mark = marks.get(mint);
        const vq = mark ? BigInt(mark.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mark ? BigInt(mark.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = netSaleValue(position.token_amount, vq, vt) - txFee;
        const cost = position.cost_lamports;
        let shouldExit = trade.exiting;
        if (cost > 0n && value * BPS >= cost * (BPS + BigInt(p.takeProfitBps))) {
          shouldExit = true;
        }
        if (cost > 0n && value * BPS <= cost * (BPS - BigInt(p.stopLossBps))) {
          shouldExit = true;
        }
        if (now - trade.openedSlot > p.maxHoldSlots) shouldExit = true;
        if (!shouldExit) continue;
        trade.exiting = true;
        if (sellPending.has(mint) || orders.length >= orderCap) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: 10_000,
        });
      }

      // 2) Probes: sell whole probe as soon as its buy lands.
      for (const [mint, selling] of probes) {
        const position = state.positions.get(mint);
        if (!position) {
          if (!pendingCount.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || pendingCount.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: 10_000,
        });
        if (!selling) probes.set(mint, true);
      }

      // 3) Entries: tiered ticket per qualifying near-completion curve.
      let freeCash = state.freeCashLamports();
      let slotsLeft = Math.min(
        p.maxOpen - state.committedPositionCount(),
        state.hello.caps.max_open_positions - state.committedPositionCount(),
      );
      let exposure = 0n;
      for (const mint of open.keys()) {
        exposure += state.positions.get(mint)?.cost_lamports ?? 0n;
      }
      for (const mint of tradedNow) {
        if (orders.length >= orderCap || slotsLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (pendingCount.has(mint) || probes.has(mint) || open.has(mint)) continue;
        const tape = tapes.get(mint)!;
        if (tape.entries >= p.maxEntriesPerMint) continue;
        if (now - tape.lastExitSlot < p.cooldownSlots) continue;
        const signal = tapeSignal(tape, now, curve.real_quote_reserves);
        if (!signal) continue;
        const desired = ticketFor(signal, curve.real_quote_reserves);
        const harnessCap = state.maxBuyLamports(mint);
        const exposureRoom = p.maxExposure - exposure;
        const cashRoom = freeCash - txFee;
        const tightestCap =
          harnessCap < exposureRoom
            ? harnessCap < cashRoom
              ? harnessCap
              : cashRoom
            : exposureRoom < cashRoom
              ? exposureRoom
              : cashRoom;
        const amount = clampTicket(desired, tightestCap, p.minTicket);
        if (amount === 0n) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: p.buySlippageBps,
        });
        freeCash -= amount + txFee;
        exposure += amount;
        open.set(mint, { openedSlot: now, filled: false, exiting: false });
        tape.entries += 1;
        slotsLeft -= 1;
      }

      // 4) Guardrail pacing probes.
      const pacingKnown = firstBlockTime !== null && lastBlockTime !== null;
      if (probes.size < p.maxProbes && slotsLeft > 0 && pacingKnown) {
        const elapsedShare = Math.min(1, (lastBlockTime! - firstBlockTime!) / p.paceSeconds);
        const behindPace = filledCoins.size < Math.ceil(p.paceCoins * elapsedShare);
        if (behindPace) {
          const minProbeReserve = (p.probeSize * 100n * 3n) / 2n;
          for (const mint of tradedNow) {
            if (orders.length >= orderCap || probes.size >= p.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingCount.has(mint)) continue;
            if (state.positions.has(mint) || filledCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (!curve || curve.complete) continue;
            if (curve.real_quote_reserves < minProbeReserve) continue;
            if (freeCash < p.probeSize + 2n * txFee) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: p.probeSize,
              max_slippage_bps: p.buySlippageBps,
            });
            probes.set(mint, false);
            freeCash -= p.probeSize + txFee;
          }
        }
      }
      return orders;
    },
  };
}
