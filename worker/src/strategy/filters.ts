import type { Config } from "../config";
import type { MarketSnapshot } from "../types";
import { roundTripCost } from "./broker";

// Entry filters. Each rule is a pure function: return null to pass, or a short
// machine-readable reason to reject. Rules run in order and the FIRST failure
// is the logged reason, so put cheap/obvious checks first.
//
// To add a check (e.g. a real rug check from an on-chain source): write a rule,
// append it to ENTRY_RULES. If it needs extra data, add it to FilterContext and
// fill it in engine.ts.

export interface FilterContext {
  now: number;
  cfg: Config;
  /** mints with an open position */
  held: Set<string>;
  /** mint -> last exit time (ms), for re-entry cooldown */
  recentlyTraded: Map<string, number>;
  /** upper-cased symbol -> last buy time (ms) of a DIFFERENT mint with that symbol */
  recentSymbols?: Map<string, number>;
  /** SOL price for the round-trip cost estimate (0 = use the configured fallback) */
  solPriceUsd?: number;
}

/** Estimated round-trip cost of a `sizeUsd` trade (default: the base size) in this pool, as a fraction of the size. */
export function poolRoundTripCostPct(s: MarketSnapshot, cfg: Config, solPriceUsd = 0, sizeUsd = cfg.wallet.buySizeUsd): number {
  const sol = solPriceUsd > 0 ? solPriceUsd : cfg.costs.fallbackSolPriceUsd;
  return roundTripCost(sizeUsd, { price: s.priceUsd, liquidityUsd: s.liquidityUsd, dexId: s.dexId, solPriceUsd: sol }, cfg.costs).pctOfSize;
}

/**
 * Liquidity-aware trade size: the base size, scaled up toward maxBuySizeUsd
 * only when the pool is deep enough (<= maxPoolSharePct of liquidity) and the
 * round trip at that size stays under the cost cap. Steps down in $25 steps.
 */
export function tradeSizeUsd(s: MarketSnapshot, cfg: Config, solPriceUsd = 0): number {
  const base = cfg.wallet.buySizeUsd;
  const max = Math.max(base, cfg.wallet.maxBuySizeUsd);
  let size = Math.min(max, Math.floor((s.liquidityUsd * cfg.wallet.maxPoolSharePct) / 25) * 25);
  while (size > base && poolRoundTripCostPct(s, cfg, solPriceUsd, size) > cfg.costControl.maxRoundTripCostPct) size -= 25;
  return Math.max(base, size);
}

export interface EntryRule {
  name: string;
  check(s: MarketSnapshot, ctx: FilterContext): string | null;
}

const fmtUsd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

// Base assets / stablecoins: pools where these are the "token" are not trades we want.
const BASE_ASSETS = new Set([
  "So11111111111111111111111111111111111111112", // wSOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);

export const ENTRY_RULES: EntryRule[] = [
  {
    name: "already_held",
    check: (s, { held }) => (held.has(s.mint) ? "already holding this mint" : null),
  },
  {
    name: "cooldown",
    check: (s, { recentlyTraded, now, cfg }) => {
      const t = recentlyTraded.get(s.mint);
      if (t === undefined) return null;
      const mins = (now - t) / 60_000;
      return mins < cfg.filters.reentryCooldownMinutes ? `traded ${mins.toFixed(0)}m ago (cooldown)` : null;
    },
  },
  {
    name: "has_price",
    check: (s) => (s.priceUsd > 0 ? null : "no USD price"),
  },
  {
    name: "venue",
    check: (s, { cfg }) => {
      const allow = cfg.filters.allowedDexIds;
      return allow && !allow.includes(s.dexId ?? "") ? `venue ${s.dexId ?? "unknown"} not in allowed list (${allow.join(", ")})` : null;
    },
  },
  {
    name: "base_asset",
    check: (s) => (BASE_ASSETS.has(s.mint) ? "SOL / stablecoin pool" : null),
  },
  {
    name: "age",
    check: (s, { cfg }) => {
      if (s.ageMinutes === null) return "unknown pair age";
      if (cfg.filters.maxAgeMinutes > 0 && s.ageMinutes > cfg.filters.maxAgeMinutes)
        return `too old (${s.ageMinutes.toFixed(0)}m > ${cfg.filters.maxAgeMinutes}m)`;
      if (cfg.filters.minAgeMinutes > 0 && s.ageMinutes < cfg.filters.minAgeMinutes)
        return `too new (${s.ageMinutes.toFixed(0)}m < ${cfg.filters.minAgeMinutes}m)`;
      return null;
    },
  },
  {
    name: "liquidity",
    check: (s, { cfg }) =>
      s.liquidityUsd < cfg.filters.minLiquidityUsd
        ? `liquidity ${fmtUsd(s.liquidityUsd)} < ${fmtUsd(cfg.filters.minLiquidityUsd)}`
        : null,
  },
  {
    name: "max_liquidity",
    check: (s, { cfg }) =>
      cfg.filters.maxLiquidityUsd > 0 && s.liquidityUsd > cfg.filters.maxLiquidityUsd
        ? `liquidity ${fmtUsd(s.liquidityUsd)} > ${fmtUsd(cfg.filters.maxLiquidityUsd)} (new pool, seeded-and-pulled risk)`
        : null,
  },
  {
    name: "volume",
    check: (s, { cfg }) =>
      s.volumeH1Usd < cfg.filters.minVolumeH1Usd
        ? `1h volume ${fmtUsd(s.volumeH1Usd)} < ${fmtUsd(cfg.filters.minVolumeH1Usd)}`
        : null,
  },
  {
    name: "volume_24h",
    check: (s, { cfg }) =>
      cfg.filters.minVolumeH24Usd > 0 && (s.volumeH24Usd ?? 0) < cfg.filters.minVolumeH24Usd
        ? `24h volume ${fmtUsd(s.volumeH24Usd ?? 0)} < ${fmtUsd(cfg.filters.minVolumeH24Usd)}`
        : null,
  },
  {
    name: "activity",
    check: (s, { cfg }) => {
      const n = s.txnsH1.buys + s.txnsH1.sells;
      return n < cfg.filters.minTxnsH1 ? `only ${n} txns in 1h` : null;
    },
  },
  {
    name: "sellable",
    check: (s, { cfg }) =>
      s.txnsH1.sells < cfg.filters.minSellsH1
        ? `only ${s.txnsH1.sells} sells in 1h (possible honeypot)`
        : null,
  },
  {
    name: "fdv_vs_liquidity",
    check: (s, { cfg }) => {
      if (!s.fdvUsd || s.liquidityUsd <= 0) return null;
      const ratio = s.fdvUsd / s.liquidityUsd;
      return ratio > cfg.filters.maxFdvToLiquidity
        ? `FDV/liquidity ${ratio.toFixed(0)}x > ${cfg.filters.maxFdvToLiquidity}x`
        : null;
    },
  },
  {
    name: "not_vertical",
    check: (s, { cfg }) =>
      s.priceChangeM5Pct !== null && s.priceChangeM5Pct > cfg.filters.maxPriceChangeM5Pct
        ? `5m change +${s.priceChangeM5Pct.toFixed(0)}% (chasing)`
        : null,
  },
  {
    name: "trend_1h",
    check: (s, { cfg }) => {
      const { minPriceChangeH1Pct: lo, maxPriceChangeH1Pct: hi } = cfg.filters;
      if (lo === null && hi === null) return null;
      const c = s.priceChangeH1Pct;
      if (c === null) return "no 1h price change";
      if (lo !== null && c < lo) return `1h change ${c.toFixed(1)}% < +${lo}% (no uptrend)`;
      if (hi !== null && c > hi) return `1h change +${c.toFixed(0)}% > +${hi}% (parabolic)`;
      return null;
    },
  },
  {
    name: "not_dumping",
    check: (s, { cfg }) =>
      s.priceChangeM5Pct !== null && s.priceChangeM5Pct < cfg.filters.minPriceChangeM5Pct
        ? `5m change ${s.priceChangeM5Pct.toFixed(0)}% (dumping)`
        : null,
  },
  // ── cost control (CONFIG.costControl) ──
  {
    name: "symbol_cooldown",
    check: (s, { cfg, now, recentSymbols }) => {
      const mins = cfg.costControl.symbolCooldownMinutes;
      const t = mins > 0 ? recentSymbols?.get(s.symbol.toUpperCase()) : undefined;
      if (t === undefined) return null;
      const ago = (now - t) / 60_000;
      return ago < mins ? `symbol ${s.symbol} bought ${ago.toFixed(0)}m ago under another mint (relaunch risk)` : null;
    },
  },
  {
    name: "bonding_curve",
    check: (s, { cfg }) =>
      cfg.costControl.skipBondingCurves && /^(pump[-_ ]?fun|meteora[-_ ]?dbc)$/i.test(s.dexId ?? "")
        ? `bonding-curve pool (${s.dexId}), pre-migration token`
        : null,
  },
  {
    name: "round_trip_cost",
    check: (s, { cfg, solPriceUsd }) => {
      const c = poolRoundTripCostPct(s, cfg, solPriceUsd);
      const max = cfg.costControl.maxRoundTripCostPct;
      if (c > max) return `round trip costs ${(c * 100).toFixed(1)}% > ${(max * 100).toFixed(1)}% max`;
      const need = c * cfg.costControl.minEdgeMultiple;
      return cfg.exits.takeProfitPct < need
        ? `take-profit ${(cfg.exits.takeProfitPct * 100).toFixed(0)}% < ${cfg.costControl.minEdgeMultiple}x round trip cost (${(c * 100).toFixed(1)}%)`
        : null;
    },
  },
];

export interface FilterResult {
  passed: boolean;
  rule: string | null;
  reason: string;
}

export function evaluateEntry(s: MarketSnapshot, ctx: FilterContext, rules = ENTRY_RULES): FilterResult {
  for (const r of rules) {
    const reason = r.check(s, ctx);
    if (reason) return { passed: false, rule: r.name, reason };
  }
  return { passed: true, rule: null, reason: "passed all filters" };
}
