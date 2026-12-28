import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../index.ts", import.meta.url));

/**
 * Stands in for Chrome: answers on its debugging port, and when asked to quit
 * takes a moment and writes to its profile before it does.
 */
const FAKE_BROWSER = `#!${process.execPath}
const { createServer } = require("node:http");
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const option = (name) =>
  process.argv.find((arg) => arg.startsWith(name + "=")).slice(name.length + 1);
const port = Number(option("--remote-debugging-port"));
const profile = option("--user-data-dir");
const save = () => {
  mkdirSync(join(profile, "Default"), { recursive: true });
  writeFileSync(join(profile, "Default", "Cookies"), "signed in");
};
save();
process.on("SIGTERM", () => setTimeout(() => { save(); process.exit(); }, 300));
createServer((_req, res) => res.end("{}")).listen(port, "127.0.0.1", () =>
  writeFileSync(join(process.env.TMPDIR, "browser.json"),
    JSON.stringify({ pid: process.pid, port })));
`;

/** Runs the real server and opens a login in it, in a temp folder of its own. */
async function serverWithOpenLogin(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), "psn-mcp-test-"));
  const browserPath = join(temp, "fake-browser.cjs");
  await writeFile(browserPath, FAKE_BROWSER, { mode: 0o755 });

  const server = spawn(process.execPath, ["--import", "tsx", SERVER], {
    env: {
      ...process.env,
      TMPDIR: temp,
      PSN_BROWSER_PATH: browserPath,
      PSN_NPSSO: "",
      PSN_NPSSO_FILE: join(temp, "no-credentials.json"),
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  let browser: { pid: number; port: number } | undefined;
  t.after(async () => {
    server.kill("SIGKILL");
    if (browser && (await isRunning(browser))) process.kill(browser.pid, 9);
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  });

  const lines = createInterface({ input: server.stdout! });
  const request = async (id: number, method: string, params: object) => {
    const answer = once(lines, "line");
    send(server, { id, method, params });
    const { result } = JSON.parse((await answer)[0]);
    assert.ok(result && !result.isError, JSON.stringify(result));
  };
  await request(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" },
  });
  send(server, { method: "notifications/initialized" });
  await request(2, "tools/call", { name: "psn_begin_login", arguments: {} });

  browser = JSON.parse(await readFile(join(temp, "browser.json"), "utf8")) as {
    pid: number;
    port: number;
  };
  const profiles = async () =>
    (await readdir(temp)).filter((name) => name.startsWith("psn-mcp-login-"));
  assert.equal((await profiles()).length, 1);
  assert.equal(await isRunning(browser), true);
  return { server, browser, profiles };
}

function send(server: ChildProcess, message: object): void {
  server.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function isRunning({ port }: { port: number }): Promise<boolean> {
  return fetch(`http://127.0.0.1:${port}`).then(
    () => true,
    () => false,
  );
}

const WAYS_TO_STOP: Array<{
  name: string;
  stop: (server: ChildProcess) => void;
  /** The exit code and signal the server should end with. */
  exit: [number | null, string | null];
}> = [
  {
    name: "its client disconnects",
    stop: (server) => server.stdin!.end(),
    exit: [0, null],
  },
  ...(["SIGTERM", "SIGINT", "SIGHUP"] as const).map((signal) => ({
    name: `it gets ${signal}`,
    stop: (server: ChildProcess) => server.kill(signal),
    exit: [null, signal] as [null, string],
  })),
];

describe(
  "the server closes an open login and deletes its profile when",
  // The stand-in browser relies on a shebang, and Windows has no signals.
  { skip: process.platform === "win32", concurrency: true, timeout: 20_000 },
  () => {
    for (const { name, stop, exit } of WAYS_TO_STOP) {
      test(name, async (t) => {
        const { server, browser, profiles } = await serverWithOpenLogin(t);

        const exited = once(server, "exit");
        stop(server);
        assert.deepEqual(await exited, exit);

        assert.equal(await isRunning(browser), false, "the browser is closed");
        // Long enough for a browser only asked to quit to write again.
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.deepEqual(await profiles(), []);
      });
    }
  },
);
