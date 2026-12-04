-- ArgusV2 (UUPS PnL statement V2) support. Existing rows are V1: contract_address and pay_token are
-- NULL, which the backend treats as the V1 contract and native ETN (see statementRequests.js).
ALTER TABLE statement_requests ADD COLUMN IF NOT EXISTS contract_address TEXT;
ALTER TABLE statement_requests ADD COLUMN IF NOT EXISTS pay_token TEXT;
CREATE INDEX IF NOT EXISTS idx_statement_requests_contract ON statement_requests (contract_address);

ALTER TABLE buy_and_burn_log ADD COLUMN IF NOT EXISTS pay_token TEXT;
ALTER TABLE subscription_revenue_sweeps ADD COLUMN IF NOT EXISTS pay_token TEXT;
ALTER TABLE subscription_revenue_sweeps ADD COLUMN IF NOT EXISTS contract_address TEXT;
