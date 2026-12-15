# Moving the database from Supabase to Render Postgres

**Why:** Supabase's free plan bills every byte the backend reads as egress. That came to about 15 GB a
month here, against a 5 GB cap. The backend already runs on Render, and traffic between Render
services in the same region goes over Render's private network, which isn't billed. Render Postgres
Basic-256mb costs $6/month plus storage.

The backend uses the database as plain Postgres (`pg`, one `DATABASE_URL`, no `supabase-js`, no
Supabase auth or storage), so the move is: create the database, build the schema, copy the data,
then switch `DATABASE_URL`.

Before you start, merge the PR that adds this file. It makes `backend/db/pool.js` detect TLS from
the hostname, so it keeps using TLS for Supabase and turns TLS off for Render's internal host.

## 1. Create the database (Render dashboard)

1. **New → Postgres.**
2. **Region:** the SAME region as the backend web service. This matters most. Cross-region traffic
   uses the public internet and is billed.
3. **Instance type:** Basic-256mb ($6/mo). Don't pick Free: Render's free databases expire after
   30 days.
4. **Postgres version:** 17, or at least Supabase's major version (Supabase → Settings →
   Infrastructure).
5. **Storage:** 5 GB is plenty. The database was 78 MB in Oct 2026, and you can raise storage later
   but not shrink it.
6. Once it's live, open **Connect** and copy both URLs:
   - **Internal** (`postgresql://...@dpg-xxxx-a/...`), used by the backend;
   - **External** (`...@dpg-xxxx-a.<region>-postgres.render.com/...`), used from your PC for steps 2–4.
     If the connection is refused, check the database's **Access Control** (inbound IP rules) and
     allow your IP.

## 2. Build the schema on Render (from your PC)

From `backend/` (run `npm install` once first if there's no `node_modules`). These are PowerShell
commands:

```powershell
$env:DATABASE_URL = "<Render EXTERNAL url>"
npm run migrate
```

This should print every `NNN_*.sql` as applied, then `Row Level Security: N/N public tables protected`.

Then make sure Supabase is on the same migrations (this should print "Nothing to do"):

```powershell
$env:DATABASE_URL = "<Supabase url - the current DATABASE_URL on the Render backend service>"
npm run migrate
Remove-Item Env:DATABASE_URL
```

## 3. Dry run

```powershell
$env:SOURCE_DATABASE_URL = "<Supabase url>"
$env:TARGET_DATABASE_URL = "<Render EXTERNAL url>"
node scripts/copyDatabase.js --dry-run
```

This writes nothing. It checks that both sides have the same migrations and the same columns on
every table, then lists the row counts it would copy. If Supabase refuses the connection because the
account is restricted over quota, the copy has to wait until the restriction lifts.

## 4. Copy (backend paused)

1. Render → backend service → **Settings → Suspend.** This stops new writes, so nothing written
   during the copy is lost. It also pauses the Telegram bots, watchers and the ETN bot for the
   10–15 minutes this takes.
2. Run the copy:
   ```powershell
   node scripts/copyDatabase.js
   ```
   It reads every table from one consistent snapshot, writes them parents-first, moves the id
   sequences past the copied ids, then compares row counts table by table. It must end with
   `✅ All N tables match`. If it fails partway, fix the cause and re-run with `--truncate`, which
   empties the Render tables first. `node scripts/copyDatabase.js --verify` re-checks the counts any
   time.

## 5. Switch

1. Render → backend service → **Environment**:
   - set `DATABASE_URL` to the **Internal** URL;
   - delete `DATABASE_SSL` if it's set (TLS is now detected from the host).
2. **Resume** the service and watch the logs. You should see no `Postgres pool error`, and
   ingestion/alerts carry on from where they stopped.
3. Spot-check the dashboard: Core Tier Portfolio/PnL for a tracked wallet, Argus, Contract Check.
4. Optional, so `scripts/egressReport.js` keeps working (it needs `pg_stat_statements`). Run this once
   against the Render database: `CREATE EXTENSION IF NOT EXISTS pg_stat_statements;`

## 6. Afterwards

- **Rollback:** put the old Supabase `DATABASE_URL` back and redeploy. Anything written after the
  switch exists only on Render, so do this only in the first few hours.
- Leave the Supabase project alone for about a week. The backend no longer reads from it, so it
  uses no egress. Then pause or delete it.
- Update local `.env` files and any scripts you run by hand (for example `findBlockscoutV12Damage.js`)
  to use the Render **External** URL.
