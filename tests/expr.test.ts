import { test } from "node:test";
import assert from "node:assert/strict";
import { compileExpr, evalExpr, ExprError } from "../src/expr.ts";

const env = {
  counts: { queued: 0, running: 0, ok: 3, failed: 1 }, total: 4, loss: 0.7, status: 200, name: "run-1",
  items: [{ status: "ok", n: 1 }, { status: "ok", n: 2 }, { status: "dead" }],
  stages: [{ name: "a", status: "done" }, { name: "b", status: "done" }],
  byId: { x: { status: "ok" }, y: { status: "queued" } }, "weird key": 5, flag: true, zero: 0, empty: [],
};
const ev = (s: string, e: Record<string, unknown> = env) => evalExpr(compileExpr(s), e);

test("comparisons and boolean logic (both spellings)", () => {
  assert.equal(ev("counts.queued == 0 && counts.running == 0"), true);
  assert.equal(ev("counts.queued == 0 and counts.running == 0"), true);
  assert.equal(ev("loss < 0.8 and not (loss > 1)"), true);
  assert.equal(ev("!(loss < 0.8)"), false);
  assert.equal(ev("status == 200 || false"), true);
  assert.equal(ev("status != 200"), false);
  assert.equal(ev("0 < loss <= 0.7"), true, "chained comparison");
  assert.equal(ev("0 < loss < 0.5"), false);
  assert.equal(ev("name == 'run-1' and name == \"run-1\""), true);
  assert.equal(ev("flag == true and zero == 0"), true);
});

test("arithmetic and precedence", () => {
  assert.equal(ev("(counts.ok + counts.failed) / total"), 1);
  assert.equal(ev("counts.ok + counts.failed / total"), 3.25);
  assert.equal(ev("-loss < 0"), true);
  assert.equal(ev("2 * 3 - 1"), 5);
  assert.equal(ev("1e3 > 999"), true);
  assert.equal(ev("total / zero"), null, "divide by zero is null, not Infinity");
  assert.equal(ev("name + 1"), null, "no string arithmetic");
});

test("paths: dots, subscripts, negative index, own keys only", () => {
  assert.equal(ev("counts['ok'] == 3"), true);
  assert.equal(ev("env['weird key']", { env }), 5);
  assert.equal(ev("items[0].n"), 1);
  assert.equal(ev("items.1.n"), 2);
  assert.equal(ev("items[-1].status"), "dead");
  assert.equal(ev("items[9]"), null);
  assert.equal(ev("byId.y.status"), "queued");
  assert.equal(ev("counts.constructor"), null, "prototype keys are invisible");
  assert.equal(ev("counts.__proto__"), null);
  assert.equal(ev("toString"), null);
});

test("missing values never satisfy an ordering comparison", () => {
  assert.equal(ev("missing.path > 3"), false);
  assert.equal(ev("missing.path < 3"), false);
  assert.equal(ev("missing == null"), true);
  assert.equal(ev("counts.queued == 0", {}), false, "a goal is not met before the first push");
  assert.equal(ev("'a' < 3"), false, "mixed types compare false");
  assert.equal(ev("'abc' < 'abd'"), true);
});

test("functions", () => {
  assert.equal(ev("count(items, 'status', 'ok')"), 2);
  assert.equal(ev("count(byId, 'status', 'ok')"), 1, "count works on maps too");
  assert.equal(ev("count(stages, 'status', 'done') == len(stages)"), true);
  assert.equal(ev("len(empty) == 0 and len(name) == 5 and len(counts) == 4"), true);
  assert.equal(ev("max(1, 5, 3) == 5 and min(1, 5, 3) == 1 and abs(-2) == 2"), true);
  assert.equal(ev("max(1, missing)"), null);
  assert.equal(ev("len(42)"), null);
  assert.equal(ev("count(42, 'a', 1)"), null);
});

test("deep equality for lists and objects", () => {
  assert.equal(ev("x == y", { x: { a: 1, b: [1, 2] }, y: { b: [1, 2], a: 1 } }), true);
  assert.equal(ev("x != y", { x: [1], y: [2] }), true);
});

test("rejects anything that is not an expression over the state", () => {
  for (const bad of [
    "", "   ", "a = 1", "__import__('os')", "open('f')", "eval('1')", "x.y()", "a if b else c", "[1, 2]", "{a: 1}",
    "x ** 2", "a; b", "a ? b : c", "items[i]", "items[-'a']", "'unterminated", "(a", "a)", "and", "count(",
    "x => 1", "`t`", "a ++ b", "a.0x", "1 2",
  ]) {
    assert.throws(() => compileExpr(bad), ExprError, `should reject: ${JSON.stringify(bad)}`);
  }
  assert.throws(() => compileExpr("a".repeat(501)), /too long/);
  assert.throws(() => compileExpr("(".repeat(60) + "1" + ")".repeat(60)), /too deep/);
  assert.throws(() => compileExpr("!".repeat(100) + "x"), /too deep/);
  assert.throws(() => compileExpr("nope(1)"), /unknown function nope/);
  assert.throws(() => compileExpr("a = 1"), /use ==/);
});
