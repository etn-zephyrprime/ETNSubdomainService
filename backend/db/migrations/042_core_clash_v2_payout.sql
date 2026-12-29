-- Core Clash V2 payout change (PlanetZephyros PR #37): league pots now burn 5% and send 5% to the
-- marketing wallet (was 10% to a league treasury). WeekPotPaid reports both. The table is still empty
-- in production (V2 isn't deployed yet), so a straight rename + new column is safe.
ALTER TABLE coreclash_league_pots RENAME COLUMN treasury_share TO marketing_share;
ALTER TABLE coreclash_league_pots ADD COLUMN IF NOT EXISTS burned NUMERIC NOT NULL DEFAULT 0;
