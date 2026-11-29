import { createHash } from "node:crypto";

/** A client mistake: becomes HTTP 400. */
export class BadRequest extends Error {}

/** An error with a specific HTTP status (and optional extra JSON fields). */
export class HttpError extends Error {
  status: number;
  extra: Record<string, unknown>;
  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export type Obj = Record<string, unknown>;

export function isObj(x: unknown): x is Obj {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

export function own(o: Obj, k: string): boolean {
  return Object.hasOwn(o, k);
}

/** JSON with sorted object keys, so equal states hash the same. */
export function stableStringify(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => {
    if (isObj(x)) {
      const out: Obj = {};
      for (const k of Object.keys(x).sort()) out[k] = x[k];
      return out;
    }
    return x;
  });
}

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

const UNITS: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };

/** "90", "30s", "10m", "6h", "3d" -> seconds. Empty -> null. */
export function parseDur(s: unknown): number | null {
  if (s === undefined || s === null || s === "") return null;
  if (typeof s === "number" && Number.isFinite(s) && s >= 0) return Math.floor(s);
  const m = /^\s*(\d+(?:\.\d+)?)\s*([smhd]?)\s*$/.exec(String(s));
  if (!m) throw new BadRequest(`bad duration: ${JSON.stringify(s)} (use e.g. 90, 30s, 10m, 6h, 3d)`);
  return Math.floor(Number(m[1]) * (UNITS[m[2] ?? ""] ?? 1));
}

export function fmtDur(sec: number): string {
  const s = Math.floor(sec);
  if (s >= 86400 && s % 86400 === 0) return `${s / 86400}d`;
  if (s < 120) return `${s}s`;
  if (s < 7200) return `${Math.floor(s / 60)}m`;
  if (s < 172800) return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  return `${Math.floor(s / 86400)}d`;
}
