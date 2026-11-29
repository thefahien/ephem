import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { runCmd, runFeed, Tail } from "../src/feed.ts";
import { startHub, tmp } from "./helpers.ts";

test("Tail merges JSON lines, collects other lines, survives truncation", (t) => {
  const { dir, cleanup } = tmp();
  t.after(cleanup);
  const f = join(dir, "train.log");
  const tail = new Tail(f);
  assert.deepEqual(tail.read(), { state: undefined, other: [] }, "missing file is fine");
  writeFileSync(f, '{"step":1,"loss":2.0}\nstarting epoch 1\n{"step":2');
  assert.deepEqual(tail.read(), { state: { step: 1, loss: 2 }, other: ["starting epoch 1"] });
  appendFileSync(f, ',"loss":1.5}\n{"lr":0.001}\nnot {json\n');
  assert.deepEqual(tail.read(), { state: { step: 2, loss: 1.5, lr: 0.001 }, other: ["not {json"] });
  writeFileSync(f, '{"step":1}\n');   // rotated: shorter than before
  assert.deepEqual(tail.read().state, { step: 1, loss: 1.5, lr: 0.001 });
});

test("runCmd parses JSON stdout and reports failures", async () => {
  assert.deepEqual(await runCmd(`echo '{"free": 42}'`), { free: 42 });
  await assert.rejects(runCmd("echo nope"), /not JSON/);
  await assert.rejects(runCmd("echo oops >&2; exit 3"), /exited 3: oops/);
  await assert.rejects(runCmd("sleep 5", 200), /timed out/);
});

test("feed --poll pushes until the goal closes the dashboard, then exits", async (t) => {
  const h = await startHub();
  let n = 0;
  const src = createServer((_req, res) => { n++; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ done: n >= 3, n })); });
  await new Promise<void>((r) => src.listen(0, "127.0.0.1", r));
  t.after(async () => { src.close(); await h.stop(); });
  process.env.EPHEM_URL = h.url;
  const c = (await h.req("POST", "/api/dashboards", { slug: "poll", goals: ["done == true"] })).data;
  const r = await runFeed({ id: c.id, token: c.token, everyMs: 1, sleep: async () => undefined,
    source: { kind: "poll", url: `http://127.0.0.1:${(src.address() as AddressInfo).port}/s` }, log: () => undefined });
  assert.equal(r, "closed");
  const d = (await h.req("GET", `/api/d/${c.id}`)).data;
  assert.equal(d.dash.outcome, "achieved");
  assert.equal(d.latest.state.n, 3);
  assert.equal(n, 4, "one more poll, whose push got 410");
});

test("feed --cmd and --tail with events; source errors become one warn event", async (t) => {
  const h = await startHub();
  t.after(h.stop);
  const { dir, cleanup } = tmp();
  t.after(cleanup);
  process.env.EPHEM_URL = h.url;
  const c = (await h.req("POST", "/api/dashboards", { slug: "cmd" })).data;
  assert.equal(await runFeed({ id: c.id, token: c.token, everyMs: 1, once: true, source: { kind: "cmd", cmd: `echo '{"v":7}'` } }), "once");
  assert.deepEqual((await h.req("GET", `/api/d/${c.id}`)).data.latest.state, { v: 7 });

  const log = join(dir, "x.log");
  writeFileSync(log, '{"loss":0.9}\nTraceback: boom\nplain line\n');
  const tl = (await h.req("POST", "/api/dashboards", { slug: "tail", fails: ["loss > 5"] })).data;
  await runFeed({ id: tl.id, token: tl.token, everyMs: 1, once: true, source: { kind: "tail", file: log, events: true } });
  const d = (await h.req("GET", `/api/d/${tl.id}`)).data;
  assert.deepEqual(d.latest.state, { loss: 0.9 });
  assert.deepEqual(d.events.slice(1).map((e: { level: string; text: string }) => `${e.level}:${e.text}`), ["error:Traceback: boom", "info:plain line"]);

  let ticks = 0;
  const flag = join(dir, "ok");
  const bad = (await h.req("POST", "/api/dashboards", { slug: "bad" })).data;
  const r = await runFeed({ id: bad.id, token: bad.token, everyMs: 1, log: () => undefined,
    source: { kind: "cmd", cmd: `test -f '${flag}' && echo '{"a":1}' || exit 1` },
    sleep: async () => {
      if (++ticks === 6) { await h.req("POST", `/api/d/${bad.id}/close`, {}); writeFileSync(flag, ""); }
    } });
  assert.equal(r, "closed", "a failing source keeps retrying; the feeder exits once the hub says closed");
  const evs = (await h.req("GET", `/api/d/${bad.id}/events`)).data as { level: string; text: string }[];
  assert.equal(evs.filter((e) => e.text.startsWith("feeder:")).length, 1, "warns once, not every tick");
});

test("feed stops with an error on a bad token", async (t) => {
  const h = await startHub();
  t.after(h.stop);
  process.env.EPHEM_URL = h.url;
  const c = (await h.req("POST", "/api/dashboards", { slug: "tok" })).data;
  await assert.rejects(runFeed({ id: c.id, token: "wrong", everyMs: 1, once: true, source: { kind: "cmd", cmd: "echo 1" } }), /hub said 401/);
});
