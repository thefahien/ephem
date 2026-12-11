import { test } from "node:test";
import assert from "node:assert/strict";
import { extraHeaders } from "../src/client.ts";

test("EPHEM_HEADERS parses newline and ;; separated headers", () => {
  assert.deepEqual(extraHeaders(undefined), {});
  assert.deepEqual(extraHeaders("CF-Access-Client-Id: abc.access\nCF-Access-Client-Secret: s:e:c"),
    { "CF-Access-Client-Id": "abc.access", "CF-Access-Client-Secret": "s:e:c" });
  assert.deepEqual(extraHeaders("A: 1;;B:2"), { A: "1", B: "2" });
  assert.deepEqual(extraHeaders("no colon\n: empty name\nBad Name: x\nEmpty:"), {}, "junk lines are ignored");
});
