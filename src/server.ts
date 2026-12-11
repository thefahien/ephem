import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Hub, LEVELS, MAX_PAGE, MAX_STATE, type Level } from "./hub.ts";
import { BadRequest, HttpError, isObj, type Obj } from "./util.ts";
import { VERSION } from "./version.ts";

export const PAGE_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; " +
  "style-src 'unsafe-inline'; img-src data:; font-src data:";
export const UI_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; frame-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'";

const ID = "([a-z0-9-]{1,60})";
export const MAX_STREAMS = 200;   // open live-update connections; more get 503 (the UI retries)

export interface ServerOptions {
  /** Path of a standalone CLI bundle to hand out at /ephem.mjs (optional). */
  cliPath?: string;
  /** URL path of the dashboard list (default "/"). Set it when a site homepage owns "/", e.g. "/dashboards". */
  listPath?: string;
}

export function makeServer(hub: Hub, so: ServerOptions = {}): Server {
  const assets = hub.opts.assets;
  const ui = (name: string) => readFileSync(join(assets, "ui", name), "utf8");
  const listPath = (so.listPath ?? "/").replace(/\/+$/, "") || "/";
  const page = () => ui("index.html").replace('<meta name="ephem-list" content="/">',
    `<meta name="ephem-list" content="${listPath.replace(/[^A-Za-z0-9/_-]/g, "")}">`);

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://x");
    const p = url.pathname, method = req.method ?? "GET";
    const send = (code: number, body: unknown, ctype = "application/json", extra: Record<string, string> = {}) => {
      const buf = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      res.writeHead(code, { "Content-Type": ctype, "Content-Length": buf.length, "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", ...extra });
      res.end(method === "HEAD" ? undefined : buf);
    };
    let m: RegExpExecArray | null;
    try {
      if (method === "GET" || method === "HEAD") {
        if (p === "/" || p === "/index.html" || (listPath !== "/" && (p === listPath || p === listPath + "/")) ||
            /^\/d\/[a-z0-9-]+\/?$/.test(p)) {
          return send(200, page(), "text/html; charset=utf-8", { "Content-Security-Policy": UI_CSP, "X-Frame-Options": "DENY" });
        }
        if (p === "/manifest.webmanifest") return send(200, ui("manifest.webmanifest"), "application/manifest+json");
        if (p === "/icon.svg") return send(200, ui("icon.svg"), "image/svg+xml");
        if (p === "/healthz") return send(200, { ok: true, version: VERSION });
        if (p === "/SKILL.md" || p === "/skill.md") {
          let s = readFileSync(join(assets, "skills", "ephemeral-dashboards", "SKILL.md"), "utf8");
          const base = hub.opts.publicUrl ?? `http://${req.headers.host ?? "localhost"}`;
          s = s.replaceAll("https://<your hub>", base);
          return send(200, s, "text/markdown; charset=utf-8");
        }
        if (p === "/ephem.mjs") {
          if (!so.cliPath || !existsSync(so.cliPath)) return send(404, { error: "no CLI bundle on this hub (run npm run build)" });
          return send(200, readFileSync(so.cliPath, "utf8"), "text/javascript; charset=utf-8");
        }
        if (p === "/api/templates") return send(200, hub.templates());
        if (p === "/api/dashboards") {
          return send(200, hub.list(url.searchParams.get("status") ?? "all", Number(url.searchParams.get("limit") ?? 500) || 500));
        }
        if (p === "/api/stream") return stream(hub, req, res);
        if ((m = new RegExp(`^/p/${ID}$`).exec(p))) {
          const html = hub.page(m[1] as string);
          return send(200, injectBridge(html, ui("eph.js")), "text/html; charset=utf-8", { "Content-Security-Policy": PAGE_CSP });
        }
        if ((m = new RegExp(`^/api/d/${ID}(/[a-z]+)?$`).exec(p))) {
          const id = m[1] as string, sub = m[2] ?? "";
          const r = hub.mustGet(id);
          if (sub === "") return send(200, { dash: hub.meta(r), latest: hub.state(id), events: hub.events(id) });
          if (sub === "/states") return send(200, hub.stateIndex(id));
          if (sub === "/state") {
            const seq = url.searchParams.get("seq");
            const s = hub.state(id, seq === null ? undefined : intParam(seq));
            return s ? send(200, s) : send(404, { error: "no state yet" });
          }
          if (sub === "/events") {
            const until = url.searchParams.get("until");
            return send(200, hub.events(id, until === null ? undefined : intParam(until)));
          }
        }
        return send(404, { error: "not found" });
      }

      // ---------------- writes: JSON only, and a browser Origin (if any) must be this hub
      if (!["POST", "PUT", "DELETE"].includes(method)) return send(405, { error: "method not allowed" });
      if (!sameOrigin(req)) return send(403, { error: "cross-origin request refused" });
      if (method !== "DELETE" && !(req.headers["content-type"] ?? "").startsWith("application/json")) {
        return send(415, { error: "Content-Type must be application/json" });
      }
      const limit = p.endsWith("/page") || p === "/api/dashboards" ? MAX_PAGE + 100_000 : MAX_STATE;
      const body = method === "DELETE" ? null : await readJson(req, limit);
      const token = bearer(req);
      const key = header(req, "x-ephem-key");

      if (method === "POST" && p === "/api/dashboards") {
        if (!hub.keyOk(key)) return send(401, { error: "create key required (X-Ephem-Key)" });
        return send(201, hub.create(body));
      }
      if ((m = new RegExp(`^/api/d/${ID}(/[a-z]+)?$`).exec(p))) {
        const id = m[1] as string, action = m[2] ?? "";
        const r = hub.mustGet(id);
        const writer = hub.tokenOk(r, token);
        const admin = Boolean(hub.opts.createKey) && hub.keyOk(key);
        const needToken = () => { if (!writer) throw new HttpError(401, "bad or missing token"); };
        if (method === "PUT" && action === "/state") { needToken(); return send(200, hub.push(id, body)); }
        if (method === "POST" && action === "/events") {
          needToken();
          const list = (Array.isArray(body) ? body : [body]).slice(0, 100);
          for (const e of list) {
            const o: Obj = isObj(e) ? e : { text: String(e) };
            const lvl = LEVELS.includes(o.level as Level) ? (o.level as Level) : "info";
            hub.addEvent(id, lvl, String(o.text ?? ""), o.data);
          }
          return send(200, { ok: true, n: list.length });
        }
        if (method === "PUT" && action === "/page") { needToken(); return send(200, hub.setPage(id, body)); }
        if (method === "POST" && action === "/close") {
          const b = isObj(body) ? body : {};
          const outcome = ["manual", "achieved", "failed"].includes(String(b.outcome)) ? String(b.outcome) : "manual";
          const ok = hub.close(id, outcome, String(b.reason ?? "closed by hand"));
          return send(ok ? 200 : 409, { closed: ok });
        }
        if (method === "POST" && action === "/pin") {
          hub.setPinned(id, isObj(body) && body.pinned === false ? false : true);
          return send(200, { ok: true });
        }
        if (method === "DELETE" && action === "") {
          if (!writer && !admin) throw new HttpError(401, "deleting needs the dashboard token or the hub key");
          hub.remove(id);
          return send(200, { deleted: id });
        }
      }
      return send(404, { error: "not found" });
    } catch (e) {
      if (e instanceof HttpError) return send(e.status, { error: e.message, ...e.extra });
      if (e instanceof BadRequest || e instanceof SyntaxError) return send(400, { error: e.message });
      hub.opts.log(`500 ${method} ${p}: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      return send(500, { error: "internal error" });
    }
  };
  const srv = createServer((req, res) => { void handler(req, res); });
  srv.headersTimeout = 20_000;
  srv.requestTimeout = 60_000;
  return srv;
}

let streams = 0;

function stream(hub: Hub, req: IncomingMessage, res: ServerResponse): void {
  if (streams >= MAX_STREAMS) {
    res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "10" });
    res.end(JSON.stringify({ error: "too many live connections" }));
    return;
  }
  streams++;
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no",
    Connection: "keep-alive" });
  res.write(": hi\n\n");
  req.socket.setTimeout(0);
  let pending = 0;
  const off = hub.subscribe((msg) => {
    if (res.writableLength > 4_000_000) { pending++; return; }   // slow client: drop; it reconnects and refreshes
    res.write(`data: ${JSON.stringify(msg)}\n\n`);
  });
  const ping = setInterval(() => res.write(pending ? `event: resync\ndata: {}\n\n` : ": ping\n\n"), 15_000);
  let ended = false;
  const done = () => { if (ended) return; ended = true; streams--; clearInterval(ping); off(); };
  req.on("close", done);
  res.on("error", done);
}

export function injectBridge(html: string, bridge: string): string {
  const tag = `<script>${bridge}</script>`;
  const m = /<head[^>]*>/i.exec(html);
  return m ? html.slice(0, m.index + m[0].length) + tag + html.slice(m.index + m[0].length) : tag + html;
}

function sameOrigin(req: IncomingMessage): boolean {
  const origin = header(req, "origin");
  if (!origin) return true;   // not a browser (curl, agents)
  const host = header(req, "x-forwarded-host") ?? header(req, "host") ?? "";
  try { return new URL(origin).host === host.split(",")[0]?.trim(); } catch { return false; }
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function bearer(req: IncomingMessage): string | undefined {
  const a = header(req, "authorization") ?? "";
  return a.startsWith("Bearer ") ? a.slice(7).trim() : undefined;
}

function intParam(s: string): number {
  const n = Number(s);
  if (!Number.isSafeInteger(n)) throw new BadRequest(`bad number: ${s}`);
  return n;
}

function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n <= limit) chunks.push(c);   // over the limit: drain a little so the client gets a clean 413
      else if (n > limit * 4) req.destroy();
    });
    req.on("end", () => {
      if (n > limit) return reject(new HttpError(413, `body over ${Math.round(limit / 1e6)} MB`));
      const s = Buffer.concat(chunks).toString("utf8");
      if (!s.trim()) return resolve(null);
      try { resolve(JSON.parse(s)); } catch { reject(new BadRequest("body is not valid JSON")); }
    });
    req.on("error", reject);
  });
}
