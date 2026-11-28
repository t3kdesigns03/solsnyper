-- Holder / creator data from RugCheck's full report (per mint). Additive only.
-- "Creator previously rugged" is computed at analysis time by matching
-- token_risk.creator against creators of tokens that rugged (positions /
-- candidate_snapshots), so it uses our own observed rugs.

ALTER TABLE token_risk ADD COLUMN full INTEGER NOT NULL DEFAULT 0;   -- 1 = full report, 0 = summary only
ALTER TABLE token_risk ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1;
ALTER TABLE token_risk ADD COLUMN creator TEXT;
ALTER TABLE token_risk ADD COLUMN creator_balance_pct REAL;
ALTER TABLE token_risk ADD COLUMN top10_pct REAL;
ALTER TABLE token_risk ADD COLUMN insider_pct REAL;
ALTER TABLE token_risk ADD COLUMN insiders_detected INTEGER;
ALTER TABLE token_risk ADD COLUMN insider_network_pct REAL;
ALTER TABLE token_risk ADD COLUMN mint_authority INTEGER;
ALTER TABLE token_risk ADD COLUMN freeze_authority INTEGER;
ALTER TABLE token_risk ADD COLUMN total_holders INTEGER;
ALTER TABLE token_risk ADD COLUMN lp_providers INTEGER;
ALTER TABLE token_risk ADD COLUMN transfer_fee_pct REAL;
ALTER TABLE token_risk ADD COLUMN launchpad TEXT;
ALTER TABLE token_risk ADD COLUMN creator_token_count INTEGER;
ALTER TABLE token_risk ADD COLUMN rugged_flag INTEGER;
CREATE INDEX IF NOT EXISTS idx_token_risk_creator ON token_risk(creator);
