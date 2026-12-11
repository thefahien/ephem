#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { call, ClientError, forgetToken, hubUrl, ok, saveToken, tokenFor, tokensFile } from "./client.ts";
import { runFeed, type Source } from "./feed.ts";
import { parseDur } from "./util.ts";
import { VERSION } from "./version.ts";

const HELP = `ephem ${VERSION}: ephemeral dashboards for agents

Hub:
  ephem serve [--port 8518] [--bind 0.0.0.0] [--db ephem.db]

Agents (env EPHEM_URL, optional EPHEM_CREATE_KEY, EPHEM_HEADERS):
  ephem new SLUG [--title T] [--template jobs|metrics|stages|json | --html page.html]
            [--goal EXPR]... [--fail EXPR]... [--progress EXPR]
            [--idle 2h] [--ttl 1d] [--max 30d] [--pin] [--owner URL] [--host NAME] [--example] [--json]
  ephem push ID [FILE|-]                     full JSON state (stdin by default)
  ephem event ID [--level info|warn|error] TEXT...
  ephem feed ID --poll URL | --cmd 'SHELL' | --tail FILE [--events] [--every 10s] [--once]
  ephem page ID (--template NAME | --html FILE)   replace the page
  ephem close ID [--outcome manual|achieved|failed] [--reason TEXT]
  ephem rm ID                                 delete a dashboard and its history
  ephem ls [--all] [--json]
  ephem show ID [--json]
  ephem templates

Tokens from "new" are saved in ${tokensFile()} (or pass --token / EPHEM_TOKEN).
Docs: SKILL.md on the hub (GET /SKILL.md).`;

const here = dirname(fileURLToPath(import.meta.url));
const ASSETS = resolve(process.env.EPHEM_ASSETS ?? join(here, ".."));

type Spec = NonNullable<ParseArgsConfig["options"]>;
const str = { type: "string" } as const;
const flag = { type: "boolean" } as const;
const many = { type: "string", multiple: true } as const;

function args(argv: string[], options: Spec, min = 0) {
  const r = parseArgs({ args: argv, options: { ...options, help: { type: "boolean", short: "h" } }, allowPositionals: true, strict: true });
  if (r.values.help) { console.log(HELP); process.exit(0); }
  if (r.positionals.length < min) die(`missing argument\n\n${HELP}`);
  return { v: r.values as Record<string, string | boolean | string[] | undefined>, pos: r.positionals };
}

function die(msg: string, code = 1): never {
  console.error(msg);
  process.exit(code);
}

const s = (x: unknown) => (typeof x === "string" ? x : undefined);

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

interface Dash {
  id: string; title: string; status: string; outcome: string | null; progress: number | null; host: string | null;
  created_at: number; closed_at: number | null; last_push_at: number | null; status_text: string | null;
  close_reason: string | null; template: string; url: string | null;
  goals: { expr: string; met: boolean }[]; fails: { expr: string; met: boolean }[];
}

const commands: Record<string, (argv: string[]) => Promise<void>> = {
  async serve(argv) {
    const { v } = args(argv, { port: str, bind: str, db: str });
    const { startServer } = await import("./serve.ts");
    await startServer({
      port: Number(s(v.port) ?? process.env.EPHEM_PORT ?? 8518),
      bind: s(v.bind) ?? process.env.EPHEM_BIND ?? "0.0.0.0",
      db: s(v.db) ?? process.env.EPHEM_DB ?? "ephem.db",
      assets: ASSETS,
    });
  },

  async new(argv) {
    const { v, pos } = args(argv, {
      title: str, template: str, html: str, goal: many, fail: many, progress: str, idle: str, ttl: str, max: str,
      owner: str, host: str, pin: flag, example: flag, json: flag,
    }, 1);
    for (const d of [v.idle, v.ttl, v.max]) parseDur(d);
    const body: Record<string, unknown> = {
      slug: pos[0], title: s(v.title) ?? pos[0], template: s(v.template), goals: v.goal ?? [], fails: v.fail ?? [],
      progress: s(v.progress), idle: s(v.idle), ttl: s(v.ttl), max: s(v.max), owner: s(v.owner), host: s(v.host),
      pinned: Boolean(v.pin),
    };
    if (v.html) body.html = readFileSync(s(v.html) as string, "utf8");
    const out = await ok<{ id: string; token: string; url: string | null }>("POST", "/api/dashboards", body);
    saveToken(out.id, out.token);
    if (v.example) {
      const tpls = await ok<{ name: string; example: unknown }[]>("GET", "/api/templates");
      const ex = tpls.find((t) => t.name === (s(v.template) ?? "json"))?.example;
      if (ex !== undefined && ex !== null) await ok("PUT", `/api/d/${out.id}/state`, ex, out.token);
    }
    const url = out.url ?? `${hubUrl()}/d/${out.id}`;
    if (v.json) console.log(JSON.stringify({ ...out, url }));
    else console.log(`id:    ${out.id}\nurl:   ${url}\ntoken: saved to ${tokensFile()}`);
  },

  async push(argv) {
    const { v, pos } = args(argv, { token: str }, 1);
    const id = pos[0] as string;
    const file = pos[1];
    const raw = !file || file === "-" ? await readStdin() : readFileSync(file, "utf8");
    let state: unknown;
    try { state = JSON.parse(raw); } catch { die("state is not valid JSON"); }
    const r = await call("PUT", `/api/d/${id}/state`, state, tokenFor(id, s(v.token)));
    if (r.status === 410) die(`dashboard is closed (${JSON.stringify(r.data)})`, 3);
    if (r.status !== 200) throw new ClientError(r.status, r.data);
    console.log(JSON.stringify(r.data));
  },

  async event(argv) {
    const { v, pos } = args(argv, { level: str, token: str }, 2);
    const id = pos[0] as string;
    const level = s(v.level) ?? "info";
    if (!["info", "warn", "error"].includes(level)) die("--level is info, warn or error");
    await ok("POST", `/api/d/${id}/events`, { level, text: pos.slice(1).join(" ") }, tokenFor(id, s(v.token)));
  },

  async feed(argv) {
    const { v, pos } = args(argv, { poll: str, cmd: str, tail: str, events: flag, every: str, token: str, once: flag }, 1);
    const id = pos[0] as string;
    const n = [v.poll, v.cmd, v.tail].filter(Boolean).length;
    if (n !== 1) die("give exactly one of --poll URL, --cmd 'SHELL', --tail FILE");
    const source: Source = v.poll ? { kind: "poll", url: s(v.poll) as string }
      : v.cmd ? { kind: "cmd", cmd: s(v.cmd) as string }
      : { kind: "tail", file: s(v.tail) as string, events: Boolean(v.events) };
    const every = parseDur(s(v.every) ?? "10s") ?? 10;
    const r = await runFeed({ id, token: tokenFor(id, s(v.token)), source, everyMs: Math.max(1, every) * 1000, once: Boolean(v.once) });
    if (r === "closed") process.exitCode = 0;
  },

  async page(argv) {
    const { v, pos } = args(argv, { template: str, html: str, token: str }, 1);
    const id = pos[0] as string;
    if (!v.template === !v.html) die("give --template NAME or --html FILE");
    const body = v.html ? { html: readFileSync(s(v.html) as string, "utf8") } : { template: s(v.template) };
    const out = await ok<{ page_rev: number }>("PUT", `/api/d/${id}/page`, body, tokenFor(id, s(v.token)));
    console.log(`page updated (rev ${out.page_rev})`);
  },

  async close(argv) {
    const { v, pos } = args(argv, { reason: str, outcome: str }, 1);
    const outcome = s(v.outcome) ?? "manual";
    if (!["manual", "achieved", "failed"].includes(outcome)) die("--outcome is manual, achieved or failed");
    const out = await ok<{ closed: boolean }>("POST", `/api/d/${pos[0]}/close`, { reason: s(v.reason) ?? "closed by agent", outcome }, undefined, [409]);
    console.log(out.closed ? "closed" : "already closed");
  },

  async rm(argv) {
    const { v, pos } = args(argv, { token: str }, 1);
    const id = pos[0] as string;
    await ok("DELETE", `/api/d/${id}`, undefined, tokenFor(id, s(v.token)));
    forgetToken(id);
    console.log(`deleted ${id}`);
  },

  async ls(argv) {
    const { v } = args(argv, { all: flag, json: flag });
    const list = (await ok<Dash[]>("GET", "/api/dashboards")).filter((d) => v.all || d.status !== "closed");
    if (v.json) { console.log(JSON.stringify(list)); return; }
    if (!list.length) { console.log(v.all ? "no dashboards" : "no live dashboards (ls --all shows closed ones)"); return; }
    for (const d of list) {
      const prog = d.progress === null ? "     -" : `${(d.progress * 100).toFixed(1).padStart(5)}%`;
      const st = d.status === "closed" ? `closed:${d.outcome ?? ""}` : d.status;
      console.log(`${d.id.padEnd(30)} ${st.padEnd(18)} ${prog}  ${d.title}`);
    }
  },

  async show(argv) {
    const { v, pos } = args(argv, { json: flag }, 1);
    const x = await ok<{ dash: Dash; latest: { state: unknown } | null; events: { at: number; level: string; text: string }[] }>("GET", `/api/d/${pos[0]}`);
    if (v.json) { console.log(JSON.stringify(x)); return; }
    const d = x.dash;
    console.log(`${d.title}  [${d.status === "closed" ? `closed: ${d.outcome}` : d.status}]  ${d.url ?? `${hubUrl()}/d/${d.id}`}`);
    for (const g of d.goals) console.log(`  goal ${g.met ? "✓" : "○"} ${g.expr}`);
    for (const f of d.fails) console.log(`  fail ${f.met ? "✗" : "·"} ${f.expr}`);
    if (d.progress !== null) console.log(`  progress ${(d.progress * 100).toFixed(1)}%`);
    if (d.close_reason) console.log(`  ${d.close_reason}`);
    for (const e of x.events.slice(-5)) console.log(`  ${new Date(e.at).toISOString().slice(11, 19)} ${e.level.padEnd(5)} ${e.text}`);
  },

  async templates(argv) {
    args(argv, {});
    const list = await ok<{ name: string; about: string }[]>("GET", "/api/templates");
    for (const t of list) console.log(`${t.name.padEnd(10)} ${t.about.split("\n")[0] ?? ""}`);
  },
};

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") { console.log(HELP); return; }
  if (cmd === "--version" || cmd === "-v") { console.log(VERSION); return; }
  const f = commands[cmd];
  if (!f) die(`unknown command: ${cmd}\n\n${HELP}`);
  await f(rest);
}

main().catch((e: unknown) => {
  if (e instanceof ClientError) die(`error: ${e.message}`, e.status === 410 ? 3 : 1);
  if (e instanceof Error && "code" in e && String((e as { code: unknown }).code).startsWith("ERR_PARSE_ARGS")) die(`${e.message}\n\n${HELP}`, 2);
  die(`error: ${e instanceof Error ? e.message : String(e)}`);
});
