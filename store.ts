import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * The factory database: each run with the definition it ran (its FACTORY.md as read at the start), the output of its
 * host inputs, how many setup attempts it made, its checkpointed phase and temp workspace path, its outcome and report,
 * and what was published from it; and per factory whether unattended runs are enabled, pinned to the definition's hash
 * when enabled. A v3 database is migrated in place to v4; any other version is dropped and recreated.
 */
const VERSION = 4;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, factory TEXT NOT NULL, trigger TEXT NOT NULL, status TEXT\
 NOT NULL, created INTEGER NOT NULL, ended INTEGER, pid INTEGER NOT NULL, cancel INTEGER NOT NULL DEFAULT 0,\
 source TEXT NOT NULL, sha TEXT, model TEXT NOT NULL, turns INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT\
 NULL DEFAULT 0, tool_errors INTEGER NOT NULL DEFAULT 0, setup_attempts INTEGER NOT NULL DEFAULT 0, input\
 INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0,\
 cache_write INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0, cost_input REAL NOT NULL DEFAULT 0,\
 cost_output REAL NOT NULL DEFAULT 0, cost_cache_read REAL NOT NULL DEFAULT 0, cost_cache_write REAL NOT NULL\
 DEFAULT 0, inputs TEXT NOT NULL DEFAULT '[]', checks TEXT NOT NULL DEFAULT '[]', report TEXT, patch TEXT,\
 diff_stat TEXT, error TEXT, publish TEXT, issue_url TEXT, pr_url TEXT, phase TEXT, workspace_path TEXT, updated\
 INTEGER);
CREATE INDEX IF NOT EXISTS runs_factory ON runs(factory, created);
CREATE UNIQUE INDEX IF NOT EXISTS runs_one_running ON runs(factory) WHERE status = 'running';
CREATE TABLE IF NOT EXISTS enabled (factory TEXT PRIMARY KEY, hash TEXT NOT NULL, at INTEGER NOT NULL);
`;

function migrateV3ToV4(db: DatabaseSync) {
  const columns = new Set((db.prepare("PRAGMA table_info(runs)").all() as { name: string }[]).map((col) => col.name));
  if (!columns.has("phase")) db.exec("ALTER TABLE runs ADD COLUMN phase TEXT");
  if (!columns.has("workspace_path")) db.exec("ALTER TABLE runs ADD COLUMN workspace_path TEXT");
  if (!columns.has("updated")) db.exec("ALTER TABLE runs ADD COLUMN updated INTEGER");
  const now = Date.now();
  const running = rows<{ id: string; factory: string }>(db.prepare("SELECT id, factory FROM runs WHERE status = 'running' ORDER BY created DESC, rowid DESC").all());
  const seen = new Set<string>();
  const markDuplicate = db.prepare("UPDATE runs SET status = 'interrupted', ended = COALESCE(ended, ?), updated = ?, error = COALESCE(error, 'superseded duplicate running row during v4 migration') WHERE id = ?");
  for (const row of running) {
    if (seen.has(row.factory)) markDuplicate.run(now, now, row.id);
    else seen.add(row.factory);
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS runs_one_running ON runs(factory) WHERE status = 'running'; PRAGMA user_version=${VERSION};`);
}

export function withStore<T>(dir: string, fn: (db: DatabaseSync) => T): T {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, "factory.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;");
    const current = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (current !== VERSION) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
        if (version === 3) migrateV3ToV4(db);
        else if (version !== VERSION) db.exec(`DROP TABLE IF EXISTS runs; DROP TABLE IF EXISTS enabled; PRAGMA user_version=${VERSION};`);
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    }
    db.exec(SCHEMA);
    return fn(db);
  } finally { db.close(); }
}
/**
 * Reads the store as it is: opened read-only, so it never creates, migrates or writes it, for reads made often (a run's
 * cancel poll). Throws when there is no store.
 */
export function readStore<T>(dir: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dir, "factory.sqlite"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000;");
    return fn(db);
  } finally { db.close(); }
}
/** Plain objects for rows, which node:sqlite returns with a null prototype. */
export const rows = <T>(list: unknown[]) => list.map((row) => ({ ...(row as object) })) as T[];
