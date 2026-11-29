import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hub, COALESCE_MS, STALE_MS } from "../src/hub.ts";
import { HttpError } from "../src/util.ts";
import { ASSETS, makeHub } from "./helpers.ts";

test("goals close the dashboard as achieved, and a closed dashboard refuses pushes", (t) => {
  const { hub, cleanup } = makeHub();
  t.after(cleanup);
  const { id } = hub.create({ slug: "dl", template: "jobs", goals: ["counts.queued == 0", "counts.running == 0"], progress: "counts.ok / total" });
  assert.match(id, /^dl-[0-9a-f]{4}$/);
  hub.push(id, { counts: { queued: 2, running: 1, ok: 1 }, total: 4 });
  let r = hub.get(id)!;
  assert.equal(r.status, "live");
  assert.equal(r.progress, 0.25);
  hub.push(id, { counts: { queued: 0, running: 1, ok: 3 }, total: 4 });
  assert.equal(hub.get(id)!.status, "live", "one of two goals is not enough");
  hub.push(id, { counts: { queued: 0, running: 0, ok: 4 }, total: 4 });
  r = hub.get(id)!;
  assert.equal(r.status, "closed");
  assert.equal(r.outcome, "achieved");
  assert.equal(r.progress, 1);
  assert.throws(() => hub.push(id, { a: 1 }), (e: unknown) => e instanceof HttpError && e.status === 410);
  const texts = hub.events(id).map((e) => e.text);
  assert.ok(texts.includes("goal met: counts.queued == 0"));
  assert.ok(texts.some((x) => x.startsWith("closed (achieved)")));
});

test("any fail condition closes as failed, even when goals are met too", (t) => {
  const { hub, cleanup } = makeHub();
  t.after(cleanup);
  const { id } = hub.create({ slug: "f", goals: ["done == true"], fails: ["errors > 5", "unit == 'failed'"] });
  hub.push(id, { done: false, errors: 2 });
  assert.equal(hub.get(id)!.status, "live");
  hub.push(id, { done: true, errors: 9 });
  assert.equal(hub.get(id)!.outcome, "failed");
  assert.match(hub.get(id)!.close_reason!, /errors > 5/);
});

test("goals can flip back before closing (all must hold on the same push)", (t) => {
  const { hub, cleanup } = makeHub();
  t.after(cleanup);
  const { id } = hub.create({ slug: "g", goals: ["a == 1", "b == 1"] });
  hub.push(id, { a: 1, b: 0 });
  hub.push(id, { a: 0, b: 1 });
  assert.equal(hub.get(id)!.status, "live");
  const goals = hub.meta(hub.get(id)!).goals;
  assert.deepEqual(goals.map((g) => g.met), [false, true]);
  assert.ok(hub.events(id).some((e) => e.text === "goal no longer met: a == 1"));
});

test("pushed progress and status_text are used when no --progress is set", (t) => {
  const { hub, cleanup } = makeHub();
  t.after(cleanup);
  const { id } = hub.create({ slug: "p" });
  hub.push(id, { progress: 1.7, status_text: "almost" });
  const m = hub.meta(hub.get(id)!);
  assert.equal(m.progress, 1, "clamped to 0..1");
  assert.equal(m.status_text, "almost");
});

test("history: identical pushes are dropped, quick pushes coalesce, first snapshot kept", (t) => {
  const { hub, clock, cleanup } = makeHub();
  t.after(cleanup);
  const { id } = hub.create({ slug: "h" });
  assert.equal(hub.push(id, { n: 1 }).stored, true);
  assert.equal(hub.push(id, { n: 1 }).stored, false, "same state");
  clock.add(1000);
  hub.push(id, { n: 2 });        // seq 2
  clock.add(1000);
  hub.push(id, { n: 3 });        // overwrites seq 2 (younger than COALESCE_MS)
  assert.deepEqual(hub.stateIndex(id).map(([s]) => s), [1, 2]);
  assert.deepEqual(hub.state(id)!.state, { n: 3 });
  assert.deepEqual(hub.state(id, 1)!.state, { n: 1 }, "the first snapshot is never overwritten");
  clock.add(COALESCE_MS + 1);
  hub.push(id, { n: 4 });
  assert.deepEqual(hub.stateIndex(id).map(([s]) => s), [1, 2, 3]);
  assert.deepEqual(hub.state(id, 2)!.state, { n: 3 });
  assert.equal(hub.push(id, { b: 1, a: 2 }).stored, true);
  clock.add(COALESCE_MS + 1);
  assert.equal(hub.push(id, { a: 2, b: 1 }).stored, false, "key order does not matter");
});

test("stale is derived; idle, ttl and max close via reap; pinned never closes", (t) => {
  const { hub, clock, cleanup } = makeHub();
  t.after(cleanup);
  const idle = hub.create({ slug: "idle", idle: "30m" }).id;
  const ttl = hub.create({ slug: "ttl", ttl: "2h" }).id;
  const max = hub.create({ slug: "max", max: "1d" }).id;
  const pin = hub.create({ slug: "pin", idle: "1m", pinned: true }).id;
  const plain = hub.create({ slug: "plain" }).id;
  clock.add(STALE_MS + 1);
  assert.equal(hub.meta(hub.get(plain)!).status, "stale");
  hub.push(plain, { x: 1 });
  assert.equal(hub.meta(hub.get(plain)!).status, "live");
  hub.reap();
  assert.equal(hub.get(idle)!.status, "live");
  clock.add(25 * 60_000);
  hub.push(ttl, { alive: true });
  hub.reap();
  assert.equal(hub.get(idle)!.outcome, "abandoned");
  assert.equal(hub.get(ttl)!.status, "live");
  clock.add(2 * 3600_000);
  hub.reap();
  assert.equal(hub.get(ttl)!.outcome, "expired");
  assert.equal(hub.get(max)!.status, "live");
  clock.add(86400_000);
  hub.reap();
  assert.equal(hub.get(max)!.outcome, "expired");
  assert.match(hub.get(max)!.close_reason!, /max age 1d/);
  assert.equal(hub.get(pin)!.status, "live");
  assert.equal(hub.get(plain)!.status, "live", "default max is 30 days");
});

test("create validates input", (t) => {
  const { hub, cleanup } = makeHub();
  t.after(cleanup);
  assert.throws(() => hub.create({ goals: ["open('x')"] }), /unknown function/);
  assert.throws(() => hub.create({ progress: "a =" }), /use ==/);
  assert.throws(() => hub.create({ template: "nope" }), /unknown template "nope" \(have: jobs, json, metrics, stages\)/);
  assert.throws(() => hub.create({ template: "../ui" }), /unknown template/);
  assert.throws(() => hub.create({ idle: "soon" }), /bad duration/);
  assert.throws(() => hub.create({ owner: "javascript:alert(1)" }), /owner must be/);
  assert.throws(() => hub.create({ html: "x".repeat(2_000_001) }), /page too large/);
  assert.throws(() => hub.create({ goals: Array(21).fill("a") }), /too many goals/);
  const a = hub.create({ slug: "  My Job!! / v2 " });
  assert.match(a.id, /^my-job-v2-[0-9a-f]{4}$/);
  assert.equal(hub.create({}).id.slice(0, 5), "dash-");
  const c = hub.create({ html: "<p>hi</p>" });
  assert.equal(hub.get(c.id)!.template, "custom");
  assert.equal(hub.page(c.id), "<p>hi</p>");
});

test("tokens: only the creator's token writes", (t) => {
  const { hub, cleanup } = makeHub();
  t.after(cleanup);
  const a = hub.create({ slug: "a" }), b = hub.create({ slug: "b" });
  const ra = hub.get(a.id)!;
  assert.equal(hub.tokenOk(ra, a.token), true);
  assert.equal(hub.tokenOk(ra, b.token), false);
  assert.equal(hub.tokenOk(ra, undefined), false);
  assert.equal(hub.tokenOk(ra, ""), false);
  assert.ok(!JSON.stringify(hub.meta(ra)).includes(ra.token_hash), "hash never leaves the hub");
});

test("page updates bump page_rev and switch template or html", (t) => {
  const { hub, cleanup } = makeHub();
  t.after(cleanup);
  const { id } = hub.create({ slug: "pg", template: "jobs" });
  assert.equal(hub.setPage(id, { html: "<b>v2</b>" }).page_rev, 1);
  assert.equal(hub.page(id), "<b>v2</b>");
  assert.equal(hub.setPage(id, { template: "metrics" }).page_rev, 2);
  const r = hub.get(id)!;
  assert.equal(r.template, "metrics");
  assert.equal(r.page_html, null);
  assert.throws(() => hub.setPage(id, { template: "zzz" }), /unknown template/);
});

test("remove deletes the dashboard, its states and events", (t) => {
  const { hub, cleanup } = makeHub();
  t.after(cleanup);
  const msgs: unknown[] = [];
  hub.subscribe((m) => msgs.push(m));
  const { id } = hub.create({ slug: "rm" });
  hub.push(id, { a: 1 });
  hub.remove(id);
  assert.equal(hub.get(id), undefined);
  assert.equal(hub.stateIndex(id).length, 0);
  assert.equal(hub.events(id).length, 0);
  assert.deepEqual(msgs.at(-1), { type: "deleted", id });
  assert.throws(() => hub.remove(id), (e: unknown) => e instanceof HttpError && e.status === 404);
});

test("housekeeping thins old closed dashboards and drops past the retention", (t) => {
  const { hub, clock, cleanup } = makeHub({ thinAfterS: 86400, thinKeep: 10, retainS: 30 * 86400 });
  t.after(cleanup);
  const { id } = hub.create({ slug: "long" });
  for (let i = 0; i < 100; i++) { hub.push(id, { i }); clock.add(COALESCE_MS + 1); }
  const keep = hub.create({ slug: "pinned", pinned: true }).id;
  hub.close(id, "manual", "done");
  hub.close(keep, "manual", "done");
  assert.equal(hub.stateIndex(id).length, 100);
  assert.deepEqual(hub.housekeep(), { thinned: 0, deleted: 0 }, "too recent");
  clock.add(86400_000 + 1);
  assert.equal(hub.housekeep().thinned, 2);
  const idx = hub.stateIndex(id);
  assert.ok(idx.length <= 11 && idx.length >= 8, `kept ${idx.length}`);
  assert.equal(idx[0]![0], 1, "first kept");
  assert.equal(idx.at(-1)![0], 100, "last kept");
  assert.deepEqual(hub.state(id)!.state, { i: 99 });
  assert.equal(hub.housekeep().thinned, 0, "thinned once only");
  clock.add(30 * 86400_000);
  assert.equal(hub.housekeep().deleted, 1);
  assert.equal(hub.get(id), undefined);
  assert.ok(hub.get(keep), "pinned dashboards are never deleted");
});

test("webhook receives a JSON summary on close", async (t) => {
  const got: unknown[] = [];
  const srv = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => { got.push(JSON.parse(b)); res.end("ok"); });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { hub, cleanup } = makeHub({ webhookUrl: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/hook`, publicUrl: "https://dash.example/" });
  t.after(() => { cleanup(); srv.close(); });
  const { id } = hub.create({ slug: "w", title: "Hooked", goals: ["ok"] });
  hub.push(id, { ok: true });
  await Promise.all(hub.pending);
  assert.equal(got.length, 1);
  assert.deepEqual({ ...(got[0] as object), duration_s: 0 }, {
    event: "closed", id, title: "Hooked", outcome: "achieved", reason: "goals met: ok", host: null, duration_s: 0,
    url: `https://dash.example/d/${id}`,
  });
});

test("webhook failure is logged, not thrown", async (t) => {
  const { hub, logs, cleanup } = makeHub({ webhookUrl: "http://127.0.0.1:1/nothing" });
  t.after(cleanup);
  const { id } = hub.create({ slug: "w2" });
  assert.equal(hub.close(id, "manual", "x"), true);
  await Promise.all(hub.pending);
  assert.ok(logs.some((l) => l.startsWith("webhook failed")));
  assert.equal(hub.close(id, "manual", "again"), false, "closing twice is a no-op");
});

test("opens a database written by the Python prototype (schema v1) and migrates it", (t) => {
  const { dir, cleanup } = makeHub();
  t.after(cleanup);
  const path = join(dir, "v1.db");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE dashboards(id TEXT PRIMARY KEY, slug TEXT, title TEXT, template TEXT, page_html TEXT, owner TEXT,
    host TEXT, status TEXT, outcome TEXT, close_reason TEXT, goals_json TEXT, fails_json TEXT, progress_expr TEXT,
    idle_s INTEGER, ttl_s INTEGER, max_s INTEGER, pinned INTEGER DEFAULT 0, token_hash TEXT, created_at INTEGER,
    last_push_at INTEGER, closed_at INTEGER, progress REAL, status_text TEXT, pushes INTEGER DEFAULT 0);
    CREATE TABLE states(dashboard_id TEXT, seq INTEGER, at INTEGER, hash TEXT, body BLOB, PRIMARY KEY(dashboard_id, seq));
    CREATE TABLE events(id INTEGER PRIMARY KEY AUTOINCREMENT, dashboard_id TEXT, at INTEGER, level TEXT, text TEXT, data_json TEXT);
    INSERT INTO dashboards(id, slug, title, template, status, goals_json, fails_json, token_hash, created_at, max_s)
      VALUES('old-0001', 'old', 'Old one', 'json', 'live', '[]', '[]', 'x', 1, 99999999999);
    PRAGMA user_version=1;`);
  db.close();
  const hub = new Hub(DatabaseSync, { db: path, assets: ASSETS, log: () => undefined });
  t.after(() => hub.store.close());
  assert.equal(hub.get("old-0001")!.title, "Old one");
  assert.equal(hub.get("old-0001")!.page_rev, 0);
  hub.push("old-0001", { migrated: true });
  assert.deepEqual(hub.state("old-0001")!.state, { migrated: true });
});

test("templates are listed with about text and a valid example", (t) => {
  const { hub, cleanup } = makeHub();
  t.after(cleanup);
  const list = hub.templates();
  assert.deepEqual(list.map((x) => x.name), ["jobs", "json", "metrics", "stages"]);
  for (const x of list) {
    assert.ok(x.about.length > 20, `${x.name} has a README`);
    assert.ok(x.example !== null, `${x.name} has example.json`);
    const { id } = hub.create({ slug: x.name, template: x.name });
    hub.push(id, x.example);
  }
});
