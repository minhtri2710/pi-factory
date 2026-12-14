import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * The factory database: each run with the definition it ran (its FACTORY.md as read at the start), its outcome and
 * report; and per factory whether unattended runs are enabled, pinned to the definition's hash when enabled.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, factory TEXT NOT NULL, trigger TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, ended INTEGER, pid INTEGER NOT NULL, cancel INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL, sha TEXT, model TEXT NOT NULL, turns INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0, tool_errors INTEGER NOT NULL DEFAULT 0, input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0, cost_input REAL NOT NULL DEFAULT 0, cost_output REAL NOT NULL DEFAULT 0, cost_cache_read REAL NOT NULL DEFAULT 0, cost_cache_write REAL NOT NULL DEFAULT 0, checks TEXT NOT NULL DEFAULT '[]', report TEXT, patch TEXT, diff_stat TEXT, error TEXT);
CREATE INDEX IF NOT EXISTS runs_factory ON runs(factory, created);
CREATE TABLE IF NOT EXISTS enabled (factory TEXT PRIMARY KEY, hash TEXT NOT NULL, at INTEGER NOT NULL);
`;

export function withStore<T>(dir: string, fn: (db: DatabaseSync) => T): T {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, "factory.sqlite"));
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
    db.exec(SCHEMA);
    return fn(db);
  } finally { db.close(); }
}
/** Plain objects for rows, which node:sqlite returns with a null prototype. */
export const rows = <T>(list: unknown[]) => list.map((row) => ({ ...(row as object) })) as T[];
