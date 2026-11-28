import { describe, expect, it } from "vitest";
import { CONFIG } from "../src/config";
import { planTick, type TickInput } from "../src/strategy/decide";
import type { OpenPosition, PendingOrder } from "../src/types";
import { T0, snap } from "./fixtures";

// Replays the real SI incident (2026-11-28 21:00 UTC): a $25 position bought at
// ~$0.0000118; the drained pool then reported $18.54 (1.5 million x) while the
// same reading still showed ~$23.7k liquidity, then $101 liquidity next tick.
// Without the guard the bot "sold" for ~$11.5k.
const MINT = "Cqg5a1CaW953DJpWxdzYGgAfBA6qKHNnegJbQpWAcFjJ";
const SOL = 70;
const si = (over: Partial<OpenPosition> = {}): OpenPosition => ({
  id: 327, mint: MINT, symbol: "SI", entry_price: 0.0000118359, entry_time: T0, size_usd: 25, quantity: 2_105_888.68,
  entry_fee_usd: 0.035, entry_liquidity: 21_955, current_price: 0.00001292, current_liquidity: 23_085, peak_price: 0.00001292,
  missed_updates: 0, dex_id: "pumpswap", pair_address: "DeReFoHdsSEL9K73R7jeg7Tv98thvb3nZagAdFE4aibJ", ...over,
});
const reading = (price: number, liquidityUsd: number) =>
  snap({ mint: MINT, symbol: "SI", dexId: "pumpswap", pairAddress: "DeReFoHdsSEL9K73R7jeg7Tv98thvb3nZagAdFE4aibJ", priceUsd: price, liquidityUsd, txnsM5: { buys: 0, sells: 0 }, volumeM5Usd: 0 });
const tick = (pos: OpenPosition, s: ReturnType<typeof reading>, over: Partial<TickInput> = {}) =>
  planTick({ now: T0 + 270_000, cfg: CONFIG, cashUsd: 10_000, solPriceUsd: SOL, open: [pos], pending: [], discovered: [], snapshots: new Map([[MINT, s]]), recentlyTraded: new Map(), ...over });

describe("price-jump guard (KLM / SI incident)", () => {
  it("tick 1: a 1.5-million-x price jump is ignored and logged, not sold as a take-profit", () => {
    const plan = tick(si(), reading(18.5401, 23_683));
    expect(plan.sells).toHaveLength(0);
    expect(plan.updates[0]).toMatchObject({ price: 0.00001292, missedUpdates: 1 }); // still the last accepted price
    expect(plan.decisions.find((d) => d.action === "error")?.reason).toMatch(/^suspect price 18\.54 = 1\.4e\+6x last price .*ignored this tick/);
    expect(plan.cashAfter).toBe(10_000);
  });

  it("tick 2: the jump persists and the pool is drained -> exits as the rug it is (a loss, not +$11k)", () => {
    const plan = tick(si({ missed_updates: 1 }), reading(18.52, 101));
    expect(plan.sells).toHaveLength(1);
    const s = plan.sells[0];
    expect(["hard_stop", "liquidity_collapse"]).toContain(s.rule); // drained pool: net ~-100%
    expect(s.fill.pnlUsd).toBeLessThan(0);
    expect(s.fill.cashIn).toBeLessThan(25);
  });

  it("a normal move is not affected", () => {
    const plan = tick(si(), reading(0.0000165, 25_000)); // +28% price -> take-profit as usual
    expect(plan.sells).toHaveLength(1);
    expect(plan.sells[0].rule).toBe("take_profit");
    expect(plan.decisions.some((d) => d.action === "error")).toBe(false);
  });

  it("backstop: with the jump guard off, the proceeds cap still blocks the sell", () => {
    const off = { ...CONFIG, exits: { ...CONFIG.exits, maxPriceJumpMultiple: 0 } };
    const plan = tick(si(), reading(18.5401, 23_683), { cfg: off });
    expect(plan.sells).toHaveLength(0);
    expect(plan.decisions.find((d) => d.action === "error")?.reason).toMatch(/^sell blocked: proceeds \$\d+ > 100x cost/);
    expect(plan.cashAfter).toBe(10_000);
  });

  it("buy side: a pending buy is cancelled if the fill price is absurd vs the signal", () => {
    const order: PendingOrder = { id: 5, side: "buy", mint: MINT, symbol: "SI", position_id: null, signal_price: 0.00001124, signal_time: T0, reason: "score 66", score: 66, ticks_waited: 0, signal_liquidity: 21_465 };
    const plan = planTick({ now: T0 + 45_000, cfg: CONFIG, cashUsd: 10_000, solPriceUsd: SOL, open: [], pending: [order], discovered: [], snapshots: new Map([[MINT, reading(18.5401, 23_683)]]), recentlyTraded: new Map() });
    expect(plan.buys).toHaveLength(0);
    expect(plan.decisions[0].reason).toMatch(/suspect price at fill/);
  });
});
