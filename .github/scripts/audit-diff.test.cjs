const test = require("node:test");
const assert = require("node:assert/strict");
const {
  advisoryKey,
  parseReport,
  compareAdvisories,
  annotation,
} = require("./audit-diff.cjs");

const advisory = (id, name, version = "1.0.0") => ({
  github_advisory_id: id,
  module_name: name,
  severity: "high",
  title: `${name} is vulnerable`,
  findings: [{ version, paths: [`.>${name}`] }],
});
const zod = advisory("GHSA-mrhx-c7xc-m3w5", "zod", "4.6.5");
const editorA = advisory("GHSA-587h-7wmj-h5pm", "launch-editor", "2.14.1");
const editorB = advisory("GHSA-r825-w8mm-5pxw", "launch-editor", "2.14.1");
const report = (status, advisories) => ({
  status,
  stdout: JSON.stringify({
    advisories: Object.fromEntries(advisories.map((item, i) => [i, item])),
    metadata: {},
  }),
});

test("a PR fixing one of two unrelated advisories on main passes", () => {
  const base = [zod, editorA, editorB];
  const zodFix = compareAdvisories(base, [editorA, editorB]);
  assert.deepEqual(zodFix.introduced, []);
  assert.deepEqual(zodFix.fixed, [zod]);
  assert.deepEqual(zodFix.remaining, [editorA, editorB]);
  const editorFix = compareAdvisories(base, [zod]);
  assert.deepEqual(editorFix.introduced, []);
  assert.deepEqual(editorFix.fixed, [editorA, editorB]);
});

test("any advisory the base does not have fails, at any severity", () => {
  const low = { ...advisory("GHSA-aaaa-bbbb-cccc", "foo"), severity: "low" };
  assert.deepEqual(compareAdvisories([zod], [zod, low]).introduced, [low]);
  assert.deepEqual(compareAdvisories([], [zod]).introduced, [zod]);
  // The same advisory reaching another package is new.
  const other = advisory(zod.github_advisory_id, "zod-fork");
  assert.deepEqual(compareAdvisories([zod], [other]).introduced, [other]);
});

test("a bump that stays vulnerable to the same advisory is not new", () => {
  const bumped = advisory(zod.github_advisory_id, "zod", "4.6.6");
  assert.deepEqual(compareAdvisories([zod], [bumped]).introduced, []);
});

test("clean and vulnerable reports parse", () => {
  assert.deepEqual(parseReport(report(0, [])), []);
  assert.deepEqual(parseReport(report(1, [zod])), [zod]);
});

test("audit errors and malformed reports fail closed", () => {
  for (const result of [
    // pnpm's output when the registry is unreachable.
    {
      status: 1,
      stdout: JSON.stringify({ error: { code: "ECONNREFUSED" } }),
    },
    { status: 1, stdout: "not json" },
    { status: 1, stdout: "" },
    { status: 0, stdout: "null" },
    { status: 0, stdout: JSON.stringify({ advisories: [] }) },
    // Exit 1 without any advisory is a failure, not a clean audit.
    report(1, []),
    report(2, [zod]),
    report(null, []),
    { error: new Error("spawn pnpm ENOENT") },
    report(1, [{ ...zod, github_advisory_id: undefined }]),
    report(1, [{ ...zod, github_advisory_id: "CVE-2026-0001" }]),
    report(1, [{ ...zod, module_name: "" }]),
    report(1, [null]),
  ]) {
    assert.throws(() => parseReport(result), undefined, JSON.stringify(result));
  }
  assert.throws(() => advisoryKey("GHSA-mrhx-c7xc-m3w5"));
});

test("registry text cannot inject workflow commands", () => {
  const line = annotation("warning", "T", "x\n::error::forged\r%0A");
  assert.equal(line, "::warning title=T::x%0A::error::forged%0D%250A");
  assert.equal(line.split("\n").length, 1);
});
