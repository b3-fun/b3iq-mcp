// The shared MCP tool runtime: what a tool sends and what it answers, for every server that serves the table
// (this package's stdio server and the edge's /mcp). It depends on nothing but the generated table: a server gives
// it a `ToolIO` (how to send an API request with the caller's credential) and gets MCP tool results back. Behavior
// that is not one request per call lives here too, once: job continuation (`job_id`, `wait_s`), browser sessions
// opened and closed around `vision_act`, the screenshot image, Markdown-first text for models.
//
// Per product: src/handlers/<product>.ts holds a product's tool handlers (RUNNERS, merged below) and
// its direct-tool helpers; src/handlers/_common.ts the shared types and helpers. This file selects tools, checks
// arguments, runs a tool through its handler (or one plain request), and is the public `@b3iq/mcp/table` module.

import {
  abortError,
  errorResult,
  invalid,
  isObj,
  type Obj,
  type Runner,
  runPlain,
  ToolCallError,
  type ToolContext,
  type ToolIO,
  type ToolResult,
  toolError,
} from "./handlers/_common.ts";
import { RUNNERS as actionRunners } from "./handlers/actions.ts";
import { RUNNERS as agentRunners } from "./handlers/agents.ts";
import { RUNNERS as parseRunners } from "./handlers/parse.ts";
import { RUNNERS as platformRunners } from "./handlers/platform.ts";
import { RUNNERS as renderRunners } from "./handlers/render.ts";
import { type RoutineTool, RUNNERS as routineRunners } from "./handlers/routines.ts";
import { RUNNERS as sandboxRunners } from "./handlers/sandboxes.ts";
import { RUNNERS as visionRunners } from "./handlers/vision.ts";
import { MCP_INSTRUCTIONS, MCP_OPERATIONS, MCP_TOOLS } from "./table.gen.ts";
import type { JsonSchemaObject, McpTableTool } from "./table-types.ts";

export type { ContentBlock, JobLike, ToolContext, ToolIO, ToolRequest, ToolResult } from "./handlers/_common.ts";
export {
  buildRequest,
  errorResult,
  fromBase64,
  MAX_TEXT,
  requestFor,
  ToolCallError,
  toBase64,
  toolError,
} from "./handlers/_common.ts";
export { type PackTool, packToolFromDescription, runPackTool } from "./handlers/actions.ts";
export { type RoutineTool, routineToolFromDefinition } from "./handlers/routines.ts";
export type * from "./table-types.ts";
export { MCP_INSTRUCTIONS, MCP_OPERATIONS, MCP_TOOLS };

// ---------------------------------------------------------------------------------------------------------------
// Tool selection and argument checks

/**
 * The tools a server lists from `tools`: the core set plus the named opt-in toolsets (`all`: every group), in table
 * order. A tool of a preview operation (`stage: "preview"`, W3-0b-8) is left out unless its flag is in `flags`, the
 * flags that are on for the caller's organization: the default tools/list never shows one, `all` included.
 */
export function selectTools<T extends Pick<McpTableTool, "group" | "stage" | "flag">>(
  tools: readonly T[],
  toolsets: readonly string[] = [],
  flags: readonly string[] = [],
): T[] {
  const want = new Set(["core", ...toolsets.map((s) => s.trim()).filter(Boolean)]);
  const on = new Set(flags);
  return tools.filter(
    (t) => (want.has("all") || want.has(t.group)) && (t.stage !== "preview" || (!!t.flag && on.has(t.flag))),
  );
}

/** The tools a server lists: the core set plus the named opt-in toolsets, in table order (selectTools). */
export function toolsFor(toolsets: readonly string[] = [], flags: readonly string[] = []): McpTableTool[] {
  return selectTools(MCP_TOOLS, toolsets, flags);
}

/** The flags that gate a preview tool of the table; a server needs the caller's flags only when this is non-empty. */
export function previewFlags(tools: readonly Pick<McpTableTool, "stage" | "flag">[] = MCP_TOOLS): string[] {
  return [...new Set(tools.flatMap((t) => (t.stage === "preview" && t.flag ? [t.flag] : [])))];
}

/** The toolset names the table defines (`core` first). */
export function toolsets(): string[] {
  return [...new Set(MCP_TOOLS.map((t) => t.group))];
}

export function findTool(name: string): McpTableTool | undefined {
  return MCP_TOOLS.find((t) => t.name === name);
}

function typeOk(schema: Obj, v: unknown): boolean {
  const t = schema.type;
  const types = Array.isArray(t) ? (t as string[]) : typeof t === "string" ? [t] : [];
  if (!types.length) return true; // oneOf and friends: the API validates
  return types.some((ty) => {
    switch (ty) {
      case "string":
        return typeof v === "string";
      case "integer":
        return typeof v === "number" && Number.isInteger(v);
      case "number":
        return typeof v === "number" && Number.isFinite(v);
      case "boolean":
        return typeof v === "boolean";
      case "object":
        return isObj(v);
      case "array":
        return Array.isArray(v);
      case "null":
        return v === null;
      default:
        return true;
    }
  });
}

/**
 * Checks the arguments' top level against the tool's input schema: no unknown arguments, required ones present,
 * primitive types and enums right. Deeper checks are the API's (its 400 comes back as a readable tool error).
 */
export function checkArgs(tool: McpTableTool, args: Obj): void {
  const schema = tool.inputSchema as JsonSchemaObject;
  const props = schema.properties as Record<string, Obj>;
  const problems: Array<{ pointer: string; detail: string }> = [];
  for (const k of Object.keys(args)) {
    if (!(k in props)) problems.push({ pointer: `/${k}`, detail: `is not an argument of ${tool.name}` });
  }
  for (const k of schema.required ?? []) {
    if (args[k] === undefined || args[k] === null) problems.push({ pointer: `/${k}`, detail: "is required" });
  }
  for (const [k, v] of Object.entries(args)) {
    const p = props[k];
    if (!p || v === undefined || v === null) continue;
    if (!typeOk(p, v)) problems.push({ pointer: `/${k}`, detail: `must be ${JSON.stringify(p.type)}` });
    else if (Array.isArray(p.enum) && !p.enum.some((e) => e === v))
      problems.push({ pointer: `/${k}`, detail: `must be one of ${p.enum.map((e) => JSON.stringify(e)).join(", ")}` });
  }
  if (problems.length) {
    throw new ToolCallError({
      code: "invalid_request",
      status: 400,
      detail: `invalid arguments for ${tool.name}`,
      errors: problems,
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Running a tool

/** Runs one table tool: checks its arguments, makes its requests through `io`, and formats the answer. */
export async function runTool(
  tool: McpTableTool | string,
  args: Obj,
  io: ToolIO,
  ctx: ToolContext = {},
): Promise<ToolResult> {
  const t = typeof tool === "string" ? findTool(tool) : tool;
  if (!t) return errorResult(invalid(`unknown tool ${String(tool)}`));
  try {
    checkArgs(t, args);
    const run = RUNNERS[t.name] ?? runPlain;
    return await run(t, args, io, ctx);
  } catch (e) {
    if (ctx.signal?.aborted && !(e as { code?: unknown })?.code) return errorResult(abortError());
    return errorResult(e);
  }
}

/**
 * The handler modules' RUNNERS merged, refusing a tool name two modules both handle (review L1, W3-0b-3): a plain
 * spread let the later module take over the other product's handler without touching that product's file.
 */
export function mergeRunners(
  modules: Readonly<Record<string, Readonly<Record<string, Runner>>>>,
): Record<string, Runner> {
  const out: Record<string, Runner> = {};
  const owner: Record<string, string> = {};
  for (const [file, runners] of Object.entries(modules))
    for (const [name, run] of Object.entries(runners)) {
      if (Object.hasOwn(out, name))
        throw new Error(`src/handlers/${file}.ts: a runner for ${name} is also in src/handlers/${owner[name]}.ts`);
      out[name] = run;
      owner[name] = file;
    }
  return out;
}

const RUNNERS: Record<string, Runner> = mergeRunners({
  vision: visionRunners,
  render: renderRunners,
  sandboxes: sandboxRunners,
  routines: routineRunners,
  actions: actionRunners,
  platform: platformRunners,
  agents: agentRunners,
  parse: parseRunners,
});

// ---------------------------------------------------------------------------------------------------------------
// A ToolIO over plain fetch: what a server without the SDK uses (the edge's /mcp: its sub-request function as
// `fetch`, the API host as `baseUrl`, the caller's Authorization header). One attempt per request, no retries.

export interface HttpIOOptions {
  /** Sends a request (the edge passes its sub-request dispatcher). */
  fetch: (req: Request) => Promise<Response>;
  /** `https://api.b3iq.org`, a node URL, or a test server. */
  baseUrl: string;
  /** Sent on every API request: `authorization`, `traceparent`. */
  headers?: Record<string, string>;
  /** Fetches artifact URLs (another host); defaults to the global fetch. */
  fetchArtifact?: (url: string, init: { signal?: AbortSignal }) => Promise<Response>;
  /** A fresh Idempotency-Key for operations that take one; defaults to crypto.randomUUID(). */
  idempotencyKey?: () => string;
}

/** The parsed `data` of each event in a finished `text/event-stream` body (comments and non-JSON data skipped). */
export function sseEvents(body: string): unknown[] {
  const out: unknown[] = [];
  for (const block of body.replace(/\r\n?/g, "\n").split(/\n\n+/)) {
    const data = block
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      out.push(JSON.parse(data));
    } catch {
      // not JSON: skipped
    }
  }
  return out;
}

export function httpIO(opts: HttpIOOptions): ToolIO {
  const base = opts.baseUrl.replace(/\/+$/, "");
  return {
    async request(req, signal) {
      const qs = new URLSearchParams(req.query).toString();
      const headers = new Headers(opts.headers ?? {});
      headers.set(
        "accept",
        req.accept === "bytes"
          ? "application/octet-stream"
          : req.accept === "events"
            ? "text/event-stream"
            : "application/json",
      );
      let body: RequestInit["body"] | undefined;
      if (req.bodyKind === "json") {
        headers.set("content-type", "application/json");
        body = JSON.stringify(req.body);
      } else if (req.bodyKind === "raw") {
        headers.set("content-type", "application/octet-stream");
        body = req.body as Uint8Array;
      }
      if (MCP_OPERATIONS[req.operationId]?.idempotent && !headers.has("idempotency-key")) {
        headers.set("idempotency-key", (opts.idempotencyKey ?? (() => crypto.randomUUID()))());
      }
      const res = await opts.fetch(
        new Request(`${base}${req.path}${qs ? `?${qs}` : ""}`, {
          method: req.method,
          headers,
          ...(body !== undefined ? { body } : {}),
          ...(signal ? { signal } : {}),
        }),
      );
      const rid = res.headers.get("x-request-id");
      if (res.status >= 400) {
        const t = await res.text();
        let parsed: unknown = t;
        try {
          parsed = t ? JSON.parse(t) : null;
        } catch {
          // not JSON: keep the text
        }
        throw toolError(res.status, parsed, rid);
      }
      if (req.accept === "bytes") return new Uint8Array(await res.arrayBuffer());
      if (req.accept === "events") return sseEvents(await res.text());
      const t = await res.text();
      if (!t) return null;
      try {
        return JSON.parse(t);
      } catch {
        return t;
      }
    },
    async fetchBytes(url, signal) {
      const f = opts.fetchArtifact ?? ((u: string, init: { signal?: AbortSignal }) => fetch(u, init));
      const res = await f(url, signal ? { signal } : {}).catch(() => undefined);
      if (!res?.ok) return undefined;
      return {
        bytes: new Uint8Array(await res.arrayBuffer()),
        contentType: res.headers.get("content-type") ?? undefined,
      };
    },
  };
}

/** Runs a routine tool: the arguments are the run's input; the result is routine_run's. */
export async function runRoutineTool(
  t: RoutineTool,
  args: Obj,
  io: ToolIO,
  ctx: ToolContext = {},
): Promise<ToolResult> {
  return runTool("routine_run", { routine: t.routine, input: args, wait_s: 50 }, io, ctx);
}
