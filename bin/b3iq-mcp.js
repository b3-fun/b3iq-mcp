#!/usr/bin/env node
// `b3iq-mcp` launcher for the built server (MCP clients run `npx -y @b3iq/mcp`).
// The Node check runs before the server loads (a dynamic import), so an older Node prints one line on stderr, which
// MCP clients show in their server log, and exits 2. NEEDS matches "engines" in package.json.
const NEEDS = [22, 3];
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < NEEDS[0] || (major === NEEDS[0] && minor < NEEDS[1])) {
  process.stderr.write(
    `b3iq-mcp needs Node.js ${NEEDS.join(".")} or newer; this is Node.js ${process.versions.node}. Install a current LTS release from https://nodejs.org.\n`,
  );
  process.exitCode = 2;
} else {
  const { main } = await import("../dist/main.js");
  process.exitCode = await main(process.argv.slice(2));
}
