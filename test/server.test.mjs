// Starts the built server as an MCP client does and speaks to it over stdin and stdout. No key and no network needed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../bin/b3iq-mcp.js", import.meta.url));
const hello = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } };

/** Sends the requests to a new server, one after the other, and returns their answers. */
async function ask(args, ...requests) {
  const env = { PATH: process.env.PATH, HOME: "/nonexistent", B3IQ_CONFIG_DIR: "/nonexistent" };
  const server = spawn(process.execPath, [bin, ...args], { env, stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  const answers = [];
  for (const [id, [method, params]] of requests.entries()) {
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    let answer;
    do answer = JSON.parse((await lines.next()).value);
    while (answer.id !== id);
    answers.push(answer);
  }
  server.stdin.end();
  return answers;
}

test("starts without a key and lists the 16 core tools", { timeout: 30_000 }, async () => {
  const [init, list] = await ask([], ["initialize", hello], ["tools/list", {}]);
  assert.equal(init.result.protocolVersion, "2025-06-18");
  const names = list.result.tools.map((tool) => tool.name);
  assert.equal(names.length, 16);
  for (const name of ["vision_scrape", "render_screenshot", "sandbox_create", "sandbox_exec", "actions_call"])
    assert.ok(names.includes(name), name);
  for (const tool of list.result.tools) assert.equal(tool.inputSchema.type, "object", tool.name);
});

test("lists more tools with a toolset, and only the tools named", { timeout: 30_000 }, async () => {
  const [, more] = await ask(["--toolsets", "sandboxes"], ["initialize", hello], ["tools/list", {}]);
  assert.ok(more.result.tools.some((tool) => tool.name === "sandbox_snapshot"));
  const [, only] = await ask(["--tools", "vision_scrape"], ["initialize", hello], ["tools/list", {}]);
  assert.deepEqual(only.result.tools.map((tool) => tool.name), ["vision_scrape"]);
});

test("refuses an argument the tool doesn't have, before any request", { timeout: 30_000 }, async () => {
  const call = { name: "vision_scrape", arguments: { url: "https://example.com", nope: 1 } };
  const [, answer] = await ask([], ["initialize", hello], ["tools/call", call]);
  assert.equal(answer.result.isError, true);
  assert.match(JSON.stringify(answer.result.content), /nope/);
});
