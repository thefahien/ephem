import type { DatabaseSync as DB, StatementSync } from "node:sqlite";

/* SQLite layout. Same tables as the Python prototype (schema v1), so an existing ephem.db opens as is;
   v2 adds page_rev (custom page updates) and thinned_at (history thinning). */
export const SCHEMA_VERSION = 2;

export interface DashRow {
  id: string; slug: string; title: string; template: string; page_html: string | null;
  owner: string | null; host: string | null; status: "live" | "closed"; outcome: string | null;
  close_reason: string | null; goals_json: string; fails_json: string; progress_expr: string | null;
  idle_s: number | null; ttl_s: number | null; max_s: number | null; pinned: number;
  token_hash: string; created_at: number; last_push_at: number | null; closed_at: number | null;
  progress: number | null; status_text: string | null; pushes: number; page_rev: number;
  thinned_at: number | null;
}

export interface StateRow { seq: number; at: number; hash: string; body: Uint8Array }
export interface EventRow { id: number; at: number; level: string; text: string }

export class Store {
  db: DB;
  private cache = new Map<string, StatementSync>();

  constructor(DatabaseSync: typeof DB, path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10000; PRAGMA foreign_keys=OFF;");
    this.migrate();
  }

  private migrate(): void {
    const v = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (v < 1) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS dashboards(
          id TEXT PRIMARY KEY, slug TEXT, title TEXT, template TEXT, page_html TEXT,
          owner TEXT, host TEXT, status TEXT, outcome TEXT, close_reason TEXT,
          goals_json TEXT, fails_json TEXT, progress_expr TEXT,
          idle_s INTEGER, ttl_s INTEGER, max_s INTEGER, pinned INTEGER DEFAULT 0,
          token_hash TEXT, created_at INTEGER, last_push_at INTEGER, closed_at INTEGER,
          progress REAL, status_text TEXT, pushes INTEGER DEFAULT 0);
        CREATE INDEX IF NOT EXISTS dash_status ON dashboards(status, created_at);
        CREATE TABLE IF NOT EXISTS states(
          dashboard_id TEXT, seq INTEGER, at INTEGER, hash TEXT, body BLOB,
          PRIMARY KEY(dashboard_id, seq));
        CREATE TABLE IF NOT EXISTS events(
          id INTEGER PRIMARY KEY AUTOINCREMENT, dashboard_id TEXT, at INTEGER,
          level TEXT, text TEXT, data_json TEXT);
        CREATE INDEX IF NOT EXISTS ev_dash ON events(dashboard_id, at);`);
    }
    if (v < 2) {
      const cols = (this.db.prepare("PRAGMA table_info(dashboards)").all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes("page_rev")) this.db.exec("ALTER TABLE dashboards ADD COLUMN page_rev INTEGER DEFAULT 0");
      if (!cols.includes("thinned_at")) this.db.exec("ALTER TABLE dashboards ADD COLUMN thinned_at INTEGER");
      this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
    }
  }

  q(sql: string): StatementSync {
    let s = this.cache.get(sql);
    if (!s) { s = this.db.prepare(sql); this.cache.set(sql, s); }
    return s;
  }

  tx<T>(f: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = f();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  get(id: string): DashRow | undefined {
    return this.q("SELECT * FROM dashboards WHERE id=?").get(id) as DashRow | undefined;
  }

  close(): void { this.db.close(); }
}
