import { test } from "node:test";
import assert from "node:assert/strict";
import { startHub } from "./helpers.ts";

test("HTTP: listPath serves the list UI there and tells the page where the list lives", async (t) => {
  const def = await startHub();
  t.after(def.stop);
  const home = await def.req("GET", "/");
  assert.match(home.text, /<meta name="ephem-list" content="\/">/);
  assert.equal((await def.req("GET", "/dashboards")).status, 404, "no extra route by default");

  const h = await startHub({}, { listPath: "/dashboards/" });
  t.after(h.stop);
  for (const p of ["/dashboards", "/dashboards/", "/d/x-1234"]) {
    const r = await h.req("GET", p);
    assert.equal(r.status, 200, p);
    assert.match(r.text, /<meta name="ephem-list" content="\/dashboards">/, p);
  }
  const odd = await startHub({}, { listPath: "/x\"><script>" });
  t.after(odd.stop);
  assert.match((await odd.req("GET", "/")).text, /<meta name="ephem-list" content="\/xscript">/, "path is sanitised");
});

test("HTTP: create, push, read back, close, 410", async (t) => {
  const h = await startHub({ publicUrl: "https://dash.example" });
  t.after(h.stop);
  const c = await h.req("POST", "/api/dashboards", { slug: "j", template: "jobs", goals: ["n >= 2"] });
  assert.equal(c.status, 201);
  assert.equal(c.data.url, `https://dash.example/d/${c.data.id}`);
  const auth = { Authorization: `Bearer ${c.data.token}` };
  assert.equal((await h.req("PUT", `/api/d/${c.data.id}/state`, { n: 1 }, auth)).status, 200);
  const one = await h.req("GET", `/api/d/${c.data.id}`);
  assert.deepEqual(one.data.latest.state, { n: 1 });
  assert.equal(one.data.dash.status, "live");
  assert.equal(one.data.dash.token_hash, undefined);
  assert.equal(one.data.dash.page_html, undefined);
  assert.equal((await h.req("PUT", `/api/d/${c.data.id}/state`, { n: 2 }, auth)).status, 200);
  assert.equal((await h.req("GET", `/api/d/${c.data.id}`)).data.dash.outcome, "achieved");
  const late = await h.req("PUT", `/api/d/${c.data.id}/state`, { n: 3 }, auth);
  assert.equal(late.status, 410);
  assert.equal(late.data.outcome, "achieved");
  assert.equal((await h.req("GET", `/api/d/${c.data.id}/state?seq=1`)).data.state.n, 1);
  assert.deepEqual((await h.req("GET", `/api/d/${c.data.id}/states`)).data.map((x: number[]) => x[0]), [1, 2]);
  const list = await h.req("GET", "/api/dashboards?status=closed");
  assert.deepEqual(list.data.map((d: { id: string }) => d.id), [c.data.id]);
});

test("HTTP: writes need the token; bad input is 400; unknown is 404", async (t) => {
  const h = await startHub();
  t.after(h.stop);
  const c = (await h.req("POST", "/api/dashboards", { slug: "x" })).data;
  const other = (await h.req("POST", "/api/dashboards", { slug: "y" })).data;
  assert.equal((await h.req("PUT", `/api/d/${c.id}/state`, { a: 1 })).status, 401);
  assert.equal((await h.req("PUT", `/api/d/${c.id}/state`, { a: 1 }, { Authorization: `Bearer ${other.token}` })).status, 401);
  assert.equal((await h.req("POST", `/api/d/${c.id}/events`, { text: "x" })).status, 401);
  assert.equal((await h.req("PUT", `/api/d/${c.id}/page`, { html: "<p>" })).status, 401);
  assert.equal((await h.req("DELETE", `/api/d/${c.id}`)).status, 401);
  assert.equal((await h.req("POST", "/api/dashboards", { goals: ["import os"] })).status, 400);
  assert.equal((await h.req("POST", "/api/dashboards", "{not json")).status, 400);
  assert.equal((await h.req("GET", "/api/d/nope-0000")).status, 404);
  assert.equal((await h.req("PUT", "/api/d/nope-0000/state", {})).status, 404);
  assert.equal((await h.req("GET", "/api/d/BAD_ID")).status, 404);
  assert.equal((await h.req("GET", `/api/d/${c.id}/state?seq=abc`)).status, 400);
  assert.equal((await h.req("GET", `/api/d/${c.id}/state`)).status, 404, "no state yet");
  assert.equal((await h.req("PATCH", "/api/dashboards", {})).status, 405);
});

test("HTTP: browser CSRF is refused (wrong Content-Type or foreign Origin)", async (t) => {
  const h = await startHub();
  t.after(h.stop);
  assert.equal((await h.req("POST", "/api/dashboards", "{}", { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await h.req("POST", "/api/dashboards", {}, { Origin: "http://evil.example" })).status, 403);
  const c = (await h.req("POST", "/api/dashboards", { slug: "c" })).data;
  assert.equal((await h.req("POST", `/api/d/${c.id}/close`, {}, { Origin: "http://evil.example" })).status, 403);
  const host = new URL(h.url).host;
  assert.equal((await h.req("POST", `/api/d/${c.id}/pin`, {}, { Origin: `http://${host}` })).status, 200, "same origin is fine");
  assert.equal((await h.req("POST", `/api/d/${c.id}/close`, {}, { Origin: "null" })).status, 403, "sandboxed page origin");
});

test("HTTP: events (single and batch), levels, close outcome, pin", async (t) => {
  const h = await startHub();
  t.after(h.stop);
  const c = (await h.req("POST", "/api/dashboards", { slug: "e" })).data;
  const auth = { Authorization: `Bearer ${c.token}` };
  assert.equal((await h.req("POST", `/api/d/${c.id}/events`, { level: "warn", text: "hot" }, auth)).data.n, 1);
  assert.equal((await h.req("POST", `/api/d/${c.id}/events`, [{ text: "a" }, "b", { level: "bogus", text: "c" }], auth)).data.n, 3);
  const evs = (await h.req("GET", `/api/d/${c.id}/events`)).data as { level: string; text: string }[];
  assert.deepEqual(evs.map((e) => `${e.level}:${e.text}`), ["info:created", "warn:hot", "info:a", "info:b", "info:c"]);
  assert.equal((await h.req("POST", `/api/d/${c.id}/pin`, { pinned: true })).status, 200);
  assert.equal((await h.req("GET", `/api/d/${c.id}`)).data.dash.pinned, 1);
  const cl = await h.req("POST", `/api/d/${c.id}/close`, { outcome: "failed", reason: "broke" });
  assert.equal(cl.data.closed, true);
  assert.equal((await h.req("GET", `/api/d/${c.id}`)).data.dash.outcome, "failed");
  assert.equal((await h.req("POST", `/api/d/${c.id}/close`, {})).status, 409);
});

test("HTTP: create key gates creation and deletion when set", async (t) => {
  const h = await startHub({ createKey: "s3cret" });
  t.after(h.stop);
  assert.equal((await h.req("POST", "/api/dashboards", { slug: "k" })).status, 401);
  assert.equal((await h.req("POST", "/api/dashboards", { slug: "k" }, { "X-Ephem-Key": "wrong" })).status, 401);
  const c = await h.req("POST", "/api/dashboards", { slug: "k" }, { "X-Ephem-Key": "s3cret" });
  assert.equal(c.status, 201);
  const d = (await h.req("POST", "/api/dashboards", { slug: "k2" }, { "X-Ephem-Key": "s3cret" })).data;
  assert.equal((await h.req("DELETE", `/api/d/${c.data.id}`, undefined, { "X-Ephem-Key": "s3cret" })).status, 200, "admin delete");
  assert.equal((await h.req("DELETE", `/api/d/${d.id}`, undefined, { Authorization: `Bearer ${d.token}` })).status, 200, "owner delete");
  assert.equal((await h.req("GET", `/api/d/${d.id}`)).status, 404);
});

test("HTTP: size limits", async (t) => {
  const h = await startHub();
  t.after(h.stop);
  const c = (await h.req("POST", "/api/dashboards", { slug: "big" })).data;
  const r = await h.req("PUT", `/api/d/${c.id}/state`, { s: "x".repeat(1_100_000) }, { Authorization: `Bearer ${c.token}` });
  assert.equal(r.status, 413);
});

test("pages: sandbox CSP, bridge injected, templates and custom html", async (t) => {
  const h = await startHub();
  t.after(h.stop);
  const tpl = (await h.req("POST", "/api/dashboards", { slug: "t", template: "metrics" })).data;
  const p = await h.req("GET", `/p/${tpl.id}`);
  assert.equal(p.status, 200);
  assert.match(p.headers.get("content-security-policy")!, /^sandbox allow-scripts; default-src 'none'/);
  assert.ok(p.text.includes("window.eph"), "eph.js injected");
  assert.ok(p.text.indexOf("window.eph") < p.text.lastIndexOf("eph.onState(render)"), "bridge loads before the page script");
  const custom = (await h.req("POST", "/api/dashboards", { slug: "c", html: "<h1>no head</h1><script>eph.onState(()=>1)</script>" })).data;
  const cp = await h.req("GET", `/p/${custom.id}`);
  assert.ok(cp.text.startsWith("<script>"), "bridge prepended when there is no <head>");
  const up = await h.req("PUT", `/api/d/${custom.id}/page`, { html: "<html><head></head><body>v2</body></html>" }, { Authorization: `Bearer ${custom.token}` });
  assert.equal(up.data.page_rev, 1);
  assert.match((await h.req("GET", `/p/${custom.id}`)).text, /<head><script>[\s\S]*<\/script><\/head><body>v2/);
  assert.equal((await h.req("GET", "/p/nope-1234")).status, 404);
});

test("UI, PWA assets, skill and health are served", async (t) => {
  const h = await startHub({ publicUrl: "https://dash.example" });
  t.after(h.stop);
  const ui = await h.req("GET", "/d/anything-1234");
  assert.equal(ui.status, 200);
  assert.match(ui.headers.get("content-type")!, /text\/html/);
  assert.match(ui.headers.get("content-security-policy")!, /frame-src 'self'/);
  assert.equal(ui.headers.get("x-frame-options"), "DENY");
  assert.match((await h.req("GET", "/manifest.webmanifest")).text, /"display"/);
  assert.equal((await h.req("GET", "/icon.svg")).headers.get("content-type"), "image/svg+xml");
  const skill = await h.req("GET", "/SKILL.md");
  assert.ok(skill.text.startsWith("---\nname: ephemeral-dashboards\n"));
  assert.ok(skill.text.includes("export EPHEM_URL=https://dash.example"), "hub URL filled in");
  assert.ok(!skill.text.includes("<your hub>"));
  assert.equal((await h.req("GET", "/healthz")).data.ok, true);
  assert.equal((await h.req("GET", "/api/templates")).data.length, 4);
  assert.equal((await h.req("HEAD", "/healthz")).text, "");
});

test("SSE stream delivers dash, state, event and deleted messages", async (t) => {
  const h = await startHub();
  t.after(h.stop);
  const ac = new AbortController();
  t.after(() => ac.abort());
  const res = await fetch(h.url + "/api/stream", { signal: ac.signal });
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  const reader = res.body!.getReader();
  const seen: { type: string }[] = [];
  let buf = "";
  const pump = (async () => {
    const dec = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
      if (done) return;
      buf += dec.decode(value);
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = chunk.split("\n").find((l) => l.startsWith("data: "));
        if (line) seen.push(JSON.parse(line.slice(6)));
      }
    }
  })();
  const c = (await h.req("POST", "/api/dashboards", { slug: "s" })).data;
  const auth = { Authorization: `Bearer ${c.token}` };
  await h.req("PUT", `/api/d/${c.id}/state`, { a: 1 }, auth);
  await h.req("DELETE", `/api/d/${c.id}`, undefined, auth);
  for (let i = 0; i < 50 && !seen.some((m) => m.type === "deleted"); i++) await new Promise((r) => setTimeout(r, 20));
  ac.abort();
  await pump;
  const types = new Set(seen.map((m) => m.type));
  for (const want of ["dash", "event", "state", "deleted"]) assert.ok(types.has(want), `got ${want}`);
});
