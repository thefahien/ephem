import { existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "./hub.ts";
import { makeServer } from "./server.ts";
import { parseDur } from "./util.ts";

export interface ServeOptions { port: number; bind: string; db: string; assets: string }

/* Loaded only by `ephem serve`, so the client commands run on any Node with fetch (18+), while the hub
   needs node:sqlite (Node 22.13+; built in, no native modules to compile). */
export async function startServer(o: ServeOptions): Promise<void> {
  process.removeAllListeners("warning");
  process.on("warning", (w) => { if (w.name !== "ExperimentalWarning") console.error(w); });
  const { DatabaseSync } = await import("node:sqlite");
  if (!existsSync(join(o.assets, "ui", "index.html"))) {
    throw new Error(`UI assets not found in ${o.assets} (set EPHEM_ASSETS to the folder holding ui/ and templates/)`);
  }
  const env = process.env;
  const hub = new Hub(DatabaseSync, {
    db: o.db, assets: o.assets, publicUrl: env.EPHEM_PUBLIC_URL, webhookUrl: env.EPHEM_WEBHOOK_URL,
    createKey: env.EPHEM_CREATE_KEY || undefined,
    thinAfterS: env.EPHEM_THIN_AFTER !== undefined ? durS(env.EPHEM_THIN_AFTER) : undefined,
    thinKeep: env.EPHEM_THIN_KEEP ? Number(env.EPHEM_THIN_KEEP) : undefined,
    retainS: env.EPHEM_RETAIN ? durS(env.EPHEM_RETAIN) : undefined,
  });
  const cli = join(o.assets, "dist", "ephem.mjs");
  const srv = makeServer(hub, { cliPath: existsSync(cli) ? cli : undefined, listPath: env.EPHEM_LIST_PATH || undefined });
  const reaper = setInterval(() => { try { hub.reap(); } catch (e) { console.error("reaper:", e); } }, 15_000);
  const keeper = setInterval(() => { try { hub.housekeep(); } catch (e) { console.error("housekeeping:", e); } }, 3_600_000);
  hub.reap();
  hub.housekeep();
  await new Promise<void>((res) => srv.listen(o.port, o.bind, res));
  console.log(`ephem hub on http://${o.bind}:${o.port} db=${o.db}`);
  const stop = () => {
    clearInterval(reaper); clearInterval(keeper);
    srv.close();
    srv.closeAllConnections();
    hub.store.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

function durS(s: string): number {
  return parseDur(s) ?? 0;
}
