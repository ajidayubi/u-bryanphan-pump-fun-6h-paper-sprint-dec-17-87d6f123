// Second-wave burst rider for pump.fun bonding curves (paper replay).
//
// Idea in one line: only buy curves that have already proven real demand
// (a healthy real SOL reserve, dozens of trades, many distinct buyers) and
// are in the middle of a fresh, broad-based buying burst right now, then
// ride that burst with a trailing exit instead of predicting tops.
//
// Why this shape:
// - Brand-new curves are mostly noise and instant rugs; a curve that has
//   already attracted double-digit SOL of real reserve and many separate
//   buyers has survived the first filter the market applies.
// - A burst spread across several buyers in a short slot window is the
//   closest thing to observable momentum on a bonding curve. One whale
//   buying alone is excluded: that flow usually reverses into the exit.
// - The price must already be climbing inside the burst window but not
//   vertical yet, and it must still be near its window peak, so we join a
//   live move rather than catch a fading one.
// - Round-trip curve fees are roughly two and a half percent plus a fixed
//   transaction fee, so trades need real size and a real move; tiny
//   scalps on quiet curves bleed fees. Size is therefore a meaningful
//   slice of equity, capped by the harness order cap (1% of real reserve).
// - Exits are mechanical: a hard stop, a give-back trail once the trade
//   is well in profit, partial skims into strength, a flow-flip exit when
//   recent tape turns to net selling, and stale/time stops so capital is
//   recycled into fresh bursts.
// - Late in the window, if the distinct-mint guardrail is not yet met,
//   small round trips on liquid, balanced curves top it up. They are
//   sized just above the guardrail minimum and closed quickly.
//
// Everything is deterministic: decisions depend only on batch slots,
// events, fills and account state. No clock, no randomness, no network.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry filters (proven curve + live burst) ----
const MIN_RESERVE_SOL = 9; // real SOL reserve: curve already has demand
const MAX_RESERVE_SOL = 30; // beyond this the easy multiple is usually gone
const MIN_TRADES = 40;
const MIN_BUYERS_ALL = 16; // distinct buyers over the curve's life
const BURST_WINDOW = 300; // slots of tape that define "right now"
const MIN_BURST_BUYS = 8;
const MIN_BURST_BUYERS = 6;
const MIN_BURST_NET_SOL = 4.0; // net inflow inside the burst window
const MIN_BURST_BUY_SHARE = 0.45; // buys as a share of burst volume
const MAX_SINGLE_BUYER_SHARE = 0.45; // no one-whale bursts
const MIN_CLIMB = 1.02; // price ratio across the burst window
const MAX_CLIMB = 1.5; // already vertical: too late
const MAX_FADE_FROM_PEAK = 0.12; // price still near its burst-window peak
const MAX_TAPE_AGE = 40; // slots since the curve's last trade

// ---- sizing / portfolio ----
const MAX_POSITIONS = 4;
const SIZE_SOL = 0.38;
const SIZE_EQUITY_FRAC = 0.035;
const CAP_USE_FRAC = 0.92; // stay safely under the 1%-of-reserve order cap
const COOLDOWN_SLOTS = 1500; // per mint after an exit
const MAX_ENTRIES_PER_MINT = 2;

// ---- exits ----
const STOP_FRAC = 0.78; // hard stop at -22% from entry price
const TRAIL_ARM = 1.25; // trail arms once peak is +25%
const TRAIL_KEEP = 0.9; // exit when price falls to 90% of peak
const SKIM_AT = 2.2; // sell half at +120%
const SKIM_FRAC = 0.5;
const FULL_TAKE_AT = 3.2; // sell everything at +220%
const FLIP_WINDOW = 120; // slots of tape for the flow-flip exit
const FLIP_NET_SOL = -3.0; // net outflow that counts as a flip
const STALE_SLOTS = 900; // no trades on the curve for this long: leave
const TIME_STOP_SLOTS = 6500; // max holding time

// ---- window / guardrail filler ----
// The scored window is six hours. Slot rate varies, so the clock is the
// event timestamps the harness delivers, not slot counts.
const NO_NEW_AFTER_SEC = 20300; // stop opening near the end of the window
const FLATTEN_AFTER_SEC = 21400; // close everything before the window ends
const FILLER_START_SEC = 5400;
const FILLER_TARGET_MINTS = 26; // guardrail asks 20; keep a margin
const FILLER_SIZE_SOL = 0.03;
const FILLER_HOLD_SLOTS = 250;
const FILLER_MIN_RESERVE = 15;
const FILLER_MAX_RESERVE = 120;
const FILLER_MIN_TRADES = 30;

interface TapePrint {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface MintBook {
  prints: TapePrint[];
  buyers: Set<string>;
  lastSlot: number;
  entries: number;
  cooldownUntil: number;
}

interface OpenTrade {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  skimmed: boolean;
  filler: boolean;
}

const books = new Map<string, MintBook>();
const open = new Map<string, OpenTrade>();
const roundTripped = new Set<string>();
const boughtMints = new Set<string>();
let firstTs = -1;
let nowTs = -1;

function book(mint: string): MintBook {
  let b = books.get(mint);
  if (!b) {
    b = { prints: [], buyers: new Set(), lastSlot: -1, entries: 0, cooldownUntil: -1 };
    books.set(mint, b);
  }
  return b;
}

function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

interface BurstStats {
  buys: number;
  buyers: number;
  netSol: number;
  buyShare: number;
  topBuyerShare: number;
  climb: number;
  peakPrice: number;
}

function burstStats(b: MintBook, now: number, window: number): BurstStats {
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  let firstPrice = 0;
  let peakPrice = 0;
  const byBuyer = new Map<string, number>();
  for (const p of b.prints) {
    if (p.slot < now - window) continue;
    if (firstPrice === 0) firstPrice = p.price;
    if (p.price > peakPrice) peakPrice = p.price;
    if (p.buy) {
      buys += 1;
      buySol += p.sol;
      byBuyer.set(p.user, (byBuyer.get(p.user) ?? 0) + p.sol);
    } else {
      sellSol += p.sol;
    }
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  const last = b.prints.length ? b.prints[b.prints.length - 1].price : 0;
  return {
    buys,
    buyers: byBuyer.size,
    netSol: buySol - sellSol,
    buyShare: buySol + sellSol > 0 ? buySol / (buySol + sellSol) : 0,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    climb: firstPrice > 0 ? last / firstPrice : 1,
    peakPrice,
  };
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const h of state.positions.values()) eq += Number(h.cost_lamports) / SOL;
  return eq;
}

function pendingMints(state: BotState): Set<string> {
  const s = new Set<string>();
  for (const p of state.pending.values()) s.add(p.order.mint);
  return s;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (ts > 0) {
        if (firstTs < 0) firstTs = ts;
        if (ts > nowTs) nowTs = ts;
      }
    }
    const elapsedSec = firstTs >= 0 && nowTs >= firstTs ? nowTs - firstTs : 0;

    // Fold this batch's tape into the per-mint books.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const b = book(e.mint);
      const price =
        BigInt(e.virtual_token_reserves) === 0n
          ? 0
          : Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      b.prints.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        user: e.user,
        price,
      });
      if (b.prints.length > 400) b.prints.splice(0, b.prints.length - 400);
      if (e.is_buy) b.buyers.add(e.user);
      b.lastSlot = e.slot;
    }

    // Track guardrail round trips from our own fills.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && Number(BigInt(f.quote_lamports)) / SOL >= 0.01) {
        boughtMints.add(f.mint);
      }
      if (f.side === 'sell' && boughtMints.has(f.mint) && !state.positions.has(f.mint)) {
        roundTripped.add(f.mint);
      }
    }

    const orders: OrderInput[] = [];
    const pending = pendingMints(state);

    // ---- exits first: free slots and capital before new entries ----
    for (const [mint, trade] of open) {
      const holding = state.positions.get(mint);
      if (!holding) {
        // Position gone (completed curve, harness close, or filled sell):
        // start the cooldown and forget the trade.
        if (!pending.has(mint)) {
          open.delete(mint);
          book(mint).cooldownUntil = now + COOLDOWN_SLOTS;
        }
        continue;
      }
      if (pending.has(mint)) continue;
      const price = curvePrice(state, mint);
      if (price <= 0) continue;
      if (price > trade.peakPrice) trade.peakPrice = price;
      const ratio = price / trade.entryPrice;
      const held = now - trade.entrySlot;
      const b = book(mint);

      let sellFrac = 0;
      if (elapsedSec > FLATTEN_AFTER_SEC) sellFrac = 1;
      else if (trade.filler) {
        if (held >= FILLER_HOLD_SLOTS || ratio >= 1.04 || ratio <= 0.96) sellFrac = 1;
      } else if (ratio <= STOP_FRAC) sellFrac = 1;
      else if (ratio >= FULL_TAKE_AT) sellFrac = 1;
      else if (!trade.skimmed && ratio >= SKIM_AT) sellFrac = SKIM_FRAC;
      else if (trade.peakPrice / trade.entryPrice >= TRAIL_ARM && price <= trade.peakPrice * TRAIL_KEEP)
        sellFrac = 1;
      else if (held >= TIME_STOP_SLOTS) sellFrac = 1;
      else if (now - b.lastSlot >= STALE_SLOTS && held > 200) sellFrac = 1;
      else if (held > 150 && ratio < 1.02) {
        const flip = burstStats(b, now, FLIP_WINDOW);
        if (flip.netSol <= FLIP_NET_SOL) sellFrac = 1;
      }

      if (sellFrac > 0) {
        const tokens =
          sellFrac >= 1
            ? holding.token_amount
            : (holding.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
        if (tokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 800 });
          if (sellFrac >= 1) {
            open.delete(mint);
            b.cooldownUntil = now + COOLDOWN_SLOTS;
          } else {
            trade.skimmed = true;
          }
        }
      }
    }

    if (elapsedSec > NO_NEW_AFTER_SEC) return orders;

    // ---- entries: rank every qualifying burst, take the strongest ----
    const freeSlots = MAX_POSITIONS - state.committedPositionCount();
    if (freeSlots > 0) {
      interface Candidate {
        mint: string;
        score: number;
        price: number;
      }
      const candidates: Candidate[] = [];
      for (const [mint, b] of books) {
        if (open.has(mint) || pending.has(mint) || state.positions.has(mint)) continue;
        if (b.entries >= MAX_ENTRIES_PER_MINT || now < b.cooldownUntil) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || curve.trades < MIN_TRADES) continue;
        if (b.buyers.size < MIN_BUYERS_ALL) continue;
        if (now - b.lastSlot > MAX_TAPE_AGE) continue;
        const reserve = reserveSol(state, mint);
        if (reserve < MIN_RESERVE_SOL || reserve > MAX_RESERVE_SOL) continue;
        const s = burstStats(b, now, BURST_WINDOW);
        if (s.buys < MIN_BURST_BUYS || s.buyers < MIN_BURST_BUYERS) continue;
        if (s.netSol < MIN_BURST_NET_SOL) continue;
        if (s.buyShare < MIN_BURST_BUY_SHARE) continue;
        if (s.topBuyerShare > MAX_SINGLE_BUYER_SHARE) continue;
        if (s.climb < MIN_CLIMB || s.climb > MAX_CLIMB) continue;
        const price = curvePrice(state, mint);
        if (price <= 0 || s.peakPrice <= 0) continue;
        if (price < s.peakPrice * (1 - MAX_FADE_FROM_PEAK)) continue;
        // Score: net inflow per reserve SOL, breadth-weighted. A burst that
        // is large relative to the curve and spread over many buyers ranks
        // above a merely large one.
        const score = (s.netSol / reserve) * Math.min(s.buyers, 12) * s.buyShare;
        candidates.push({ mint, score, price });
      }
      candidates.sort((x, y) => y.score - x.score || (x.mint < y.mint ? -1 : 1));

      const equity = equitySol(state);
      let cashLeft = Number(state.freeCashLamports()) / SOL;
      let slotsLeft = freeSlots;
      for (const cand of candidates) {
        if (slotsLeft <= 0) break;
        const capSol = (Number(state.maxBuyLamports(cand.mint)) / SOL) * CAP_USE_FRAC;
        const size = Math.min(SIZE_SOL, equity * SIZE_EQUITY_FRAC, capSol, cashLeft * 0.5);
        if (size < 0.05) continue;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: 600,
        });
        const b = book(cand.mint);
        b.entries += 1;
        open.set(cand.mint, {
          entrySlot: now,
          entryPrice: cand.price,
          peakPrice: cand.price,
          skimmed: false,
          filler: false,
        });
        cashLeft -= size;
        slotsLeft -= 1;
      }

      // ---- guardrail filler, only when the burst book is quiet ----
      const needFiller =
        elapsedSec > FILLER_START_SEC &&
        roundTripped.size + open.size < FILLER_TARGET_MINTS &&
        slotsLeft > 0;
      if (needFiller) {
        for (const [mint, b] of books) {
          if (slotsLeft <= 0) break;
          if (open.has(mint) || pending.has(mint) || state.positions.has(mint)) continue;
          if (roundTripped.has(mint) || now < b.cooldownUntil) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || curve.trades < FILLER_MIN_TRADES) continue;
          if (now - b.lastSlot > 120) continue;
          const reserve = reserveSol(state, mint);
          if (reserve < FILLER_MIN_RESERVE || reserve > FILLER_MAX_RESERVE) continue;
          const s = burstStats(b, now, 300);
          if (s.buyShare < 0.35 || s.buyShare > 0.65) continue; // balanced tape
          if (s.climb < 0.97 || s.climb > 1.03) continue; // flat tape
          const price = curvePrice(state, mint);
          if (price <= 0) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(FILLER_SIZE_SOL * SOL)),
            max_slippage_bps: 400,
          });
          open.set(mint, {
            entrySlot: now,
            entryPrice: price,
            peakPrice: price,
            skimmed: false,
            filler: true,
          });
          slotsLeft -= 1;
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
