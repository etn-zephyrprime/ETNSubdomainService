-- Core Clash V2 (restart, 2026-12-29): game state indexed from the CoreClashGameV2 contract, the encrypted
-- player-1 secrets the backend needs to reveal hidden teams automatically, NFT metadata used for battles,
-- weekly league results, and the CORE/CLUB USD price oracle's samples and posts.
--
-- The CHAIN is the source of truth for every game and prize; these tables are an index of it (rebuilt by
-- the indexer from CORE_CLASH_V2_START_BLOCK if ever lost) plus the two things the chain doesn't hold:
-- coreclash_commits (sealed salts — cannot be rebuilt) and coreclash_nft_metadata (re-fetchable from IPFS).

CREATE TABLE IF NOT EXISTS coreclash_indexer_state (
  id TEXT PRIMARY KEY,
  last_block BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS coreclash_games (
  game_id BIGINT PRIMARY KEY,
  mode TEXT NOT NULL,                -- 'staked' | 'league'
  status TEXT NOT NULL,              -- 'open' | 'joined' | 'settled' | 'cancelled'
  player1 TEXT NOT NULL,
  player2 TEXT,
  token1 TEXT NOT NULL,
  amount1 NUMERIC NOT NULL,
  token2 TEXT,
  amount2 NUMERIC,
  commit1 TEXT NOT NULL,
  team1 JSONB,                       -- only after the on-chain reveal: {contracts:[...], ids:[...]}
  team2 JSONB,
  team1_revealed BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL,
  joined_at TIMESTAMPTZ,
  reveal_deadline TIMESTAMPTZ,
  revealed_at TIMESTAMPTZ,
  settled_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  winner TEXT,                       -- on-chain result (null = tie/refund)
  outcome TEXT,                      -- 'win' | 'tie' | 'refund' | 'forfeit'
  pot NUMERIC,
  fee NUMERIC,
  league_week BIGINT,
  league_win_counted BOOLEAN,
  battle JSONB,                      -- resolver's computed battle (rounds, traits, faction bonus, reason)
  result_winner TEXT,                -- resolver's decided winner ('' = tie), signed below
  result_signature TEXT,
  create_tx TEXT,
  join_tx TEXT,
  reveal_tx TEXT,
  settle_tx TEXT,
  last_action_error TEXT,
  last_action_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS coreclash_games_status_idx ON coreclash_games (status);
CREATE INDEX IF NOT EXISTS coreclash_games_player1_idx ON coreclash_games (player1);
CREATE INDEX IF NOT EXISTS coreclash_games_player2_idx ON coreclash_games (player2);
CREATE INDEX IF NOT EXISTS coreclash_games_league_week_idx ON coreclash_games (league_week);

-- Player 1's salt + hidden team, sealed with CORE_CLASH_SALT_KEY (AES-256-GCM). One row per commit the
-- backend generated; a commit may back more than one game if the player reuses it.
CREATE TABLE IF NOT EXISTS coreclash_commits (
  commit1 TEXT PRIMARY KEY,
  player TEXT NOT NULL,
  sealed TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  used_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS coreclash_commits_player_idx ON coreclash_commits (player);

CREATE TABLE IF NOT EXISTS coreclash_nft_metadata (
  collection TEXT NOT NULL,          -- lowercased contract address
  token_id TEXT NOT NULL,
  token_uri TEXT,
  metadata JSONB NOT NULL,
  name TEXT,
  background TEXT,
  image TEXT,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (collection, token_id)
);

CREATE TABLE IF NOT EXISTS coreclash_league_weeks (
  week BIGINT PRIMARY KEY,
  finalized BOOLEAN NOT NULL DEFAULT false,
  top JSONB,                         -- [1st, 2nd, 3rd] addresses (zero address = unfilled)
  finalized_at TIMESTAMPTZ,
  finalize_tx TEXT,
  announced BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS coreclash_league_pots (
  week BIGINT NOT NULL,
  token TEXT NOT NULL,
  pot NUMERIC NOT NULL,
  prizes JSONB NOT NULL,             -- [1st, 2nd, 3rd] amounts
  treasury_share NUMERIC NOT NULL,
  rolled_over NUMERIC NOT NULL,
  PRIMARY KEY (week, token)
);

CREATE TABLE IF NOT EXISTS coreclash_prize_claims (
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  account TEXT NOT NULL,
  token TEXT NOT NULL,
  amount NUMERIC NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tx_hash, log_index)
);

CREATE TABLE IF NOT EXISTS coreclash_price_samples (
  id BIGSERIAL PRIMARY KEY,
  token TEXT NOT NULL,
  usd_price NUMERIC NOT NULL,        -- 1e18-scaled
  sampled_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS coreclash_price_samples_token_time_idx ON coreclash_price_samples (token, sampled_at);

CREATE TABLE IF NOT EXISTS coreclash_price_posts (
  id BIGSERIAL PRIMARY KEY,
  token TEXT NOT NULL,
  usd_price NUMERIC NOT NULL,        -- 1e18-scaled, as posted
  target_price NUMERIC NOT NULL,     -- the smoothed price it aimed for (differs only when clamped)
  clamped BOOLEAN NOT NULL DEFAULT false,
  tx_hash TEXT,
  posted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE coreclash_indexer_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE coreclash_games ENABLE ROW LEVEL SECURITY;
ALTER TABLE coreclash_commits ENABLE ROW LEVEL SECURITY;
ALTER TABLE coreclash_nft_metadata ENABLE ROW LEVEL SECURITY;
ALTER TABLE coreclash_league_weeks ENABLE ROW LEVEL SECURITY;
ALTER TABLE coreclash_league_pots ENABLE ROW LEVEL SECURITY;
ALTER TABLE coreclash_prize_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE coreclash_price_samples ENABLE ROW LEVEL SECURITY;
ALTER TABLE coreclash_price_posts ENABLE ROW LEVEL SECURITY;
