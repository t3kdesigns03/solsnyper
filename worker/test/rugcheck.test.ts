import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchRiskSummaries, toFullRisk } from "../src/sources/rugcheck";

// Shape taken from a real /v1/tokens/{mint}/report response (trimmed).
const report = {
  creator: "WBgfajLaoDToTrwtcBaxHk9TQ7eWM7x6YEBtsSkYHS5",
  creatorBalance: 50_000_000_000_000,
  token: { supply: 1_000_000_000_000_000, mintAuthority: null, freezeAuthority: null },
  mintAuthority: null,
  freezeAuthority: null,
  topHolders: [
    { pct: 12, insider: true },
    { pct: 8, insider: false },
    { pct: 5, insider: true },
    ...Array.from({ length: 12 }, () => ({ pct: 1, insider: false })),
  ],
  graphInsidersDetected: 385,
  insiderNetworks: [{ tokenAmount: 218_939_555_644_331, currentHolding: 218_939_555_644_331 }],
  totalHolders: 7918,
  totalLPProviders: 0,
  markets: [{ lp: { lpLockedPct: 99.99 } }, { lp: { lpLockedPct: 0 } }],
  transferFee: { pct: 0 },
  launchpad: { name: "Pump.Fun" },
  creatorTokens: null,
  rugged: false,
  score: 1,
  score_normalised: 1,
  risks: [{ name: "Large Amount of LP Unlocked", level: "danger" }],
};

describe("RugCheck full report -> holder/creator features", () => {
  it("extracts the fields we store", () => {
    const r = toFullRisk(report);
    expect(r).toMatchObject({
      full: true,
      creator: "WBgfajLaoDToTrwtcBaxHk9TQ7eWM7x6YEBtsSkYHS5",
      creatorBalancePct: 5,
      top10Pct: 12 + 8 + 5 + 7,
      insiderPct: 17,
      insidersDetected: 385,
      mintAuthority: false,
      freezeAuthority: false,
      totalHolders: 7918,
      lpProviders: 0,
      lpLockedPct: 99.99,
      transferFeePct: 0,
      launchpad: "Pump.Fun",
      creatorTokenCount: null,
      ruggedFlag: false,
    });
    expect(r.insiderNetworkPct).toBeCloseTo(21.89, 1);
  });

  it("flags live mint / freeze authority", () => {
    const r = toFullRisk({ ...report, mintAuthority: "Auth111", token: { ...report.token, freezeAuthority: "F111" }, freezeAuthority: undefined });
    expect(r.mintAuthority).toBe(true);
    expect(r.freezeAuthority).toBe(true);
  });
});

describe("fetchRiskSummaries", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("falls back to the summary when the full report times out", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/report")) throw new Error("The operation was aborted due to timeout");
        return new Response(JSON.stringify({ score: 11501, lpLockedPct: 0, risks: [] }));
      }),
    );
    const { risk, errors } = await fetchRiskSummaries(["MintA1111111111111111111111111111111111111"]);
    expect(risk["MintA1111111111111111111111111111111111111"]).toMatchObject({ full: false, score: 11501 });
    expect(errors[0]).toMatch(/1\/1 full reports failed, 0 with no summary/);
  });
});
