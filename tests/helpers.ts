import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { Hub, type HubOptions } from "../src/hub.ts";
import { makeServer, type ServerOptions } from "../src/server.ts";

export const ASSETS = resolve(import.meta.dirname, "..");

export class Clock {
  t = 1_800_000_000_000;
  now = () => this.t;
  add(ms: number) { this.t += ms; }
}

export function tmp(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "ephem-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function makeHub(o: Partial<HubOptions> = {}) {
  const t = tmp();
  const clock = new Clock();
  const logs: string[] = [];
  const hub = new Hub(DatabaseSync, { db: join(t.dir, "t.db"), assets: ASSETS, now: clock.now, log: (m) => logs.push(m), ...o });
  return { hub, clock, logs, dir: t.dir, cleanup: () => { hub.store.close(); t.cleanup(); } };
}

export async function startHub(o: Partial<HubOptions> = {}, so: ServerOptions = {}) {
  const h = makeHub(o);
  const srv = makeServer(h.hub, so);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return {
    ...h, url, srv,
    stop: async () => { srv.closeAllConnections(); await new Promise((r) => srv.close(r)); h.cleanup(); },
    req: async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await fetch(url + path, {
        method, headers: { "Content-Type": "application/json", ...headers },
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      });
      const text = await res.text();
      let data: unknown = text;
      try { data = JSON.parse(text); } catch { /* not json */ }
      return { status: res.status, data: data as any, headers: res.headers, text };
    },
  };
}
