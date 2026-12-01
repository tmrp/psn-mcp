const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

// Compares pnpm audit reports for the trusted base and the candidate. Only
// advisories the base does not already have fail: a whole-tree audit would let
// two unrelated advisories on main fail every PR that fixes just one of them.

function advisoryKey(advisory) {
  assert(
    advisory !== null && typeof advisory === "object",
    "Invalid pnpm audit advisory",
  );
  const { github_advisory_id: id, module_name: name } = advisory;
  assert(
    typeof id === "string" &&
      /^GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/.test(id),
    `Advisory without a GHSA id: ${JSON.stringify(advisory.id ?? null)}`,
  );
  assert(typeof name === "string" && name, `Advisory without a package: ${id}`);
  // Keyed by package, not version: a bump that stays vulnerable to the same
  // advisory is not new, but the advisory reaching another package is.
  return `${id} ${name}`;
}

function parseReport({ status, stdout, error }) {
  if (error) throw error;
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    throw new Error("pnpm audit did not return a JSON report");
  }
  assert(
    report !== null &&
      typeof report === "object" &&
      report.advisories !== null &&
      typeof report.advisories === "object" &&
      !Array.isArray(report.advisories),
    `pnpm audit failed: ${JSON.stringify(report?.error ?? report)}`,
  );
  const advisories = Object.values(report.advisories);
  // pnpm exits 1 when it finds vulnerabilities; anything else is an error.
  assert(
    status === 0 || (status === 1 && advisories.length > 0),
    `pnpm audit exited with status ${status}`,
  );
  for (const advisory of advisories) advisoryKey(advisory);
  return advisories;
}

function compareAdvisories(base, candidate) {
  const byKey = (list) =>
    new Map(list.map((item) => [advisoryKey(item), item]));
  const before = byKey(base);
  const after = byKey(candidate);
  const pick = (from, keep) =>
    [...from].filter(([key]) => keep(key)).map(([, item]) => item);
  return {
    introduced: pick(after, (key) => !before.has(key)),
    remaining: pick(after, (key) => before.has(key)),
    fixed: pick(before, (key) => !after.has(key)),
  };
}

function describe(advisory) {
  const versions = [
    ...new Set((advisory.findings ?? []).map((finding) => finding.version)),
  ];
  return (
    `${advisory.github_advisory_id} (${advisory.severity}) ` +
    `${advisory.module_name}@${versions.join(",") || "?"}: ${advisory.title}`
  );
}

// Advisory text comes from the registry; escape it so it cannot inject
// further workflow commands.
function annotation(level, title, message) {
  const escaped = message
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
  return `::${level} title=${title}::${escaped}`;
}

function audit(dir) {
  // pnpm audit reads only the lockfile; it never installs or runs scripts.
  return parseReport(
    spawnSync("pnpm", ["audit", "--json"], {
      cwd: dir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
}

module.exports = { advisoryKey, parseReport, compareAdvisories, annotation };

if (require.main === module) {
  const [base, candidate] = process.argv.slice(2);
  try {
    assert(base && candidate, "Usage: audit-diff.cjs <base> <candidate>");
    const { introduced, remaining, fixed } = compareAdvisories(
      audit(base),
      audit(candidate),
    );
    // Every line carrying registry text goes through annotation()'s escaping.
    for (const [level, title, advisories] of [
      ["notice", "Fixed by this PR", fixed],
      ["warning", "Known vulnerability already on main", remaining],
      ["error", "Newly introduced vulnerability", introduced],
    ])
      for (const advisory of advisories)
        console.log(annotation(level, title, describe(advisory)));
    console.log(
      `${introduced.length} introduced, ${remaining.length} already on main, ${fixed.length} fixed.`,
    );
    if (introduced.length) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
