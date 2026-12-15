// backend/scripts/copyDatabase.js
//
// One-off copy of every public table from one Postgres (Supabase) into another (Render Postgres), for
// the move described in docs/RENDER_POSTGRES_MIGRATION.md. Plain `pg`, no pg_dump install needed.
//
// The target must already have the schema: run `npm run migrate` against it first. This script
// copies DATA only, and refuses to start if the two sides' schema_migrations or table/column lists
// differ, so it never half-copies into a mismatched schema.
//
// Usage (from backend/):
//   SOURCE_DATABASE_URL=<supabase pooled url> TARGET_DATABASE_URL=<render EXTERNAL url> \
//     node scripts/copyDatabase.js --dry-run     checks + row counts only, writes nothing
//   ... node scripts/copyDatabase.js             copy (target tables must be empty)
//   ... node scripts/copyDatabase.js --truncate  empty the target tables first, then copy (re-run)
//   ... node scripts/copyDatabase.js --verify    compare row counts only
//
// How it stays exact:
//   - every source table is read inside ONE read-only REPEATABLE READ transaction, so all tables come
//     from the same snapshot even if the backend is still writing (stop it anyway; see the doc);
//   - each column is read as ::text and written back as $n::<its exact type>, so jsonb, numeric,
//     bytea, arrays and timestamps round-trip byte-for-byte instead of through JS values (a JS array
//     bound into a jsonb column, for example, would otherwise be sent as a Postgres array literal);
//   - tables are written parents-first by foreign key, and each table commits on its own;
//   - BIGSERIAL/identity sequences are set to MAX(id) afterwards so new rows don't collide;
//   - row counts are compared table by table at the end; any mismatch exits non-zero.
//
// Egress: this reads the whole source database once (about the database's own size).
import dotenv from "dotenv";
import pg from "pg";
import { sslOptionFor, chunkArray } from "../db/pool.js";

dotenv.config();

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has("--dry-run");
const TRUNCATE = args.has("--truncate");
const VERIFY_ONLY = args.has("--verify");
// Rows per FETCH adapt to row size: start small, then aim for ~FETCH_TARGET_BYTES per round-trip, so a
// table of wide JSONB rows (app_scans) never pulls tens of MB in one go (a Supabase pooler connection
// was dropped mid-copy exactly there), while narrow tables still move in big batches.
const FETCH_START_ROWS = 200;
const FETCH_MIN_ROWS = 20;
const FETCH_MAX_ROWS = 5000;
const FETCH_TARGET_BYTES = 4 * 1024 * 1024;
const MAX_PARAMS_PER_INSERT = 30000; // under node-postgres's ~32768 bind-parameter bug (see pool.js chunkArray)

const q = (ident) => `"${String(ident).replace(/"/g, '""')}"`;

function makePool(envName) {
  const url = process.env[envName];
  if (!url) throw new Error(`${envName} not set.`);
  // DATABASE_SSL is the backend's own override; ignore it here so each side is detected from its host.
  const pool = new pg.Pool({ connectionString: url, ssl: sslOptionFor(url, undefined), max: 2 });
  pool.on("error", (err) => console.error(`⚠️  ${envName} idle connection error: ${err.message}`));
  return pool;
}

const hostOf = (url) => {
  try {
    return new URL(url).hostname;
  } catch {
    return "?";
  }
};

async function listTables(pool) {
  const { rows } = await pool.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations' ORDER BY tablename`
  );
  return rows.map((r) => r.tablename);
}

/** Columns of one table, in order, with their exact type; generated columns are flagged (never written). */
async function listColumns(pool, table) {
  const { rows } = await pool.query(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
            a.attgenerated <> '' AS generated, a.attidentity <> '' AS identity
     FROM pg_attribute a
     WHERE a.attrelid = ('public.' || quote_ident($1))::regclass AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY a.attnum`,
    [table]
  );
  return rows;
}

async function appliedMigrations(pool) {
  try {
    const { rows } = await pool.query("SELECT filename FROM schema_migrations ORDER BY filename");
    return rows.map((r) => r.filename);
  } catch (err) {
    if (err.code === "42P01") return null; // connected fine, the table just isn't there
    throw err; // can't connect / auth failed / wrong host: report the real error, not "no table"
  }
}

/** Tables ordered so every table comes after the tables its foreign keys point at. */
async function orderByForeignKeys(pool, tables) {
  const { rows } = await pool.query(
    `SELECT c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent
     FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
     WHERE c.contype = 'f' AND n.nspname = 'public'`
  );
  const strip = (t) => t.replace(/^public\./, "").replace(/^"(.*)"$/, "$1");
  const parents = new Map(tables.map((t) => [t, new Set()]));
  for (const r of rows) {
    const child = strip(r.child);
    const parent = strip(r.parent);
    if (child !== parent && parents.has(child) && parents.has(parent)) parents.get(child).add(parent);
  }
  const ordered = [];
  const done = new Set();
  const visiting = new Set();
  const visit = (t) => {
    if (done.has(t)) return;
    if (visiting.has(t)) throw new Error(`Foreign key cycle involving ${t}; copy order can't be decided.`);
    visiting.add(t);
    for (const p of parents.get(t)) visit(p);
    visiting.delete(t);
    done.add(t);
    ordered.push(t);
  };
  for (const t of tables) visit(t);
  return ordered;
}

async function countRows(pool, tables) {
  const counts = {};
  for (const t of tables) {
    const { rows } = await pool.query(`SELECT count(*)::bigint AS n FROM public.${q(t)}`);
    counts[t] = Number(rows[0].n);
  }
  return counts;
}

async function preflight(source, target) {
  const connect = (pool, side, envName) =>
    appliedMigrations(pool).catch((err) => {
      const hint = /supabase\.co$/.test(hostOf(process.env[envName])) && !/^db\./.test(hostOf(process.env[envName]))
        ? "\n  That host looks like the Supabase PROJECT API URL. Use the Postgres connection string instead (the backend's own DATABASE_URL)."
        : "";
      throw new Error(`Couldn't query the ${side} database (${hostOf(process.env[envName])}): ${err.message}${hint}`);
    });
  const [srcMig, tgtMig] = await Promise.all([connect(source, "source", "SOURCE_DATABASE_URL"), connect(target, "target", "TARGET_DATABASE_URL")]);
  if (!srcMig) throw new Error("Source has no schema_migrations table. Is SOURCE_DATABASE_URL the right database?");
  if (!tgtMig) throw new Error("Target has no schema_migrations table. Run `npm run migrate` against the target first.");
  const missingOnTarget = srcMig.filter((f) => !tgtMig.includes(f));
  const extraOnTarget = tgtMig.filter((f) => !srcMig.includes(f));
  if (missingOnTarget.length || extraOnTarget.length) {
    throw new Error(
      `Migrations differ.\n  applied on source only: ${missingOnTarget.join(", ") || "none"}\n  applied on target only: ${extraOnTarget.join(", ") || "none"}\n` +
        "Bring both to the same set (usually: run `npm run migrate` against the source too) and re-run."
    );
  }

  const [srcTables, tgtTables] = await Promise.all([listTables(source), listTables(target)]);
  const notOnTarget = srcTables.filter((t) => !tgtTables.includes(t));
  if (notOnTarget.length) throw new Error(`Tables on the source but not the target (created outside migrations?): ${notOnTarget.join(", ")}`);
  const notOnSource = tgtTables.filter((t) => !srcTables.includes(t));
  if (notOnSource.length) console.warn(`⚠️  Tables on the target only (left empty): ${notOnSource.join(", ")}`);

  const plan = [];
  for (const table of await orderByForeignKeys(target, srcTables)) {
    const [srcCols, tgtCols] = await Promise.all([listColumns(source, table), listColumns(target, table)]);
    // Compared by name, not position: columns added by migrations that ran in a different order (e.g.
    // the two 038_* files) sit in a different physical order, which is harmless. The copy names every
    // column explicitly on both the SELECT and the INSERT.
    const describe = (cols) => cols.map((c) => `${c.name} ${c.type}`).sort().join(", ");
    if (describe(srcCols) !== describe(tgtCols)) {
      throw new Error(`Column mismatch on ${table}.\n  source: ${describe(srcCols)}\n  target: ${describe(tgtCols)}`);
    }
    plan.push({ table, columns: tgtCols.filter((c) => !c.generated), hasIdentity: tgtCols.some((c) => c.identity) });
  }
  console.log(`✅ Preflight: ${srcMig.length} migrations match, ${plan.length} tables with identical columns.`);
  return plan;
}

async function copyTable(sourceClient, target, { table, columns, hasIdentity }) {
  const cursor = `copy_${table.replace(/[^a-z0-9_]/gi, "_")}`;
  const selectList = columns.map((c) => `${q(c.name)}::text`).join(", ");
  const insertCols = columns.map((c) => q(c.name)).join(", ");
  const rowsPerInsert = Math.max(1, Math.floor(MAX_PARAMS_PER_INSERT / columns.length));
  const overriding = hasIdentity ? " OVERRIDING SYSTEM VALUE" : "";

  await sourceClient.query(`DECLARE ${q(cursor)} NO SCROLL CURSOR FOR SELECT ${selectList} FROM public.${q(table)}`);
  const targetClient = await target.connect();
  // A dropped connection on a checked-out client is emitted as 'error' on the client, and with no
  // listener that crashes the process. The in-flight query rejects anyway and is reported below.
  const ignoreClientError = () => {};
  targetClient.on("error", ignoreClientError);
  let copied = 0;
  let fetchRows = FETCH_START_ROWS;
  let lastProgress = 0;
  try {
    await targetClient.query("BEGIN");
    for (;;) {
      const { rows } = await sourceClient.query({ text: `FETCH ${fetchRows} FROM ${q(cursor)}`, rowMode: "array" });
      if (rows.length === 0) break;
      let bytes = 0;
      for (const row of rows) for (const v of row) if (v) bytes += v.length;
      const perRow = Math.max(1, bytes / rows.length);
      fetchRows = Math.min(FETCH_MAX_ROWS, Math.max(FETCH_MIN_ROWS, Math.floor(FETCH_TARGET_BYTES / perRow)));
      for (const chunk of chunkArray(rows, rowsPerInsert)) {
        const params = [];
        const tuples = chunk.map((row) => {
          const placeholders = row.map((value, i) => {
            params.push(value);
            return `$${params.length}::${columns[i].type}`;
          });
          return `(${placeholders.join(", ")})`;
        });
        await targetClient.query(`INSERT INTO public.${q(table)} (${insertCols})${overriding} VALUES ${tuples.join(", ")}`, params);
      }
      copied += rows.length;
      if (copied - lastProgress >= 20000 && (lastProgress = copied)) process.stdout.write(`   ${table}: ${copied} rows...\r`);
    }
    await targetClient.query("COMMIT");
  } catch (err) {
    await targetClient.query("ROLLBACK").catch(() => {});
    throw new Error(`Copying ${table} failed after ${copied} rows: ${err.message}`);
  } finally {
    targetClient.off("error", ignoreClientError); // the pool reuses this client for the next table
    targetClient.release();
    await sourceClient.query(`CLOSE ${q(cursor)}`).catch(() => {});
  }
  console.log(`📦 ${table}: ${copied} rows`);
  return copied;
}

/** Point every serial/identity sequence on the target past the copied ids. */
async function resetSequences(target, plan) {
  let n = 0;
  for (const { table, columns } of plan) {
    for (const c of columns) {
      const { rows } = await target.query("SELECT pg_get_serial_sequence($1, $2) AS seq", [`public.${q(table)}`, c.name]);
      const seq = rows[0]?.seq;
      if (!seq) continue;
      await target.query(
        `SELECT setval($1, COALESCE((SELECT MAX(${q(c.name)}) FROM public.${q(table)}), 0) + 1, false)`,
        [seq]
      );
      n++;
    }
  }
  console.log(`🔢 ${n} sequence(s) set past the copied ids.`);
}

async function verify(source, target, tables) {
  const [src, tgt] = await Promise.all([countRows(source, tables), countRows(target, tables)]);
  const bad = tables.filter((t) => src[t] !== tgt[t]);
  const total = tables.reduce((s, t) => s + src[t], 0);
  for (const t of tables) console.log(`${src[t] === tgt[t] ? "  ✓" : "  ✗"} ${t.padEnd(40)} source ${String(src[t]).padStart(9)}  target ${String(tgt[t]).padStart(9)}`);
  if (bad.length) {
    console.error(`❌ Row counts differ on ${bad.length} table(s): ${bad.join(", ")}`);
    process.exitCode = 1;
  } else {
    console.log(`✅ All ${tables.length} tables match (${total} rows).`);
  }
}

async function main() {
  const srcUrl = process.env.SOURCE_DATABASE_URL;
  const tgtUrl = process.env.TARGET_DATABASE_URL;
  if (srcUrl && tgtUrl && srcUrl === tgtUrl) throw new Error("SOURCE_DATABASE_URL and TARGET_DATABASE_URL are the same database.");
  const source = makePool("SOURCE_DATABASE_URL");
  const target = makePool("TARGET_DATABASE_URL");
  console.log(`Source: ${hostOf(srcUrl)}\nTarget: ${hostOf(tgtUrl)}`);

  try {
    const plan = await preflight(source, target);
    const tables = plan.map((p) => p.table);

    if (VERIFY_ONLY) return await verify(source, target, tables);

    const targetCounts = await countRows(target, tables);
    const nonEmpty = tables.filter((t) => targetCounts[t] > 0);
    if (DRY_RUN) {
      const srcCounts = await countRows(source, tables);
      for (const t of tables) console.log(`   ${t.padEnd(40)} ${String(srcCounts[t]).padStart(9)} rows${targetCounts[t] ? `  (target already has ${targetCounts[t]})` : ""}`);
      console.log(`Dry run: would copy ${tables.reduce((s, t) => s + srcCounts[t], 0)} rows in this order. Nothing written.`);
      return;
    }
    if (nonEmpty.length && !TRUNCATE) {
      throw new Error(`Target tables already have rows: ${nonEmpty.join(", ")}. Re-run with --truncate to empty them first.`);
    }
    if (TRUNCATE) {
      await target.query(`TRUNCATE ${tables.map((t) => `public.${q(t)}`).join(", ")}`);
      console.log(`🧹 Emptied ${tables.length} target tables.`);
    }

    const sourceClient = await source.connect();
    sourceClient.on("error", () => {}); // see copyTable: the failing query reports the error
    const started = Date.now();
    try {
      await sourceClient.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      for (const entry of plan) await copyTable(sourceClient, target, entry);
      await sourceClient.query("COMMIT");
    } catch (err) {
      await sourceClient.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      sourceClient.release();
    }
    console.log(`⏱️  Copied in ${Math.round((Date.now() - started) / 1000)}s.`);

    await resetSequences(target, plan);
    await target.query("ANALYZE");
    await verify(source, target, tables);
  } finally {
    await Promise.all([source.end(), target.end()]);
  }
}

main().catch((err) => {
  console.error("❌", err.message);
  process.exitCode = 1;
});
