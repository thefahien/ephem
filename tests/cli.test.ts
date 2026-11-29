import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { ASSETS, tmp } from "./helpers.ts";

/* Black-box: build once, start `ephem serve` as a real process, drive it with the bundled CLI. */
const run = promisify(execFile);
const CLI = join(ASSETS, "dist", "ephem.mjs");

async function waitUp(url: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(url + "/healthz")).ok) return; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("hub did not start");
}

test("CLI end to end against a real hub process", async (t) => {
  if (!existsSync(CLI)) await run("npm", ["run", "build"], { cwd: ASSETS });
  const { dir, cleanup } = tmp();
  const port = 20000 + Math.floor(Math.random() * 20000);
  const url = `http://127.0.0.1:${port}`;
  const hubEnv = { ...process.env, EPHEM_PUBLIC_URL: "https://dash.example", EPHEM_CREATE_KEY: "k" };
  const hub: ChildProcess = spawn(process.execPath, [CLI, "serve", "--port", String(port), "--bind", "127.0.0.1", "--db", join(dir, "e.db")],
    { env: hubEnv, stdio: ["ignore", "pipe", "pipe"] });
  let hubErr = "";
  hub.stderr!.on("data", (c) => (hubErr += c));
  t.after(() => { hub.kill("SIGTERM"); cleanup(); });
  await waitUp(url);

  const env = { ...process.env, EPHEM_URL: url, EPHEM_CREATE_KEY: "k", EPHEM_TOKENS: join(dir, "tokens.json") };
  const ephem = async (...args: string[]) => (await run(process.execPath, [CLI, ...args], { env })).stdout.trim();
  const fails = async (...args: string[]) => {
    try { await run(process.execPath, [CLI, ...args], { env }); } catch (e) { return e as { code: number; stderr: string }; }
    throw new Error(`expected failure: ${args.join(" ")}`);
  };

  assert.match(await ephem("--version"), /^\d+\.\d+\.\d+$/);
  assert.match(await ephem("templates"), /^jobs\s+Queues/m);

  const out = JSON.parse(await ephem("new", "build", "--title", "Build", "--template", "stages",
    "--goal", "count(stages, 'status', 'done') == len(stages)", "--fail", "count(stages, 'status', 'failed') > 0",
    "--idle", "1h", "--host", "ci", "--json"));
  assert.equal(out.url, `https://dash.example/d/${out.id}`);
  assert.ok(JSON.parse(readFileSync(join(dir, "tokens.json"), "utf8"))[out.id], "token saved");

  const state = join(dir, "s.json");
  writeFileSync(state, JSON.stringify({ stages: [{ name: "a", status: "done" }, { name: "b", status: "running" }] }));
  assert.match(await ephem("push", out.id, state), /"stored":true/);
  await ephem("event", out.id, "--level", "warn", "slow", "step");
  assert.match(await ephem("ls"), new RegExp(`^${out.id}\\s+live`, "m"));
  const shown = await ephem("show", out.id);
  assert.match(shown, /goal ○ count\(stages/);
  assert.match(shown, /warn\s+slow step/);

  await ephem("page", out.id, "--template", "json");
  assert.equal(JSON.parse(await ephem("show", out.id, "--json")).dash.template, "json");

  writeFileSync(state, JSON.stringify({ stages: [{ name: "a", status: "done" }, { name: "b", status: "done" }] }));
  await ephem("push", out.id, state);
  assert.match(await ephem("ls", "--all"), new RegExp(`^${out.id}\\s+closed:achieved`, "m"));
  const late = await fails("push", out.id, state);
  assert.equal(late.code, 3, "pushing to a closed dashboard exits 3");

  // feed --cmd until the goal is met
  const f = JSON.parse(await ephem("new", "disk", "--goal", "free > 100", "--json"));
  const counter = join(dir, "n");
  writeFileSync(counter, "0");
  const cmd = `n=$(cat '${counter}'); n=$((n+60)); echo $n > '${counter}'; echo "{\\"free\\": $n}"`;
  await ephem("feed", f.id, "--cmd", cmd, "--every", "1s");
  assert.match(await ephem("show", f.id), /closed: achieved/);

  // close + rm
  const g = JSON.parse(await ephem("new", "tmp", "--json"));
  assert.equal(await ephem("close", g.id, "--reason", "not needed"), "closed");
  assert.equal(await ephem("close", g.id), "already closed");
  assert.equal(await ephem("rm", g.id), `deleted ${g.id}`);
  assert.ok(!(g.id in JSON.parse(readFileSync(join(dir, "tokens.json"), "utf8"))), "token forgotten");

  // errors are readable
  assert.match((await fails("new", "x", "--goal", "a = 1")).stderr, /use == to compare/);
  assert.match((await fails("new", "x", "--template", "nope")).stderr, /unknown template "nope"/);
  assert.match((await fails("bogus")).stderr, /unknown command: bogus/);
  assert.equal((await fails("push")).code, 1);
  const noKey = await run(process.execPath, [CLI, "new", "x"], { env: { ...env, EPHEM_CREATE_KEY: "" } }).catch((e: { stderr: string }) => e);
  assert.match((noKey as { stderr: string }).stderr, /create key required/);

  // the hub hands out its CLI and skill
  const served = await (await fetch(url + "/ephem.mjs")).text();
  assert.equal(served, readFileSync(CLI, "utf8"));
  assert.match(await (await fetch(url + "/SKILL.md")).text(), /export EPHEM_URL=https:\/\/dash\.example/);
  assert.equal(hubErr.replace(/.*ExperimentalWarning.*\n?/g, "").trim(), "", "hub logged no errors");
});
