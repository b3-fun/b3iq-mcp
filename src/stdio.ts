// The stdio transport: newline-delimited JSON-RPC on stdin/stdout, logs on stderr only (MCP stdio rules).

import { appendFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { B3OS, DEFAULT_BASE_URL } from "@b3iq/sdk";
import { readSavedKey, type SavedKey, shownFile } from "@b3iq/sdk/core";
import { McpServer, type McpServerOptions, type Outgoing } from "./server.ts";

export interface StdioOptions extends Partial<McpServerOptions> {
  input?: NodeJS.ReadableStream;
  output?: { write(s: string): unknown };
  /**
   * Appends one JSON line per received message (time, method, protocol revision, tool name; never arguments or
   * results) to this file: how to see what a client speaks. Default: $B3IQ_MCP_TRACE (fallback: $B3OS_MCP_TRACE).
   */
  traceFile?: string;
}

/**
 * Saves a tool's file (render_screenshot's save_to) under `root`, the server's working folder (the client's project):
 * a path that leaves it is refused, so a tool call cannot write over a file elsewhere on the machine.
 */
export function saveInside(
  root: string,
): (path: string, bytes: Uint8Array) => Promise<{ saved_to: string; bytes: number }> {
  return async (path, bytes) => {
    const abs = resolve(root, path);
    const rel = relative(root, abs);
    if (!rel || rel.startsWith("..") || isAbsolute(rel))
      throw Object.assign(new Error(`save_to must be a file inside ${root}`), { code: "invalid_request", status: 400 });
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, bytes);
    return { saved_to: rel, bytes: bytes.byteLength };
  };
}

/** What a trace line records about one message: no parameters, so no argument or credential ever lands in it. */
function traceLine(m: unknown): string {
  const o = (m && typeof m === "object" ? m : {}) as {
    method?: unknown;
    id?: unknown;
    params?: Record<string, unknown>;
  };
  const meta = (o.params?._meta ?? {}) as Record<string, unknown>;
  const rev = meta["io.modelcontextprotocol/protocolVersion"] ?? o.params?.protocolVersion;
  return `${JSON.stringify({
    ts: new Date().toISOString(),
    method: typeof o.method === "string" ? o.method : null,
    request: o.id !== undefined && o.id !== null,
    protocol: typeof rev === "string" ? rev : null,
    ...(o.method === "tools/call" && typeof o.params?.name === "string" ? { tool: o.params.name } : {}),
  })}\n`;
}

/**
 * The b3iq CLI's saved keys this server may use: only `~/.b3iq/api-key` (`b3iq inference key-save`), never the
 * Platform key `b3iq login` saves in `config.json`. Coding agents start this server, and a repository can steer an
 * agent, so it gets only the key the person saved for such use, not their login's broad scopes: the CLI's own rule for
 * the agents it launches.
 */
const SAVED_KEY_SOURCES = ["key-save"] as const;

/**
 * The key the b3iq CLI saved that this server uses, when there is one, with the file it came from: the SDK's own
 * reader, with the sources above, so the label below always names the file the SDK took its
 * key from.
 */
export function savedKey(): SavedKey | undefined {
  return readSavedKey(SAVED_KEY_SOURCES);
}

/**
 * @deprecated Since 0.3.5, `savedKey()`. Until 0.3.4 this read the `b3os login` credentials file, which no client
 * reads any more; it now returns the b3iq CLI's saved key in the old shape, for one more release.
 */
export function storedLogin(): { token: string; base_url?: string } | undefined {
  const saved = savedKey();
  return saved ? { token: saved.key, base_url: DEFAULT_BASE_URL } : undefined;
}

/**
 * Drops B3IQ_* and B3OS_* variables whose value is an unexpanded client reference (`${env:B3IQ_API_KEY}`,
 * `${B3IQ_BASE_URL}`, `${env:B3OS_API_KEY}`): Cursor passes the reference itself when the variable is unset in its
 * environment, and such a value is never a key or URL. The saved key (or the defaults) then apply. Returns the
 * names dropped.
 */
export function dropUnexpandedReferences(env: NodeJS.ProcessEnv = process.env): string[] {
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if ((k.startsWith("B3IQ_") || k.startsWith("B3OS_")) && typeof v === "string" && /^\$\{[^}]*\}$/.test(v.trim())) {
      delete env[k];
      dropped.push(k);
    }
  }
  return dropped;
}

/**
 * A client from B3IQ_API_KEY / B3OS_API_KEY (or the node socket / sandbox URL), else the key `b3iq inference
 * key-save` saved, under the SDK's rules (core/login.ts): only on a developer's machine, never in CI, on GitHub
 * Actions or in a B3IQ sandbox, and only for https://api.b3iq.org, so B3IQ_BASE_URL naming another host gets no key.
 * Never the login's Platform key (SAVED_KEY_SOURCES).
 */
export function defaultClient(): B3OS {
  return new B3OS({ savedKeySources: SAVED_KEY_SOURCES });
}

/**
 * Where a client's key came from, found by comparing values (never printed). `b3iq key-save` is the key in
 * `~/.b3iq/api-key` (or under `B3IQ_CONFIG_DIR`).
 */
export type CredentialSource = "B3IQ_API_KEY" | "B3OS_API_KEY" | "b3iq key-save" | "a key" | "none";

export function credentialSource(client: B3OS): CredentialSource {
  const key = client.apiKey;
  if (!key) return "none";
  if (process.env.B3IQ_API_KEY === key) return "B3IQ_API_KEY";
  if (process.env.B3OS_API_KEY === key) return "B3OS_API_KEY";
  if (savedKey()?.key === key) return "b3iq key-save";
  return "a key";
}

/**
 * What an `unauthorized` tool error tells the agent, by where the server's credential came from. An agent cannot
 * sign in or send headers; the person it works for can set `B3IQ_API_KEY`. `savedFile` names the key-save file as
 * the person sees it (default `~/.b3iq/api-key`).
 */
export function authHelpFor(source: CredentialSource, savedFile = "~/.b3iq/api-key"): (apiDetail: string) => string {
  return (apiDetail) => {
    const why = apiDetail.replace(/[.\s]+$/, "");
    switch (source) {
      case "none":
        return (
          "Not signed in to B3IQ. Ask the user to set B3IQ_API_KEY in this MCP server's settings " +
          "(a b3iq_key_… from https://b3iq.org/dashboard/keys) or to save one with `b3iq inference key-save`, then " +
          "call the tool again."
        );
      case "b3iq key-save":
        return (
          `B3IQ refused the key saved in ${savedFile} (${why}). Ask the user to save a working key with ` +
          "`b3iq inference key-save`, or to remove that one with `b3iq inference key-clear`, or to set " +
          "B3IQ_API_KEY in this MCP server's settings, then call the tool again."
        );
      case "B3IQ_API_KEY":
        return (
          `B3IQ refused the key in B3IQ_API_KEY (${why}). Ask the user to put a working key in this MCP server's ` +
          "settings, or to remove it and sign in again."
        );
      case "B3OS_API_KEY":
        return (
          `B3IQ refused the key in B3OS_API_KEY (${why}). Ask the user to put a working key in B3IQ_API_KEY in this ` +
          "MCP server's settings, or to remove it and sign in again."
        );
      default:
        return `B3IQ refused this server's API key (${why}). Ask the user for a working key.`;
    }
  };
}

/** Serves MCP over stdin/stdout until stdin ends. */
export async function serveStdio(opts: StdioOptions = {}): Promise<void> {
  if (!opts.client) {
    const dropped = dropUnexpandedReferences();
    if (dropped.length)
      process.stderr.write(`b3iq-mcp: ignoring ${dropped.join(", ")}: the MCP client passed an unexpanded reference\n`);
  }
  const client = opts.client ?? defaultClient();
  const source = credentialSource(client);
  const saved = source === "b3iq key-save" ? savedKey() : undefined;
  if (source === "none" && client.routes.nodeKind === "edge")
    process.stderr.write("b3iq-mcp: not signed in, so each tool call will ask the user to set B3IQ_API_KEY\n");
  const server = new McpServer({
    onWarning: (m) => process.stderr.write(`b3iq-mcp: ${m}\n`),
    authHelp: authHelpFor(source, saved ? shownFile(saved) : undefined),
    saveFile: saveInside(process.cwd()),
    probeParse: true,
    ...opts,
    client,
  });
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const send = (m: Outgoing) => {
    output.write(`${JSON.stringify(m)}\n`);
  };
  const pending = new Set<Promise<void>>();
  const trace = opts.traceFile ?? process.env.B3IQ_MCP_TRACE ?? process.env.B3OS_MCP_TRACE;
  let buf = "";
  const dispatch = (line: string) => {
    const t = line.trim();
    if (!t) return;
    let msg: unknown;
    try {
      msg = JSON.parse(t);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const items = Array.isArray(msg) ? msg : [msg];
    for (const item of items) {
      if (trace) {
        try {
          appendFileSync(trace, traceLine(item));
        } catch {
          // tracing never breaks the server
        }
      }
      const p = server.handle(item, send).catch((e: unknown) => {
        process.stderr.write(`b3iq-mcp: ${(e as Error)?.stack ?? e}\n`);
      });
      pending.add(p);
      p.finally(() => pending.delete(p));
    }
  };
  input.setEncoding?.("utf8");
  for await (const chunk of input as AsyncIterable<string | Buffer>) {
    buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      dispatch(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      nl = buf.indexOf("\n");
    }
  }
  if (buf.trim()) dispatch(buf);
  await Promise.allSettled([...pending]);
  if (!opts.client) client.close();
}
