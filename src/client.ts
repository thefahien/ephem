import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/* HTTP client used by the CLI and the feeders. Env: EPHEM_URL, EPHEM_CREATE_KEY, EPHEM_TOKEN. */

export class ClientError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown) {
    const msg = body && typeof body === "object" && "error" in body ? String((body as { error: unknown }).error) : String(body);
    super(`hub said ${status}: ${msg}`);
    this.status = status;
    this.body = body;
  }
}

export function hubUrl(): string {
  const u = process.env.EPHEM_URL;
  if (!u) throw new Error("set EPHEM_URL to the hub, e.g. https://dashboards.example.com");
  return u.replace(/\/+$/, "");
}

export function tokensFile(): string {
  return process.env.EPHEM_TOKENS ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "ephem", "tokens.json");
}

export function loadTokens(): Record<string, string> {
  try { return JSON.parse(readFileSync(tokensFile(), "utf8")) as Record<string, string>; } catch { return {}; }
}

export function saveToken(id: string, token: string): void {
  const f = tokensFile();
  const t = loadTokens();
  t[id] = token;
  mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
  writeFileSync(f, JSON.stringify(t, null, 1), { mode: 0o600 });
  if (existsSync(f)) chmodSync(f, 0o600);
}

export function forgetToken(id: string): void {
  const t = loadTokens();
  if (!(id in t)) return;
  delete t[id];
  writeFileSync(tokensFile(), JSON.stringify(t, null, 1), { mode: 0o600 });
}

export function tokenFor(id: string, explicit?: string): string | undefined {
  return explicit ?? process.env.EPHEM_TOKEN ?? loadTokens()[id];
}

/* EPHEM_HEADERS: extra request headers, one "Name: value" per line (or separated by ";;"), for a hub
   behind an auth proxy, e.g. Cloudflare Access service tokens (CF-Access-Client-Id / -Secret). */
export function extraHeaders(raw = process.env.EPHEM_HEADERS): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of (raw ?? "").split(/\r?\n|;;/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const name = line.slice(0, i).trim(), value = line.slice(i + 1).trim();
    if (/^[A-Za-z0-9-]+$/.test(name) && value) out[name] = value;
  }
  return out;
}

export async function call<T = unknown>(method: string, path: string, body?: unknown, token?: string,
  timeoutMs = 30_000): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { ...extraHeaders(), "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (process.env.EPHEM_CREATE_KEY) headers["X-Ephem-Key"] = process.env.EPHEM_CREATE_KEY;
  const res = await fetch(hubUrl() + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { error: text.slice(0, 200) }; }
  return { status: res.status, data: data as T };
}

export async function ok<T = unknown>(method: string, path: string, body?: unknown, token?: string, allow: number[] = []): Promise<T> {
  const r = await call<T>(method, path, body, token);
  if ((r.status < 200 || r.status > 299) && !allow.includes(r.status)) throw new ClientError(r.status, r.data);
  return r.data;
}
