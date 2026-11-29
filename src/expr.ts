/* Goal / fail / progress expressions. A small hand-written parser: no eval, no access to anything
   but the pushed state. Missing paths are null, and an ordering comparison with null is false, so a
   goal can never be met by accident before the first push.

     counts.queued == 0 and counts.running == 0      loss < 0.8      status == 200
     count(stages, 'status', 'done') == len(stages)  (counts.ok + counts.failed) / total
     items[-1].loss < 0.5      !(a || b)      0 < x <= 10
*/
import { BadRequest, isObj, own, stableStringify } from "./util.ts";

export class ExprError extends BadRequest {}

export const MAX_EXPR = 500;
const MAX_DEPTH = 40;

type CmpOp = "==" | "!=" | "<" | "<=" | ">" | ">=";
type BinOp = "+" | "-" | "*" | "/";
export type Expr =
  | { k: "lit"; v: string | number | boolean | null }
  | { k: "var"; name: string }
  | { k: "get"; obj: Expr; key: string | number }
  | { k: "call"; fn: string; args: Expr[] }
  | { k: "not"; a: Expr }
  | { k: "neg"; a: Expr }
  | { k: "and"; items: Expr[] }
  | { k: "or"; items: Expr[] }
  | { k: "bin"; op: BinOp; a: Expr; b: Expr }
  | { k: "cmp"; first: Expr; rest: [CmpOp, Expr][] };

interface Tok { t: "num" | "str" | "id" | "op" | "end"; v: string | number; pos: number }

const OPS = ["==", "!=", "<=", ">=", "&&", "||", "<", ">", "!", "+", "-", "*", "/", "(", ")", "[", "]", ".", ","];
const CMP = new Set<string>(["==", "!=", "<", "<=", ">", ">="]);
const KEYWORDS = new Set(["and", "or", "not", "true", "false", "null", "True", "False", "None"]);

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i] as string;
    if (/\s/.test(c)) { i++; continue; }
    const prev = out[out.length - 1];
    const afterDot = prev?.t === "op" && prev.v === ".";
    const afterValue = prev !== undefined && (prev.t === "id" || prev.t === "num" || prev.t === "str" ||
      (prev.t === "op" && (prev.v === ")" || prev.v === "]")));
    if (/\d/.test(c) || (c === "." && !afterValue && /\d/.test(src[i + 1] ?? ""))) {
      const re = afterDot ? /^\d+/ : /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/;
      const m = re.exec(src.slice(i)) as RegExpExecArray;
      out.push({ t: "num", v: Number(m[0]), pos: i });
      i += m[0].length;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1, s = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\" && j + 1 < src.length) {
          const n = src[j + 1] as string;
          s += n === "n" ? "\n" : n === "t" ? "\t" : n;
          j += 2;
        } else s += src[j++];
      }
      if (j >= src.length) throw new ExprError(`unterminated string at ${i}`);
      out.push({ t: "str", v: s, pos: i });
      i = j + 1;
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) { out.push({ t: "id", v: id[0], pos: i }); i += id[0].length; continue; }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op) { out.push({ t: "op", v: op, pos: i }); i += op.length; continue; }
    throw new ExprError(c === "=" ? `use == to compare (at ${i})` : `unexpected character '${c}' at ${i}`);
  }
  out.push({ t: "end", v: "", pos: src.length });
  return out;
}

const FUNCS = new Map<string, (...a: unknown[]) => unknown>([
  ["len", (x) => (Array.isArray(x) || typeof x === "string" ? x.length : isObj(x) ? Object.keys(x).length : null)],
  ["abs", (x) => (typeof x === "number" ? Math.abs(x) : null)],
  ["min", (...a) => numAgg(a, Math.min)],
  ["max", (...a) => numAgg(a, Math.max)],
  ["count", (xs, key, val) => {
    const list = Array.isArray(xs) ? xs : isObj(xs) ? Object.values(xs) : null;
    if (list === null || typeof key !== "string") return null;
    return list.filter((x) => isObj(x) && own(x, key) && deepEq(x[key], val)).length;
  }],
]);

function numAgg(a: unknown[], f: (...n: number[]) => number): number | null {
  const xs = a.length === 1 && Array.isArray(a[0]) ? (a[0] as unknown[]) : a;
  return xs.length && xs.every((x) => typeof x === "number") ? f(...(xs as number[])) : null;
}

export function compileExpr(src: unknown): Expr {
  if (typeof src !== "string" || !src.trim()) throw new ExprError("empty expression");
  if (src.length > MAX_EXPR) throw new ExprError("expression too long");
  const toks = lex(src);
  let p = 0, depth = 0;
  const peek = (): Tok => toks[p] as Tok;
  const next = (): Tok => toks[p++] as Tok;
  const isOp = (v: string) => peek().t === "op" && peek().v === v;
  const isKw = (v: string) => peek().t === "id" && peek().v === v;
  const expect = (v: string) => {
    if (!isOp(v)) throw new ExprError(`expected '${v}' at ${peek().pos}`);
    next();
  };
  const deeper = <T>(f: () => T): T => {
    if (++depth > MAX_DEPTH) throw new ExprError("expression too deep");
    try { return f(); } finally { depth--; }
  };
  const orE = (): Expr => deeper(() => {
    const items = [andE()];
    while (isOp("||") || isKw("or")) { next(); items.push(andE()); }
    return items.length === 1 ? (items[0] as Expr) : { k: "or", items };
  });
  const andE = (): Expr => {
    const items = [notE()];
    while (isOp("&&") || isKw("and")) { next(); items.push(notE()); }
    return items.length === 1 ? (items[0] as Expr) : { k: "and", items };
  };
  const notE = (): Expr => {
    if (isOp("!") || isKw("not")) { next(); return deeper(() => ({ k: "not", a: notE() })); }
    return cmpE();
  };
  const cmpE = (): Expr => {
    const first = addE();
    const rest: [CmpOp, Expr][] = [];
    while (peek().t === "op" && CMP.has(peek().v as string)) {
      const op = next().v as CmpOp;
      rest.push([op, addE()]);
    }
    return rest.length ? { k: "cmp", first, rest } : first;
  };
  const addE = (): Expr => {
    let a = mulE();
    while (isOp("+") || isOp("-")) { const op = next().v as BinOp; a = { k: "bin", op, a, b: mulE() }; }
    return a;
  };
  const mulE = (): Expr => {
    let a = unary();
    while (isOp("*") || isOp("/")) { const op = next().v as BinOp; a = { k: "bin", op, a, b: unary() }; }
    return a;
  };
  const unary = (): Expr => {
    if (isOp("-")) { next(); return deeper(() => ({ k: "neg", a: unary() })); }
    return postfix();
  };
  const postfix = (): Expr => {
    let e = primary();
    for (;;) {
      if (isOp(".")) {
        next();
        const t = next();
        if (t.t === "id") e = { k: "get", obj: e, key: t.v as string };
        else if (t.t === "num" && Number.isInteger(t.v)) e = { k: "get", obj: e, key: t.v as number };
        else throw new ExprError(`expected a field name at ${t.pos}`);
      } else if (isOp("[")) {
        next();
        let neg = false;
        if (isOp("-")) { next(); neg = true; }
        const t = next();
        if (t.t !== "str" && t.t !== "num") throw new ExprError("subscripts must be constants");
        if (neg && t.t !== "num") throw new ExprError("subscripts must be constants");
        expect("]");
        e = { k: "get", obj: e, key: neg ? -(t.v as number) : t.v };
      } else return e;
    }
  };
  const primary = (): Expr => {
    const t = next();
    if (t.t === "num" || t.t === "str") return { k: "lit", v: t.v };
    if (t.t === "id") {
      const v = t.v as string;
      if (v === "true" || v === "True") return { k: "lit", v: true };
      if (v === "false" || v === "False") return { k: "lit", v: false };
      if (v === "null" || v === "None") return { k: "lit", v: null };
      if (KEYWORDS.has(v)) throw new ExprError(`unexpected '${v}' at ${t.pos}`);
      if (isOp("(")) {
        if (!FUNCS.has(v)) throw new ExprError(`unknown function ${v}() (have: ${[...FUNCS.keys()].join(", ")})`);
        next();
        const args: Expr[] = [];
        if (!isOp(")")) {
          args.push(orE());
          while (isOp(",")) { next(); args.push(orE()); }
        }
        expect(")");
        return { k: "call", fn: v, args };
      }
      return { k: "var", name: v };
    }
    if (t.t === "op" && t.v === "(") { const e = orE(); expect(")"); return e; }
    throw new ExprError(t.t === "end" ? "unexpected end of expression" : `unexpected '${t.v}' at ${t.pos}`);
  };
  const e = orE();
  if (peek().t !== "end") throw new ExprError(`unexpected '${peek().v}' at ${peek().pos}`);
  return e;
}

export function truthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false) return false;
  if (typeof v === "number") return v !== 0 && !Number.isNaN(v);
  if (typeof v === "string" || Array.isArray(v)) return v.length > 0;
  if (isObj(v)) return Object.keys(v).length > 0;
  return Boolean(v);
}

function deepEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined) a = null;
  if (b === undefined) b = null;
  if (a === null || b === null) return a === b;
  if (typeof a === "object" && typeof b === "object") return stableStringify(a) === stableStringify(b);
  return false;
}

function getKey(obj: unknown, key: string | number): unknown {
  if (Array.isArray(obj) && typeof key === "number" && Number.isInteger(key)) {
    const i = key < 0 ? obj.length + key : key;
    return i >= 0 && i < obj.length ? (obj[i] ?? null) : null;
  }
  if (isObj(obj)) {
    const k = String(key);
    return own(obj, k) ? (obj[k] ?? null) : null;
  }
  return null;
}

function compare(op: CmpOp, a: unknown, b: unknown): boolean {
  if (op === "==") return deepEq(a, b);
  if (op === "!=") return !deepEq(a, b);
  const ok = (typeof a === "number" && typeof b === "number") || (typeof a === "string" && typeof b === "string");
  if (!ok) return false;
  const x = a as number, y = b as number;
  return op === "<" ? x < y : op === "<=" ? x <= y : op === ">" ? x > y : x >= y;
}

export function evalExpr(e: Expr, env: Record<string, unknown>): unknown {
  switch (e.k) {
    case "lit": return e.v;
    case "var": return own(env, e.name) ? (env[e.name] ?? null) : null;
    case "get": return getKey(evalExpr(e.obj, env), e.key);
    case "and": return e.items.every((x) => truthy(evalExpr(x, env)));
    case "or": return e.items.some((x) => truthy(evalExpr(x, env)));
    case "not": return !truthy(evalExpr(e.a, env));
    case "neg": { const v = evalExpr(e.a, env); return typeof v === "number" ? -v : null; }
    case "bin": {
      const a = evalExpr(e.a, env), b = evalExpr(e.b, env);
      if (typeof a !== "number" || typeof b !== "number") return null;
      if (e.op === "+") return a + b;
      if (e.op === "-") return a - b;
      if (e.op === "*") return a * b;
      return b === 0 ? null : a / b;
    }
    case "cmp": {
      let left = evalExpr(e.first, env);
      for (const [op, rc] of e.rest) {
        const right = evalExpr(rc, env);
        if (!compare(op, left, right)) return false;
        left = right;
      }
      return true;
    }
    case "call": {
      const f = FUNCS.get(e.fn) as (...a: unknown[]) => unknown;
      try { return f(...e.args.map((x) => evalExpr(x, env))) ?? null; } catch { return null; }
    }
  }
}
