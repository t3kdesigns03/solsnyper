import { getJson, num } from "./http";

// GUESS / UNDOCUMENTED-ISH: RugCheck's public token reports (no key):
//   full:    GET https://api.rugcheck.xyz/v1/tokens/{mint}/report          (~10-20 KB)
//   summary: GET https://api.rugcheck.xyz/v1/tokens/{mint}/report/summary  (~150 B)
// The full report is sometimes very slow (30s+ observed), so it gets a short
// timeout and we fall back to the summary; the Worker retries the full report
// later. Every call is fail-soft. Results are cached per mint in D1 (token_risk).
// Only the fields below are kept: the raw report never leaves the relay.

const BASE = "https://api.rugcheck.xyz/v1/tokens";

export interface RiskSummary {
  score: number | null; // raw RugCheck score (higher = riskier)
  scoreNormalised: number | null;
  lpLockedPct: number | null; // share of pool liquidity locked/burned, 0-100
  risks: { name: string; level: string }[]; // e.g. "Mint Authority still enabled" / "danger"
  // ── holder / creator data (full report only; absent when only the summary was available)
  full?: boolean;
  creator?: string | null; // creator / deployer wallet
  creatorBalancePct?: number | null; // % of supply the creator still holds
  top10Pct?: number | null; // % of supply held by the 10 largest holders
  insiderPct?: number | null; // % of supply in top holders RugCheck flags as insiders
  insidersDetected?: number | null; // wallets in detected insider networks
  insiderNetworkPct?: number | null; // % of supply held by the largest insider network
  mintAuthority?: boolean | null; // creator can still mint
  freezeAuthority?: boolean | null; // creator can freeze wallets
  totalHolders?: number | null;
  lpProviders?: number | null;
  transferFeePct?: number | null;
  launchpad?: string | null;
  creatorTokenCount?: number | null; // other tokens by the same creator (often missing)
  ruggedFlag?: boolean | null; // RugCheck's own "rugged" flag at fetch time
}

interface RawSummary {
  score?: number;
  score_normalised?: number;
  lpLockedPct?: number;
  risks?: { name?: string; level?: string }[];
}

interface RawFull extends RawSummary {
  creator?: string | null;
  creatorBalance?: number;
  token?: { supply?: number; mintAuthority?: string | null; freezeAuthority?: string | null };
  mintAuthority?: string | null;
  freezeAuthority?: string | null;
  topHolders?: { pct?: number; insider?: boolean }[];
  graphInsidersDetected?: number;
  insiderNetworks?: { tokenAmount?: number; currentHolding?: number }[] | null;
  totalHolders?: number;
  totalLPProviders?: number;
  markets?: { lp?: { lpLockedPct?: number } }[];
  transferFee?: { pct?: number };
  launchpad?: { name?: string } | null;
  creatorTokens?: unknown[] | null;
  rugged?: boolean;
}

export function toRiskSummary(r: RawSummary): RiskSummary {
  return {
    score: typeof r.score === "number" ? r.score : null,
    scoreNormalised: typeof r.score_normalised === "number" ? r.score_normalised : null,
    lpLockedPct: r.lpLockedPct === undefined || r.lpLockedPct === null ? null : num(r.lpLockedPct),
    risks: (Array.isArray(r.risks) ? r.risks : [])
      .filter((x) => typeof x?.name === "string")
      .map((x) => ({ name: String(x.name).slice(0, 80), level: String(x.level ?? "").slice(0, 16) })),
  };
}

const pctOf = (part: number | undefined, whole: number | undefined) =>
  typeof part === "number" && typeof whole === "number" && whole > 0 ? (100 * part) / whole : null;

export function toFullRisk(r: RawFull): RiskSummary {
  const base = toRiskSummary(r);
  const supply = r.token?.supply;
  const holders = Array.isArray(r.topHolders) ? r.topHolders : [];
  const lpPcts = (Array.isArray(r.markets) ? r.markets : []).map((m) => m?.lp?.lpLockedPct).filter((x): x is number => typeof x === "number");
  const networks = Array.isArray(r.insiderNetworks) ? r.insiderNetworks : [];
  const biggestNetwork = networks.reduce((mx, n) => Math.max(mx, num(n?.currentHolding ?? n?.tokenAmount)), 0);
  const mint = r.mintAuthority ?? r.token?.mintAuthority;
  const freeze = r.freezeAuthority ?? r.token?.freezeAuthority;
  return {
    ...base,
    lpLockedPct: base.lpLockedPct ?? (lpPcts.length ? Math.max(...lpPcts) : null),
    full: true,
    creator: typeof r.creator === "string" ? r.creator : null,
    creatorBalancePct: pctOf(r.creatorBalance, supply),
    top10Pct: holders.length ? holders.slice(0, 10).reduce((a, h) => a + num(h?.pct), 0) : null,
    insiderPct: holders.length ? holders.filter((h) => h?.insider).reduce((a, h) => a + num(h?.pct), 0) : null,
    insidersDetected: typeof r.graphInsidersDetected === "number" ? r.graphInsidersDetected : null,
    insiderNetworkPct: biggestNetwork > 0 ? pctOf(biggestNetwork, supply) : networks.length ? 0 : null,
    mintAuthority: mint === undefined ? null : mint !== null,
    freezeAuthority: freeze === undefined ? null : freeze !== null,
    totalHolders: typeof r.totalHolders === "number" ? r.totalHolders : null,
    lpProviders: typeof r.totalLPProviders === "number" ? r.totalLPProviders : null,
    transferFeePct: typeof r.transferFee?.pct === "number" ? r.transferFee.pct : null,
    launchpad: typeof r.launchpad?.name === "string" ? r.launchpad.name.slice(0, 40) : null,
    creatorTokenCount: Array.isArray(r.creatorTokens) ? r.creatorTokens.length : null,
    ruggedFlag: typeof r.rugged === "boolean" ? r.rugged : null,
  };
}

/**
 * Look up several mints in parallel: full report first (short timeout), the
 * summary if that fails. Mints where both fail are simply missing from the result.
 */
export async function fetchRiskSummaries(mints: string[], fullTimeoutMs = 3000, summaryTimeoutMs = 2500): Promise<{ risk: Record<string, RiskSummary>; errors: string[] }> {
  const risk: Record<string, RiskSummary> = {};
  let fullFailed = 0;
  let bothFailed = 0;
  let firstError = "";
  await Promise.all(
    mints.map(async (m) => {
      try {
        risk[m] = toFullRisk(await getJson<RawFull>(`${BASE}/${m}/report`, fullTimeoutMs));
        return;
      } catch (e) {
        fullFailed++;
        firstError ||= String(e);
      }
      try {
        risk[m] = { ...toRiskSummary(await getJson<RawSummary>(`${BASE}/${m}/report/summary`, summaryTimeoutMs)), full: false };
      } catch (e) {
        bothFailed++;
        firstError ||= String(e);
      }
    }),
  );
  const errors =
    fullFailed || bothFailed
      ? [`rugcheck: ${fullFailed}/${mints.length} full reports failed, ${bothFailed} with no summary either (${firstError.slice(0, 120)})`]
      : [];
  return { risk, errors };
}
