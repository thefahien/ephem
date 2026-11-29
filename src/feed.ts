import { spawn } from "node:child_process";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { call, ClientError } from "./client.ts";
import { isObj, type Obj } from "./util.ts";

/* Feeders turn something you already have into pushes, and exit when the hub says the dashboard closed.
     poll: GET a URL that returns JSON; the body is the state.
     cmd:  run a shell command each tick; its stdout (JSON) is the state.
     tail: follow a file. JSON-object lines are merged into the state (a training log printing
           {"step":10,"loss":0.9} works as is); other lines become events with --events.            */

export type Source = { kind: "poll"; url: string } | { kind: "cmd"; cmd: string } | { kind: "tail"; file: string; events: boolean };

export interface FeedOptions {
  id: string;
  token: string | undefined;
  source: Source;
  everyMs: number;
  once?: boolean;
  log?: (s: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function runFeed(o: FeedOptions): Promise<"closed" | "once"> {
  const log = o.log ?? ((s) => console.error(s));
  const sleep = o.sleep ?? wait;
  const tail = o.source.kind === "tail" ? new Tail(o.source.file) : null;
  let fails = 0, lastErr = "", lastPushed = "";
  for (;;) {
    try {
      let state: unknown, events: string[] = [];
      if (o.source.kind === "poll") state = await poll(o.source.url);
      else if (o.source.kind === "cmd") state = await runCmd(o.source.cmd);
      else {
        const r = (tail as Tail).read();
        state = r.state;
        events = o.source.events ? r.other.slice(-20) : [];
      }
      if (events.length) {
        await post(o, events.map((text) => ({ level: /error|fail|traceback/i.test(text) ? "error" : "info", text })));
      }
      const s = JSON.stringify(state);
      if (state !== undefined && s !== lastPushed) {
        const r = await call("PUT", `/api/d/${o.id}/state`, state, o.token);
        if (r.status === 410) { log(`dashboard closed; feeder exiting`); return "closed"; }
        if (r.status === 401 || r.status === 404) throw new ClientError(r.status, r.data);   // fatal
        if (r.status >= 400) throw new Error(`push: HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
        lastPushed = s;
      }
      fails = 0;
    } catch (e) {
      if (e instanceof ClientError) throw e;
      fails++;
      const msg = e instanceof Error ? e.message : String(e);
      if (msg !== lastErr) { log(`feed error: ${msg}`); lastErr = msg; }
      if (fails === 3) await post(o, [{ level: "warn", text: `feeder: ${msg}`.slice(0, 300) }]).catch(() => undefined);
    }
    if (o.once) return "once";
    await sleep(o.everyMs);
  }
}

async function post(o: FeedOptions, evs: Obj[]): Promise<void> {
  const r = await call("POST", `/api/d/${o.id}/events`, evs, o.token);
  if (r.status === 410) return;
}

async function poll(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000), headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`poll ${url}: HTTP ${res.status}`);
  return JSON.parse(await res.text()) as unknown;
}

export function runCmd(cmd: string, timeoutMs = 60_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const sh = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
    const args = process.platform === "win32" ? ["/d", "/s", "/c", cmd] : ["-c", cmd];
    const ch = spawn(sh, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const t = setTimeout(() => { ch.kill("SIGKILL"); reject(new Error(`cmd timed out after ${timeoutMs / 1000}s`)); }, timeoutMs);
    ch.stdout.on("data", (c: Buffer) => { out += c.toString(); if (out.length > 2_000_000) ch.kill("SIGKILL"); });
    ch.stderr.on("data", (c: Buffer) => { err += c.toString(); });
    ch.on("error", (e) => { clearTimeout(t); reject(e); });
    ch.on("close", (code) => {
      clearTimeout(t);
      if (code !== 0) return reject(new Error(`cmd exited ${code}: ${err.trim().slice(-200)}`));
      try { resolve(JSON.parse(out) as unknown); } catch { reject(new Error(`cmd output is not JSON: ${out.trim().slice(0, 120)}`)); }
    });
  });
}

/** Follows a file across appends, truncation and rotation (re-read from the start when it shrinks). */
export class Tail {
  file: string;
  pos = 0;
  partial = "";
  state: Obj | undefined;
  constructor(file: string) { this.file = file; }

  read(): { state: Obj | undefined; other: string[] } {
    const other: string[] = [];
    let size: number;
    try { size = statSync(this.file).size; } catch { return { state: this.state, other }; }
    if (size < this.pos) { this.pos = 0; this.partial = ""; }
    if (size > this.pos) {
      const fd = openSync(this.file, "r");
      try {
        const len = Math.min(size - this.pos, 8_000_000);
        const buf = Buffer.alloc(len);
        const n = readSync(fd, buf, 0, len, this.pos);
        this.pos += n;
        const lines = (this.partial + buf.subarray(0, n).toString("utf8")).split("\n");
        this.partial = lines.pop() ?? "";
        for (const raw of lines) {
          const line = raw.trim();
          if (!line) continue;
          let v: unknown;
          if (line.startsWith("{")) { try { v = JSON.parse(line); } catch { v = undefined; } }
          if (isObj(v)) this.state = { ...(this.state ?? {}), ...v };
          else other.push(line.slice(0, 500));
        }
      } finally { closeSync(fd); }
    }
    return { state: this.state, other };
  }
}
