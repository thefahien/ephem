import { randomBytes, timingSafeEqual } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { compileExpr, evalExpr, ExprError, type Expr } from "./expr.ts";
import { Store, type DashRow, type EventRow } from "./store.ts";
import { BadRequest, HttpError, fmtDur, isObj, parseDur, sha256, stableStringify, type Obj } from "./util.ts";

export const MAX_STATE = 1_000_000;          // bytes of JSON per push
export const MAX_PAGE = 2_000_000;           // bytes of custom HTML
export const COALESCE_MS = 10_000;           // at most one stored snapshot per 10 s; the latest always wins
export const STALE_MS = 10 * 60_000;         // no push for 10 min: shown as stale (not closed)
export const DEFAULT_MAX_S = 30 * 86400;
export const LEVELS = ["info", "warn", "error"] as const;
export type Level = (typeof LEVELS)[number];

export interface Goal { expr: string; met: boolean; met_at: number | null }
export interface Template { name: string; about: string; example: unknown }

export interface HubOptions {
  db: string;
  assets: string;                    // dir holding ui/ templates/ skills/
  publicUrl?: string;
  webhookUrl?: string;
  createKey?: string;
  thinAfterS?: number;               // closed this long ago: thin history (default 7d; 0 = never)
  thinKeep?: number;                 // snapshots kept per thinned dashboard (default 200)
  retainS?: number;                  // closed this long ago: delete entirely (default 0 = keep forever)
  now?: () => number;
  log?: (msg: string) => void;
}

export type Broadcast = (msg: Obj) => void;

export interface DashMeta extends Omit<DashRow, "page_html" | "token_hash" | "goals_json" | "fails_json" | "status"> {
  status: "live" | "stale" | "closed";
  goals: Goal[];
  fails: Goal[];
  custom_page: boolean;
  url: string | null;
}

export class Hub {
  store: Store;
  opts: Required<Omit<HubOptions, "publicUrl" | "webhookUrl" | "createKey">> &
    Pick<HubOptions, "publicUrl" | "webhookUrl" | "createKey">;
  private listeners = new Set<Broadcast>();
  private compiled = new Map<string, Expr>();
  pending: Promise<unknown>[] = [];   // in-flight webhooks (tests await these)

  constructor(DB: typeof DatabaseSync, o: HubOptions) {
    this.opts = {
      thinAfterS: 7 * 86400, thinKeep: 200, retainS: 0, now: Date.now,
      log: (m) => console.error(m), ...o,
    };
    this.opts.publicUrl = (o.publicUrl ?? "").replace(/\/+$/, "") || undefined;
    this.store = new Store(DB, o.db);
  }

  now(): number { return this.opts.now(); }

  // ---------------------------------------------------------------- broadcast
  subscribe(f: Broadcast): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }

  private emit(msg: Obj): void {
    for (const f of this.listeners) {
      try { f(msg); } catch (e) { this.opts.log(`listener: ${String(e)}`); }
    }
  }

  // ---------------------------------------------------------------- reads
  meta(r: DashRow): DashMeta {
    const { page_html, token_hash, goals_json, fails_json, ...rest } = r;
    void token_hash;
    let status: DashMeta["status"] = r.status;
    if (status === "live" && this.now() - (r.last_push_at ?? r.created_at) > STALE_MS) status = "stale";
    return {
      ...rest, status, page_rev: r.page_rev ?? 0, thinned_at: r.thinned_at ?? null,
      goals: JSON.parse(goals_json || "[]") as Goal[], fails: JSON.parse(fails_json || "[]") as Goal[],
      custom_page: Boolean(page_html), url: this.opts.publicUrl ? `${this.opts.publicUrl}/d/${r.id}` : null,
    };
  }

  get(id: string): DashRow | undefined { return this.store.get(id); }

  mustGet(id: string): DashRow {
    const r = this.store.get(id);
    if (!r) throw new HttpError(404, "no such dashboard");
    return r;
  }

  list(status = "all", limit = 500): DashMeta[] {
    const rows = this.store.q(
      "SELECT * FROM dashboards ORDER BY CASE WHEN status='live' THEN 0 ELSE 1 END, COALESCE(closed_at, created_at) DESC LIMIT ?",
    ).all(Math.max(1, Math.min(limit, 5000))) as unknown as DashRow[];
    const out = rows.map((r) => this.meta(r));
    return status === "all" ? out : out.filter((d) => d.status === status);
  }

  state(id: string, seq?: number): { seq: number; at: number; state: unknown } | null {
    const r = (seq === undefined
      ? this.store.q("SELECT seq, at, body FROM states WHERE dashboard_id=? ORDER BY seq DESC LIMIT 1").get(id)
      : this.store.q("SELECT seq, at, body FROM states WHERE dashboard_id=? AND seq<=? ORDER BY seq DESC LIMIT 1").get(id, seq)
    ) as { seq: number; at: number; body: Uint8Array } | undefined;
    if (!r) return null;
    return { seq: r.seq, at: r.at, state: JSON.parse(inflateSync(r.body).toString("utf8")) };
  }

  stateIndex(id: string): [number, number][] {
    return (this.store.q("SELECT seq, at FROM states WHERE dashboard_id=? ORDER BY seq").all(id) as { seq: number; at: number }[])
      .map((x) => [x.seq, x.at]);
  }

  events(id: string, until?: number, limit = 300): EventRow[] {
    const rows = this.store.q("SELECT id, at, level, text FROM events WHERE dashboard_id=? AND at<=? ORDER BY id DESC LIMIT ?")
      .all(id, until ?? Number.MAX_SAFE_INTEGER, limit) as unknown as EventRow[];
    return rows.reverse();
  }

  page(id: string): string {
    const r = this.mustGet(id);
    if (r.page_html) return r.page_html;
    const f = join(this.opts.assets, "templates", r.template, "index.html");
    if (!existsSync(f)) throw new HttpError(404, `template ${r.template} is missing`);
    return readFileSync(f, "utf8");
  }

  templates(): Template[] {
    const dir = join(this.opts.assets, "templates");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).sort().flatMap((name) => {
      const d = join(dir, name);
      if (!existsSync(join(d, "index.html"))) return [];
      const about = existsSync(join(d, "README.md")) ? readFileSync(join(d, "README.md"), "utf8").trim() : "";
      const example = existsSync(join(d, "example.json")) ? JSON.parse(readFileSync(join(d, "example.json"), "utf8")) as unknown : null;
      return [{ name, about, example }];
    });
  }

  // ---------------------------------------------------------------- auth
  tokenOk(r: DashRow, token: string | undefined): boolean {
    if (!token) return false;
    return safeEq(sha256(token), r.token_hash);
  }

  keyOk(key: string | undefined): boolean {
    return !this.opts.createKey || (key !== undefined && safeEq(key, this.opts.createKey));
  }

  // ---------------------------------------------------------------- writes
  private tree(src: string): Expr {
    let t = this.compiled.get(src);
    if (!t) {
      t = compileExpr(src);
      if (this.compiled.size > 5000) this.compiled.clear();
      this.compiled.set(src, t);
    }
    return t;
  }

  create(body: unknown): { id: string; token: string; url: string | null } {
    const b = isObj(body) ? body : {};
    const slug = String(b.slug ?? "dash").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "dash";
    const goals = rules(b.goals, "goal"), fails = rules(b.fails, "fail");
    for (const g of [...goals, ...fails]) compileExpr(g.expr);
    const prog = b.progress ? String(b.progress) : null;
    if (prog) compileExpr(prog);
    const { template, html } = this.pageSpec(b.template, b.html);
    const owner = b.owner ? String(b.owner) : null;
    if (owner && !/^https?:\/\//.test(owner)) throw new BadRequest("owner must be an http(s) link");
    const token = randomBytes(24).toString("base64url");
    const t = this.now();
    let id = "";
    for (let i = 0; i < 20 && (!id || this.get(id)); i++) id = `${slug}-${randomBytes(i < 10 ? 2 : 4).toString("hex")}`;
    this.store.q(`INSERT INTO dashboards(id, slug, title, template, page_html, owner, host, status, goals_json,
        fails_json, progress_expr, idle_s, ttl_s, max_s, pinned, token_hash, created_at, page_rev)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`).run(
      id, slug, String(b.title ?? slug).slice(0, 200), template, html, owner, String(b.host ?? "").slice(0, 80), "live",
      JSON.stringify(goals), JSON.stringify(fails), prog, parseDur(b.idle), parseDur(b.ttl),
      parseDur(b.max) ?? DEFAULT_MAX_S, b.pinned ? 1 : 0, sha256(token), t,
    );
    this.addEvent(id, "info", "created");
    this.emitDash(id);
    return { id, token, url: this.opts.publicUrl ? `${this.opts.publicUrl}/d/${id}` : null };
  }

  private pageSpec(template: unknown, html: unknown): { template: string; html: string | null } {
    if (html !== undefined && html !== null && html !== "") {
      if (typeof html !== "string") throw new BadRequest("html must be a string");
      if (Buffer.byteLength(html) > MAX_PAGE) throw new BadRequest("page too large (max 2 MB)");
      return { template: "custom", html };
    }
    const name = String(template ?? "json");
    if (!/^[a-z0-9_-]{1,40}$/.test(name) || !existsSync(join(this.opts.assets, "templates", name, "index.html"))) {
      throw new BadRequest(`unknown template ${JSON.stringify(name)} (have: ${this.templates().map((x) => x.name).join(", ")})`);
    }
    return { template: name, html: null };
  }

  /** Replace the page of a live or closed dashboard (template switch or new custom HTML). */
  setPage(id: string, body: unknown): { page_rev: number } {
    const r = this.mustGet(id);
    const b = isObj(body) ? body : {};
    const { template, html } = this.pageSpec(b.template, b.html);
    const rev = (r.page_rev ?? 0) + 1;
    this.store.q("UPDATE dashboards SET template=?, page_html=?, page_rev=? WHERE id=?").run(template, html, rev, id);
    this.addEvent(id, "info", `page updated (${template}, rev ${rev})`);
    this.emitDash(id);
    return { page_rev: rev };
  }

  addEvent(id: string, level: Level, text: string, data?: unknown, at?: number): EventRow {
    const t = at ?? this.now();
    const tx = String(text).slice(0, 2000);
    const res = this.store.q("INSERT INTO events(dashboard_id, at, level, text, data_json) VALUES(?,?,?,?,?)")
      .run(id, t, level, tx, data === undefined ? null : JSON.stringify(data));
    const ev: EventRow = { id: Number(res.lastInsertRowid), at: t, level, text: tx };
    this.emit({ type: "event", id, event: ev });
    return ev;
  }

  push(id: string, state: unknown): { seq: number; stored: boolean } {
    const r = this.mustGet(id);
    if (r.status !== "live") throw new HttpError(410, "closed", { outcome: r.outcome });
    const raw = stableStringify(state ?? null);
    if (Buffer.byteLength(raw) > MAX_STATE) throw new HttpError(413, "state over 1 MB");
    const h = sha256(raw).slice(0, 16);
    const t = this.now();
    const env: Obj = isObj(state) ? { ...state } : { value: state };
    env.age = (t - r.created_at) / 1000;
    let progress = r.progress;
    if (r.progress_expr) {
      const p = evalExpr(this.tree(r.progress_expr), env);
      if (typeof p === "number" && Number.isFinite(p)) progress = clamp01(p);
    } else if (typeof env.progress === "number" && Number.isFinite(env.progress)) progress = clamp01(env.progress);
    const statusText = typeof env.status_text === "string" ? env.status_text.slice(0, 200) : r.status_text;
    const goals = JSON.parse(r.goals_json || "[]") as Goal[];
    const fails = JSON.parse(r.fails_json || "[]") as Goal[];
    const flips: [Goal, "goal" | "fail"][] = [];
    for (const [list, kind] of [[goals, "goal"], [fails, "fail"]] as const) {
      for (const g of list) {
        let met = false;
        try { met = Boolean(truthyOf(evalExpr(this.tree(g.expr), env))); } catch (e) { if (!(e instanceof ExprError)) throw e; }
        if (met !== g.met) { g.met = met; g.met_at = met ? t : null; flips.push([g, kind]); }
      }
    }
    const { seq, stored } = this.store.tx(() => {
      const last = this.store.q("SELECT seq, at, hash FROM states WHERE dashboard_id=? ORDER BY seq DESC LIMIT 1").get(id) as
        { seq: number; at: number; hash: string } | undefined;
      let seq = last?.seq ?? 0, stored = false;
      if (!last || last.hash !== h) {
        stored = true;
        const body = deflateSync(raw, { level: 6 });
        const n = (this.store.q("SELECT COUNT(*) AS n FROM states WHERE dashboard_id=?").get(id) as { n: number }).n;
        // coalesce: overwrite the newest snapshot if it is younger than COALESCE_MS, but never the first one
        if (last && t - last.at < COALESCE_MS && n > 1) {
          this.store.q("UPDATE states SET at=?, hash=?, body=? WHERE dashboard_id=? AND seq=?").run(t, h, body, id, seq);
        } else {
          seq += 1;
          this.store.q("INSERT INTO states(dashboard_id, seq, at, hash, body) VALUES(?,?,?,?,?)").run(id, seq, t, h, body);
        }
      }
      this.store.q(`UPDATE dashboards SET last_push_at=?, pushes=pushes+1, progress=?, status_text=?, goals_json=?,
          fails_json=? WHERE id=?`).run(t, progress, statusText || null, JSON.stringify(goals), JSON.stringify(fails), id);
      return { seq, stored };
    });
    for (const [g, kind] of flips) {
      this.addEvent(id, kind === "fail" ? "warn" : "info", `${kind} ${g.met ? "met" : "no longer met"}: ${g.expr}`);
    }
    if (stored) this.emit({ type: "state", id, seq, at: t, state });
    this.emitDash(id);
    const hit = fails.find((f) => f.met);
    if (hit) this.close(id, "failed", `fail condition: ${hit.expr}`);
    else if (goals.length && goals.every((g) => g.met)) this.close(id, "achieved", `goals met: ${goals.map((g) => g.expr).join("; ")}`);
    return { seq, stored };
  }

  close(id: string, outcome: string, reason: string): boolean {
    const t = this.now();
    const res = this.store.q("UPDATE dashboards SET status='closed', outcome=?, close_reason=?, closed_at=? WHERE id=? AND status='live'")
      .run(outcome, reason.slice(0, 500), t, id);
    if (!res.changes) return false;
    this.addEvent(id, outcome === "failed" || outcome === "abandoned" ? "warn" : "info", `closed (${outcome}): ${reason}`);
    const r = this.emitDash(id);
    if (r) this.webhook(r);
    return true;
  }

  setPinned(id: string, pinned: boolean): void {
    this.mustGet(id);
    this.store.q("UPDATE dashboards SET pinned=? WHERE id=?").run(pinned ? 1 : 0, id);
    this.emitDash(id);
  }

  remove(id: string): void {
    this.mustGet(id);
    this.store.tx(() => {
      for (const t of ["states", "events"]) this.store.q(`DELETE FROM ${t} WHERE dashboard_id=?`).run(id);
      this.store.q("DELETE FROM dashboards WHERE id=?").run(id);
    });
    this.emit({ type: "deleted", id });
  }

  private emitDash(id: string): DashRow | undefined {
    const r = this.get(id);
    if (r) this.emit({ type: "dash", dash: this.meta(r) });
    return r;
  }

  private webhook(r: DashRow): void {
    const url = this.opts.webhookUrl;
    if (!url) return;
    const m = this.meta(r);
    const body = {
      event: "closed", id: m.id, title: m.title, outcome: m.outcome, reason: m.close_reason, host: m.host || null,
      duration_s: ((r.closed_at ?? this.now()) - r.created_at) / 1000, url: m.url,
    };
    const p = fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000) })
      .then((res) => { if (!res.ok) this.opts.log(`webhook: HTTP ${res.status}`); })
      .catch((e: unknown) => this.opts.log(`webhook failed: ${String(e)}`))
      .finally(() => { this.pending = this.pending.filter((x) => x !== p); });
    this.pending.push(p);
  }

  // ---------------------------------------------------------------- housekeeping
  /** Time-based rules (idle, ttl, max). Run every few seconds. */
  reap(): void {
    const t = this.now();
    const rows = this.store.q("SELECT * FROM dashboards WHERE status='live' AND pinned=0").all() as unknown as DashRow[];
    for (const r of rows) {
      const last = r.last_push_at ?? r.created_at;
      if (r.idle_s && t - last > r.idle_s * 1000) this.close(r.id, "abandoned", `no push for ${fmtDur(r.idle_s)}`);
      else if (r.ttl_s && t - r.created_at > r.ttl_s * 1000) this.close(r.id, "expired", `ttl ${fmtDur(r.ttl_s)} reached`);
      else if (r.max_s && t - r.created_at > r.max_s * 1000) this.close(r.id, "expired", `max age ${fmtDur(r.max_s)} reached`);
    }
  }

  /** Thin the history of long-closed dashboards and drop expired ones. Run every hour or so. */
  housekeep(): { thinned: number; deleted: number } {
    const t = this.now();
    let thinned = 0, deleted = 0;
    if (this.opts.retainS > 0) {
      const old = this.store.q("SELECT id FROM dashboards WHERE status='closed' AND pinned=0 AND closed_at < ?")
        .all(t - this.opts.retainS * 1000) as { id: string }[];
      for (const { id } of old) { this.remove(id); deleted++; }
    }
    if (this.opts.thinAfterS > 0) {
      const rows = this.store.q("SELECT id FROM dashboards WHERE status='closed' AND thinned_at IS NULL AND closed_at < ?")
        .all(t - this.opts.thinAfterS * 1000) as { id: string }[];
      for (const { id } of rows) { this.thin(id, this.opts.thinKeep); thinned++; }
    }
    return { thinned, deleted };
  }

  /** Keep the first, the last, and up to `keep` snapshots evenly spread in time. */
  thin(id: string, keep: number): number {
    const idx = this.stateIndex(id);
    let removed = 0;
    if (idx.length > keep && keep >= 2) {
      const first = idx[0] as [number, number], last = idx[idx.length - 1] as [number, number];
      const span = last[1] - first[1] || 1;
      const kept = new Set<number>([first[0], last[0]]);
      const slots = new Set<number>();
      for (const [seq, at] of idx) {
        const slot = Math.floor(((at - first[1]) / span) * (keep - 1));
        if (!slots.has(slot)) { slots.add(slot); kept.add(seq); }
      }
      this.store.tx(() => {
        for (const [seq] of idx) {
          if (!kept.has(seq)) { this.store.q("DELETE FROM states WHERE dashboard_id=? AND seq=?").run(id, seq); removed++; }
        }
      });
    }
    this.store.q("UPDATE dashboards SET thinned_at=? WHERE id=?").run(this.now(), id);
    if (removed) this.addEvent(id, "info", `history thinned: kept ${idx.length - removed} of ${idx.length} snapshots`);
    return removed;
  }
}

function rules(x: unknown, kind: string): Goal[] {
  const list = x === undefined || x === null ? [] : Array.isArray(x) ? x : [x];
  if (list.length > 20) throw new BadRequest(`too many ${kind}s (max 20)`);
  return list.map((e) => ({ expr: String(e), met: false, met_at: null }));
}

function truthyOf(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

function clamp01(x: number): number { return Math.max(0, Math.min(1, x)); }

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
