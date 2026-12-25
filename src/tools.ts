// The stdio server's tools: the shared table (src/table.ts, the same tools the edge's /mcp serves) run through the
// TypeScript SDK, so each request gets the SDK's routing (node socket, sandbox URL or the edge), retries,
// idempotency keys, timeouts and typed errors. Pack actions can be added as direct tools.

import {
  actionsOps,
  agentsOps,
  type B3OS,
  B3OSError,
  datasetsOps,
  imagesOps,
  inferOps,
  keysOps,
  limitsOps,
  listenersOps,
  orgsOps,
  parseOps,
  projectsOps,
  renderOps,
  requestsOps,
  routinesOps,
  sandboxesOps,
  scoresOps,
  usageOps,
  vaultOps,
  visionOps,
  webhooksOps,
  workspacesOps,
} from "@b3iq/sdk";
import type { Op } from "@b3iq/sdk/core";
import {
  type ContentBlock,
  errorResult,
  fromBase64,
  type JobLike,
  type JsonSchemaObject,
  MCP_OPERATIONS,
  MCP_TOOLS,
  type McpTableTool,
  type PackTool,
  packToolFromDescription,
  previewFlags,
  type RoutineTool,
  routineToolFromDefinition,
  runPackTool,
  runRoutineTool,
  runTool,
  selectTools,
  type ToolAnnotations,
  type ToolContext,
  type ToolIO,
  type ToolRequest,
  type ToolResult,
  toBase64,
  toolsFor,
} from "./table.ts";

export { compactSchema, detailFor } from "./compact.ts";

export type { ContentBlock, JsonSchemaObject, McpTableTool, ToolAnnotations, ToolContext, ToolResult };
export { errorResult, fromBase64, MCP_TOOLS, previewFlags, selectTools, toBase64 };

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchemaObject;
  /** Short text per argument for the compact tools/list (compact.ts); a pack action or a routine has none. */
  briefs?: Readonly<Record<string, string>>;
  annotations: ToolAnnotations;
  /** Where a tool beside the table comes from: a pack action (its ref) or a published routine (its name). */
  source?: { kind: "action"; ref: string } | { kind: "routine"; name: string };
  /** tools/list `_meta`: Claude Code's `anthropic/maxResultSizeChars` and `anthropic/requiresUserInteraction` (PD6). */
  meta?: Readonly<Record<string, unknown>>;
  call(b3: B3OS, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export const OPS: ReadonlyMap<string, Op> = new Map(
  [
    actionsOps,
    agentsOps,
    datasetsOps,
    imagesOps,
    inferOps,
    keysOps,
    limitsOps,
    listenersOps,
    orgsOps,
    parseOps,
    projectsOps,
    renderOps,
    requestsOps,
    routinesOps,
    sandboxesOps,
    scoresOps,
    usageOps,
    vaultOps,
    visionOps,
    webhooksOps,
    workspacesOps,
  ].flatMap((ns) => Object.values(ns as Record<string, Op>).map((op) => [op.id, op] as const)),
);

/**
 * The API operations a machine forwards for a sandbox's own credential (`node_forward: sandbox`).
 */
export const NODE_FORWARD: ReadonlySet<string> = new Set(["platformDeployFromSandbox"]);

/** The table's requests through the SDK: by operationId, so routing, retries and idempotency are the SDK's. */
export function sdkIO(b3: B3OS, traceparent?: string): ToolIO {
  // A message's `_meta.traceparent`: every request of the call carries it, as the caller's span.
  const t = traceparent ? { traceparent } : {};
  const io: ToolIO = {
    async request(req: ToolRequest, signal?: AbortSignal): Promise<unknown> {
      const op = OPS.get(req.operationId);
      const bytes = req.accept === "bytes";
      // The SDK's create: after a lost answer it looks the sandbox up by its metadata tag instead of creating a
      // second one (look before retrying).
      if (req.operationId === "sandboxesCreateSandbox" && req.bodyKind === "json") {
        return b3.sandboxes.createSandbox(req.body as Parameters<B3OS["sandboxes"]["createSandbox"]>[0], {
          signal,
          ...t,
        });
      }
      if (req.accept === "events" && op) {
        const events: unknown[] = [];
        for await (const ev of b3._stream<unknown>(op, { path: req.pathValues, query: req.query }, { signal, ...t }))
          events.push(ev);
        return events;
      }
      if (!op) {
        // An operation no SDK namespace wraps (the trace route, the model call log): by path, to the edge when the
        // edge serves it (platformGetTrace), else where the SDK sends node operations. An edge operation code in a
        // sandbox may call with the sandbox's own credential (x-b3os-node-forward) goes to the node when this client
        // holds no key: the node forwards it.
        const forward = NODE_FORWARD.has(req.operationId) && !b3.apiKey && b3.routes.sandboxId !== null;
        // A raw request takes no Idempotency-Key from the SDK, so one that takes a key (the table's `idempotent`) gets
        // one here, as httpIO sends it. It is made once per call and the SDK sends it on every retry, so a retry after
        // the machine's node_unavailable, which can come after the edge did the work, gets the first answer, not a second run.
        const idem = MCP_OPERATIONS[req.operationId]?.idempotent === true && req.method !== "GET";
        return b3.request(
          {
            method: req.method as Op["method"],
            path: req.path,
            ...(req.servedBy === "edge" && !forward ? { edge: true } : {}),
            query: req.query,
            ...(req.bodyKind === "none" ? {} : { body: req.body }),
            ...(req.bodyKind === "raw" ? { bodyType: "bytes" as const } : {}),
          },
          { signal, ...t, ...(idem ? { idempotencyKey: crypto.randomUUID() } : {}) },
        );
      }
      return b3._call(
        op,
        {
          path: req.pathValues,
          query: req.query,
          ...(req.bodyKind === "none" ? {} : { body: req.body }),
          ...(req.bodyKind === "raw" ? { bodyType: "bytes" as const } : {}),
        },
        { signal, ...t },
        bytes ? "application/octet-stream" : "application/json",
        bytes ? "bytes" : "auto",
      );
    },
    async fetchBytes(url: string, signal?: AbortSignal) {
      // render.fetchArtifact reads an artifact from the node's own route when this client reaches the node, so a
      // same-host server never pulls the image back over the node's uplink through usercontent.
      const got = await b3.render.fetchArtifact(url, signal ? { signal, ...t } : t).catch(() => undefined);
      return got && { bytes: got.bytes, contentType: got.contentType ?? undefined };
    },
    async waitJob(job: JobLike, timeoutMs: number, signal: AbortSignal | undefined, onProgress) {
      try {
        return (await b3.jobs.wait<JobLike & { object: string }>(job as JobLike & { object: string }, {
          timeoutMs,
          signal,
          ...t,
          throwOnFailure: false,
          onEvent: (ev) => {
            const p = (ev as { progress?: { completed?: number; total?: number | null } }).progress;
            if (p && typeof p.completed === "number") onProgress?.(p.completed, p.total ?? undefined);
          },
        })) as JobLike;
      } catch (e) {
        if (e instanceof B3OSError && e.code === "timeout")
          return (await b3.jobs.get<JobLike & { object: string }>(job.id, { signal, ...t })) as JobLike;
        throw e;
      }
    },
  };
  return io;
}

const ioCache = new WeakMap<B3OS, ToolIO>();
function ioFor(b3: B3OS, ctx?: ToolContext): ToolIO {
  if (ctx?.traceparent) return sdkIO(b3, ctx.traceparent);
  let io = ioCache.get(b3);
  if (!io) {
    io = sdkIO(b3);
    ioCache.set(b3, io);
  }
  return io;
}

function tableTool(t: McpTableTool): ToolDef {
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    ...(t.briefs ? { briefs: t.briefs } : {}),
    annotations: t.annotations,
    ...(t.meta ? { meta: t.meta } : {}),
    call: (b3, args, ctx) => runTool(t, args, ioFor(b3, ctx), ctx),
  };
}

/**
 * The tools for these toolsets (`core` always, plus e.g. `routines`, `infer`; `all` for every one). Preview tools
 * are left out unless their flag is in `flags` (the flags on for the caller's organization; selectTools).
 */
export function tableTools(toolsets: readonly string[] = [], flags: readonly string[] = []): ToolDef[] {
  return toolsFor(toolsets, flags).map(tableTool);
}

/** Servable tools for table rows a caller already selected (selectTools over MCP_TOOLS, or a test table). */
export function tableToolDefs(tools: readonly McpTableTool[]): ToolDef[] {
  return tools.map(tableTool);
}

/** The core tool set, in a fixed order (deterministic tools/list for prompt caching); no preview tools. */
export const coreTools: readonly ToolDef[] = tableTools();

/** Which of a pack's tools to serve (`?effects=` and `?actions=` on /mcp, `--effects` and `--actions` on stdio). */
export interface PackToolFilter {
  /** The most a served tool may do: `read` serves `pure` and `read` actions only. */
  effects?: "pure" | "read" | "write" | "irreversible";
  /**
   * Action keys to serve. `io.b3os/github/create-issue` or `github/create-issue` names one pack's action; a bare
   * key (`create-issue`) applies to every requested pack. A pack with no entry serves all its actions.
   */
  actions?: readonly string[];
}

export interface PackToolsResult {
  tools: ToolDef[];
  /** One line per requested pack that serves no tools: not in the catalog, or its tool list failed. */
  warnings: string[];
  /** The requested packs those lines are about, as asked for. */
  unresolved: string[];
  /** How long the lists may be cached: the smallest `ttlMs` the node gave (300 s when none answered). */
  ttlMs: number;
}

/** The node's default tool-list lifetime. */
export const PACK_TOOLS_TTL_MS = 300_000;

function keysFor(id: string, short: string, actions: readonly string[] | undefined): string[] | undefined {
  if (!actions?.length) return undefined;
  const keys: string[] = [];
  for (const a of actions) {
    const i = a.lastIndexOf("/");
    if (i < 0) keys.push(a);
    else if (a.slice(0, i) === id || a.slice(0, i) === short || a.slice(0, i) === id.split("/")[1])
      keys.push(a.slice(i + 1));
  }
  return keys.length ? [...new Set(keys)] : undefined;
}

function problemText(e: unknown): string {
  if (e instanceof B3OSError) return `${e.code}: ${e.message}`;
  return e instanceof Error ? e.message : String(e);
}

/**
 * The given packs' tools (`github`, or `io.b3os/github`), from one `GET /v1/actions/packs/{ns}/{name}/tools` per
 * pack, all packs at once, named by the registry's `mcp_name` (R-actions-triggers-8). A pack that is not in the
 * catalog, or whose list fails, serves nothing and gets a warning line instead of disappearing silently.
 */
export async function loadPackTools(
  b3: B3OS,
  packs: readonly string[],
  filter: PackToolFilter = {},
): Promise<PackToolsResult> {
  const lists = await Promise.all(
    packs.map(async (want) => {
      try {
        const id = want.includes("/") ? want : await resolvePack(b3, want);
        if (!id) return { want, error: "not in the catalog (actions_search finds packs by name)" };
        const [ns, name] = id.split("/") as [string, string];
        const keys = keysFor(id, want, filter.actions);
        const list = await b3.actions.getPackTools(ns, name, {
          ...(filter.effects ? { effects: filter.effects } : {}),
          ...(keys ? { actions: keys.join(",") } : {}),
        });
        return { want, list };
      } catch (e) {
        return { want, error: problemText(e) };
      }
    }),
  );
  const out: PackToolsResult = { tools: [], warnings: [], unresolved: [], ttlMs: PACK_TOOLS_TTL_MS };
  let ttl: number | undefined;
  for (const l of lists) {
    if ("error" in l) {
      out.unresolved.push(l.want);
      out.warnings.push(`pack ${l.want} serves no tools: ${l.error}`);
      continue;
    }
    if (typeof l.list.ttlMs === "number" && l.list.ttlMs > 0) ttl = Math.min(ttl ?? l.list.ttlMs, l.list.ttlMs);
    for (const t of l.list.tools) {
      out.tools.push(
        fromPackTool(
          {
            name: t.name,
            title: t.title,
            description: t.description,
            inputSchema: t.inputSchema as JsonSchemaObject,
            annotations: { title: t.title, ...(t.annotations ?? {}) },
            ref: t.ref,
          },
          t.effects,
        ),
      );
    }
  }
  if (ttl !== undefined) out.ttlMs = ttl;
  return out;
}

/** One tool per action of the given packs; `loadPackTools` also says which packs served nothing. */
export async function packTools(b3: B3OS, packs: readonly string[], filter?: PackToolFilter): Promise<ToolDef[]> {
  return (await loadPackTools(b3, packs, filter)).tools;
}

async function resolvePack(b3: B3OS, short: string): Promise<string | undefined> {
  for await (const p of b3.actions.listPacks({ q: short, limit: 100 })) {
    if (p.id === short || p.id.endsWith(`/${short}`)) return p.id;
  }
  return undefined;
}

function fromPackTool(t: PackTool, effects?: string): ToolDef {
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: t.annotations as ToolAnnotations,
    // Claude Code asks the user before a tool with this key runs: every direct pack tool whose effect class is
    // irreversible (a payment, a sent message, a deletion; PD6).
    ...(effects === "irreversible" ? { meta: { "anthropic/requiresUserInteraction": true } } : {}),
    source: { kind: "action", ref: t.ref },
    call: (b3, args, ctx) => runPackTool(t, args, ioFor(b3, ctx), ctx),
  };
}

const ROUTINE_TOOLS_CONCURRENCY = 8;

/** `fn` over `items` with at most `limit` running at once, results in input order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function routineToTool(b3: B3OS, r: Record<string, unknown>): Promise<ToolDef | undefined> {
  const v = r.version as { number?: number } | undefined;
  if (typeof r.name !== "string" || typeof v?.number !== "number") return undefined;
  const ver = await b3.routines.getVersion(r.name, String(v.number)).catch(() => undefined);
  const t = ver && routineToolFromDefinition(r, ver as unknown as Record<string, unknown>);
  return t ? fromRoutineTool(t) : undefined;
}

/**
 * One tool per published, active routine of the project: `names` lists routine names (or ids), or is `["all"]`.
 * A routine that cannot be read is skipped.
 */
export async function routineTools(b3: B3OS, names: readonly string[]): Promise<ToolDef[]> {
  const wanted = names.includes("all") ? undefined : names;
  if (wanted) {
    const built = await mapLimit(wanted, ROUTINE_TOOLS_CONCURRENCY, async (n) => {
      const r = await b3.routines.getRoutine(n).catch(() => undefined);
      return r ? routineToTool(b3, r as unknown as Record<string, unknown>) : undefined;
    });
    return built.filter((t): t is ToolDef => t !== undefined);
  }
  const routines: Array<Record<string, unknown>> = [];
  for await (const r of b3.routines.listRoutines({ limit: 100 }))
    routines.push(r as unknown as Record<string, unknown>);
  const built = await mapLimit(routines, ROUTINE_TOOLS_CONCURRENCY, (r) => routineToTool(b3, r));
  return built.filter((t): t is ToolDef => t !== undefined);
}

function fromRoutineTool(t: RoutineTool): ToolDef {
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: t.annotations as ToolAnnotations,
    source: { kind: "routine", name: t.routine },
    call: (b3, args, ctx) => runRoutineTool(t, args, ioFor(b3, ctx), ctx),
  };
}

/** A pack action's description (`GET /v1/actions/describe`) as a direct tool. */
export function actionTool(d: Parameters<typeof packToolFromDescription>[0]): ToolDef {
  const t = packToolFromDescription(d);
  if (!t) throw new B3OSError({ code: "invalid_response", status: null, detail: "the action has no MCP definition" });
  return fromPackTool(t);
}

/**
 * Fallback MCP tool for clients without native URL-mode elicitation: polls an Express Payment
 * Hand-Off (`GET /v1/billing/handoffs/:token?wait_s=...`) so an agent can wait for human approval and auto-resume.
 */
export function createCheckPaymentHandoffTool(opts: { billingBaseUrl?: string } = {}): ToolDef {
  return {
    name: "b3iq_check_payment_handoff",
    title: "Check payment hand-off status",
    description:
      "Poll an Express Payment Hand-Off token (pay_hnd_...) created after a 402 error to see whether the human completed payment or raised the key spend cap so work can resume.",
    inputSchema: {
      type: "object",
      properties: {
        token: { type: "string", description: "The pay_hnd_... token from the 402 recovery payload." },
        wait_s: {
          type: "integer",
          minimum: 0,
          maximum: 50,
          description: "Optional long-poll wait in seconds (0-50, default 10).",
        },
      },
      required: ["token"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async call(b3, args, ctx) {
      const token = typeof args.token === "string" ? args.token.trim() : "";
      if (!token.startsWith("pay_hnd_")) {
        return errorResult({ code: "invalid_request", status: 400, detail: "token must start with pay_hnd_" });
      }
      const waitS =
        typeof args.wait_s === "number" && Number.isFinite(args.wait_s)
          ? Math.max(0, Math.min(50, Math.floor(args.wait_s)))
          : 10;
      const base = (opts.billingBaseUrl ?? "https://control-plane.b3iq.org").replace(/\/+$/, "");
      const res = await fetch(`${base}/v1/billing/handoffs/${encodeURIComponent(token)}?wait_s=${waitS}`, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: ctx.signal,
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        return errorResult({
          code: typeof body.code === "string" ? body.code : "handoff_lookup_failed",
          status: res.status,
          detail: typeof body.detail === "string" ? body.detail : `HTTP ${res.status}`,
        });
      }
      const status = String(body.status ?? "unknown");
      return {
        content: [
          {
            type: "text",
            text:
              status === "completed"
                ? `Payment hand-off completed (${String(body.action ?? "topup")}). You may retry your blocked tool call now.`
                : `Payment hand-off status: ${status}${body.expires_at ? ` (expires ${String(body.expires_at)})` : ""}.`,
          },
        ],
        structuredContent: body,
      };
    },
  };
}
