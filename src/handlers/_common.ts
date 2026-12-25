// Shared helpers of the MCP tool runtime: the types a server and a handler exchange,
// errors, text shaping, request building, job waiting and base64. src/table.ts and every src/handlers/<product>.ts
// import them from here, so the handlers never import table.ts (no import cycle). Only what table.ts re-exports is
// public (`@b3iq/mcp/table`); the rest is internal to the package.

import { MCP_OPERATIONS } from "../table.gen.ts";
import type { McpTableOperation, McpTableTool } from "../table-types.ts";

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource_link"; uri: string; name: string; mimeType?: string; description?: string };

export interface ToolResult {
  content: ContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  /** Optional MCP `_meta` entries preserved on the outgoing JSON-RPC result (e.g. `b3iq.org/billing`, `org.b3iq/credits`, `org.b3iq/recovery`). */
  _meta?: Record<string, unknown>;
}

export interface ToolContext {
  signal?: AbortSignal;
  /** The message's `_meta.traceparent` (MCP 2026-07-28, SEP-414): the tool's API requests join that trace. */
  traceparent?: string;
  /** Reports progress on long tools (MCP notifications/progress when the client sent a progressToken). */
  progress?: (completed: number, total?: number, message?: string) => void;
  /**
   * Saves bytes to a local file and says where (render_screenshot's save_to). Only a server on the user's machine
   * has it (the stdio server, src/stdio.ts); a tool given save_to without it refuses.
   */
  saveFile?: (path: string, bytes: Uint8Array) => Promise<{ saved_to: string; bytes: number }>;
  /**
   * Whether this server lists a tool to the caller (the core set, the toolsets and the flags of the caller's
   * organization, and `?tools=`). A tool names another in its answer only when the caller can call it: vision_scrape
   * points a PDF to parse_document only where parse_document is listed. Absent: no other tool is named.
   */
  listed?: (name: string) => boolean;
  /**
   * Whether the caller can use Parse, for a server that lists parse_document to every key (the stdio server, which
   * lists without its key's scopes): its scopes grant parse:run and `GET /v1/parse/formats` does not answer 404,
   * checked once per process (McpServer.parseUsable). Resolves false at once when `signal` aborts. The hosted server lists the tool by
   * the key's scopes and the organization's parse.api, and leaves this out.
   */
  parseUsable?: (signal?: AbortSignal) => Promise<boolean>;
}

/** One API request a tool makes. `path` is built and encoded; `pathValues` are the raw values in template order. */
export interface ToolRequest {
  operationId: string;
  method: string;
  /** The path template (`/v1/sandboxes/{sandbox_id}/exec`). */
  template: string;
  pathValues: readonly string[];
  path: string;
  query: Record<string, string>;
  /** `json`: `body` is a JSON value; `raw`: `body` is the bytes to send; `none`: no body. */
  bodyKind: "none" | "json" | "raw";
  body?: unknown;
  /**
   * `bytes` for operations that answer with a file (`sandboxesReadFile` without `list`); `events` for an event
   * stream read to its end (`sandboxesStreamLogs` with `follow=false`): the answer is the array of its events'
   * parsed `data`.
   */
  accept: "json" | "bytes" | "events";
  /** `x-b3os-scope` and `x-b3os-served-by` of the operation (the edge routes and filters by them). */
  scope: string;
  servedBy: string;
}

export interface JobLike {
  id: string;
  object?: string;
  status: string;
  progress?: { completed?: number; total?: number | null } | null;
  [k: string]: unknown;
}

/** How a server sends the tools' API requests, as the caller. */
export interface ToolIO {
  /**
   * Sends one request and resolves with the parsed answer (the JSON value, a `Uint8Array` when `accept` is
   * `bytes`, the array of events when it is `events`). Rejects on an API error with an object carrying `code`, `status`, `detail` (and `errors`,
   * `requestId`): a `B3OSError`, or `toolError(status, problemBody)`.
   */
  request(req: ToolRequest, signal?: AbortSignal): Promise<unknown>;
  /** Fetches a signed artifact URL (the screenshot image). Optional: without it the tool returns the URL only. */
  fetchBytes?(url: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; contentType?: string } | undefined>;
  /**
   * Follows a job until it finishes or `timeoutMs` passes and returns its latest state (the SDK follows the job's
   * event stream and reports progress). Optional: without it the tool asks the API to wait (`?wait=`) on a create
   * and polls the job on a continuation.
   */
  waitJob?(
    job: JobLike,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    onProgress?: (completed: number, total?: number) => void,
  ): Promise<JobLike>;
}

/** An API error from a server's own request code, in the shape `errorResult` reads. */
export class ToolCallError extends Error {
  readonly code: string;
  readonly status: number | null;
  readonly detail: string;
  readonly requestId: string | null;
  readonly errors: ReadonlyArray<{ pointer: string; detail: string }>;
  constructor(init: {
    code: string;
    status?: number | null;
    detail?: string;
    requestId?: string | null;
    errors?: ReadonlyArray<{ pointer: string; detail: string }>;
  }) {
    const items = (init.errors ?? []).map((e) => `${e.pointer} ${e.detail}`).join("; ");
    super(`${init.code}: ${init.detail ?? init.code}${items ? ` (${items})` : ""}`);
    this.name = "ToolCallError";
    this.code = init.code;
    this.status = init.status ?? null;
    this.detail = init.detail ?? init.code;
    this.requestId = init.requestId ?? null;
    this.errors = init.errors ?? [];
  }
}

/** A ToolCallError from an HTTP status and an RFC 9457 problem body (or any body, for non-B3OS answers). */
export function toolError(status: number, body: unknown, requestId?: string | null): ToolCallError {
  const p = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const code = typeof p.code === "string" ? p.code : status >= 500 ? "internal" : "invalid_request";
  const detail =
    typeof p.detail === "string" ? p.detail : typeof body === "string" && body ? body.slice(0, 500) : `HTTP ${status}`;
  const items = Array.isArray(p.errors)
    ? (p.errors as Array<Record<string, unknown>>).map((e) => ({
        pointer: String(e.pointer ?? e.path ?? ""),
        detail: String(e.detail ?? e.message ?? ""),
      }))
    : [];
  return new ToolCallError({
    code,
    status,
    detail,
    requestId: requestId ?? (typeof p.instance === "string" ? p.instance : null),
    errors: items,
  });
}

export function invalid(detail: string, pointer?: string): ToolCallError {
  return new ToolCallError({
    code: "invalid_request",
    status: 400,
    detail,
    errors: pointer ? [{ pointer, detail }] : [],
  });
}

export const MAX_TEXT = 100_000;

export function clip(text: string, max = MAX_TEXT): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n\n[truncated: ${text.length - max} more characters]`;
}

export function text(t: string, structured?: unknown): ToolResult {
  const r: ToolResult = { content: [{ type: "text", text: t }] };
  if (structured && typeof structured === "object" && !Array.isArray(structured)) {
    r.structuredContent = structured as Record<string, unknown>;
  }
  return r;
}

/** Model-facing JSON: compact (indentation costs tokens on every later model call that re-reads the result). */
export function json(v: unknown): string {
  return JSON.stringify(v ?? null);
}

/**
 * The page facts render's and vision's answers share, as
 * the lines a tool's text leads with, under the API's own field names: `status_code 404 · page_state error (status)`,
 * then one `warning: ...` line per warning. Empty for a clean page (a 2xx status, `page_state` ok or absent, no
 * warnings), so a clean page costs no tokens; once something is wrong, the status and the state are both named.
 */
export function pageReport(answer: unknown): string {
  if (!isObj(answer)) return "";
  const status = typeof answer.status_code === "number" ? answer.status_code : undefined;
  const ps = isObj(answer.page_state) && typeof answer.page_state.state === "string" ? answer.page_state : undefined;
  const warnings = (Array.isArray(answer.warnings) ? answer.warnings : [])
    .filter((w): w is string => typeof w === "string" && !!w.trim())
    .map((w) => `warning: ${w.trim()}`);
  const bad = (status !== undefined && (status < 200 || status > 299)) || (ps && ps.state !== "ok");
  if (!bad && !warnings.length) return "";
  const head: string[] = [];
  if (status !== undefined) head.push(`status_code ${status}`);
  if (ps) head.push(`page_state ${ps.state}${typeof ps.signal === "string" && ps.signal ? ` (${ps.signal})` : ""}`);
  return [...(head.length ? [head.join(" · ")] : []), ...warnings].join("\n");
}

/**
 * The image block of a screenshot in vision's `ScreenshotData` shape (`format`, `width`, `height`,
 * `data_base64`; a desktop's screenshot has it too), or none when the value is not one.
 */
export function screenshotBlock(shot: unknown): ContentBlock | undefined {
  if (!isObj(shot) || typeof shot.data_base64 !== "string" || !shot.data_base64) return undefined;
  const format = typeof shot.format === "string" ? shot.format : "";
  if (!["jpeg", "png", "webp"].includes(format)) return undefined;
  return { type: "image", data: shot.data_base64, mimeType: `image/${format}` };
}

/** At most `max` characters, cut after a sentence when one ends past a third of the way. */
export function sentence(t: string, max: number): string {
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const stop = cut.lastIndexOf(". ");
  return stop > max / 3 ? cut.slice(0, stop + 1) : `${cut.slice(0, max - 3).trimEnd()}...`;
}

// The read tools' line format (traces, the request log, kept model calls, routine runs): a duration, a
// time, a count and a short string the same way in every answer.

/** `48.9 ms`, `1.20 s`; "" when the value is not a number. */
export const ms = (v: unknown): string =>
  typeof v === "number" && Number.isFinite(v)
    ? v >= 1000
      ? `${(v / 1000).toFixed(2)} s`
      : `${+v.toPrecision(3)} ms`
    : "";

/** An RFC 3339 time without its fraction (`2026-11-16T23:01:02Z`); "" when it is not a string. */
export const when = (v: unknown): string => (typeof v === "string" ? v.replace(/\.\d+(?=Z$)/, "") : "");

/** An integer with thousands separators (`9,120`), the same in every runtime. */
export const int = (n: number): string => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** At most `max` characters on one line, `...` marking a cut; "" for a non-string. */
export function short(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  const t = v.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 3).trimEnd()}...`;
}

/** The `data` of a list envelope (`{object: "list", data, next_cursor}`), objects only. */
export const listOf = (page: unknown): Obj[] =>
  isObj(page) && Array.isArray(page.data) ? page.data.filter(isObj) : [];

/** The list envelope's `next_cursor`, when there is a next page. */
export const nextCursor = (page: unknown): string | undefined =>
  isObj(page) && typeof page.next_cursor === "string" && page.next_cursor ? page.next_cursor : undefined;

/** A whole-number argument clamped to [min, max], or `dflt` when it is absent. */
export function intArg(args: Obj, k: string, dflt: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.trunc(numArg(args, k, dflt))));
}

/** A JSON Schema without UI-only `x-` keys, for a model to fill. */
export function forModel(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(forModel);
  if (!isObj(v)) return v;
  const out: Obj = {};
  for (const [k, x] of Object.entries(v)) if (!k.startsWith("x-")) out[k] = forModel(x);
  return out;
}

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

const PAYMENT_ERROR_CODES = new Set([
  "credits_exhausted",
  "spend_cap_exceeded",
  "payment_required",
  "cash_balance_required_for_excluded_meter",
  "per_run_budget_exceeded",
]);

function billingRecoveryFor(code: string, status: number | null): Record<string, unknown> | null {
  if (status !== 402 && !PAYMENT_ERROR_CODES.has(code)) return null;
  const action =
    code === "spend_cap_exceeded"
      ? "raise_key_cap"
      : code === "per_run_budget_exceeded"
        ? "raise_per_run_budget"
        : "top_up";
  return {
    code,
    status: status ?? 402,
    action,
    billing_url: "https://b3iq.org/dashboard/platform/billing",
    keys_url: "https://b3iq.org/dashboard/keys",
    retryable_after_action: true,
  };
}
/** A failed call as an MCP tool error the model can read and correct (never a protocol error). */
export function errorResult(e: unknown): ToolResult {
  const err = e as {
    code?: unknown;
    status?: unknown;
    detail?: unknown;
    requestId?: unknown;
    errors?: unknown;
    problem?: unknown;
    recovery?: unknown;
    message?: unknown;
  };
  if (err && typeof err.code === "string" && typeof err.detail === "string") {
    const items = Array.isArray(err.errors) ? (err.errors as Array<{ pointer: string; detail: string }>) : [];
    const rawRecovery =
      isObj(err.problem) && isObj(err.problem.recovery)
        ? (err.problem.recovery as Record<string, unknown>)
        : isObj(err.recovery) && isObj((err.recovery as Record<string, unknown>).raw)
          ? ((err.recovery as Record<string, unknown>).raw as Record<string, unknown>)
          : isObj(err.recovery)
            ? (err.recovery as Record<string, unknown>)
            : null;
    const isPayment = err.status === 402 || PAYMENT_ERROR_CODES.has(err.code);
    const lines = [`${err.code}: ${err.detail}`];
    for (const it of items) lines.push(`  ${it.pointer}: ${it.detail}`);
    if (isPayment && rawRecovery) {
      const link =
        (typeof rawRecovery.pay_url === "string" && rawRecovery.pay_url) ||
        (typeof rawRecovery.topup_url === "string" && rawRecovery.topup_url);
      if (link) lines.push(`Pay or approve here: ${link}`);
      if (typeof rawRecovery.x402_endpoint === "string") {
        lines.push(`Autonomous x402 refill endpoint: ${rawRecovery.x402_endpoint}`);
      }
    }
    if (typeof err.requestId === "string" && err.requestId) lines.push(`(request ${err.requestId})`);
    const status = typeof err.status === "number" ? err.status : null;
    const fallbackRecovery = billingRecoveryFor(err.code, status);
    const effectiveRecovery = rawRecovery ?? fallbackRecovery;
    const errorObj: Record<string, unknown> = {
      code: err.code,
      status,
      detail: err.detail,
      request_id: typeof err.requestId === "string" ? err.requestId : null,
      errors: items,
      ...(effectiveRecovery ? { recovery: effectiveRecovery } : {}),
    };
    const meta: Record<string, unknown> | undefined =
      isPayment || fallbackRecovery
        ? {
            ...(effectiveRecovery ? { "b3iq.org/billing": effectiveRecovery } : {}),
            ...(isPayment ? { "org.b3iq/credits": "exhausted" } : {}),
            ...(rawRecovery ? { "org.b3iq/recovery": rawRecovery } : {}),
          }
        : undefined;
    return {
      isError: true,
      content: [{ type: "text", text: lines.join("\n") }],
      structuredContent: { error: errorObj },
      ...(meta ? { _meta: meta } : {}),
    };
  }
  const msg = typeof err?.message === "string" ? err.message : String(e);
  return { isError: true, content: [{ type: "text", text: `error: ${msg}` }] };
}

// ---------------------------------------------------------------------------------------------------------------
// Requests

export function op(id: string): McpTableOperation {
  const o = MCP_OPERATIONS[id];
  if (!o) throw new Error(`the MCP table has no operation ${id}`);
  return o;
}

/** Encodes one path value; `.` and `..` would move the request to another operation, so they are refused. */
export function segment(name: string, v: unknown): string {
  if (typeof v !== "string" && typeof v !== "number") throw invalid(`${name} is required`, `/${name}`);
  const s = String(v);
  if (!s) throw invalid(`${name} is required`, `/${name}`);
  if (s === "." || s === "..") throw invalid(`${name} cannot be "${s}"`, `/${name}`);
  return encodeURIComponent(s);
}

/** A request to any table operation from path values, a query and a body. */
export function requestFor(
  operationId: string,
  pathValues: readonly unknown[],
  extra: {
    query?: Record<string, unknown>;
    body?: unknown;
    bodyKind?: ToolRequest["bodyKind"];
    accept?: ToolRequest["accept"];
  } = {},
): ToolRequest {
  const o = op(operationId);
  if (pathValues.length !== o.pathParams.length)
    throw new Error(`${operationId} takes ${o.pathParams.length} path values`);
  let path = o.path;
  o.pathParams.forEach((name, i) => {
    path = path.replace(`{${name}}`, segment(name, pathValues[i]));
  });
  const query: Record<string, string> = {};
  for (const [k, v] of Object.entries(extra.query ?? {})) {
    if (v === undefined || v === null) continue;
    query[k] = typeof v === "string" ? v : typeof v === "boolean" ? (v ? "true" : "false") : JSON.stringify(v);
  }
  const bodyKind = extra.bodyKind ?? (extra.body === undefined ? "none" : "json");
  return {
    operationId,
    method: o.method,
    template: o.path,
    pathValues: pathValues.map(String),
    path,
    query,
    bodyKind,
    ...(bodyKind === "none" ? {} : { body: extra.body }),
    accept: extra.accept ?? "json",
    scope: o.scope,
    servedBy: o.servedBy,
  };
}

/** The tool's own operation request from its arguments (no tool-only arguments, defaults applied). */
export function buildRequest(tool: McpTableTool, args: Obj, wait?: number): ToolRequest {
  const pathValues = tool.pathParams.map((p) => args[p]);
  const query: Record<string, unknown> = { ...tool.queryDefaults };
  for (const q of tool.queryParams) {
    if (q.from) {
      if (q.name === "wait" && wait !== undefined) query.wait = wait;
      continue;
    }
    const v = args[q.name];
    if (v === undefined || v === null) continue;
    query[q.name] = q.encode === "01" ? (v ? 1 : 0) : v;
  }
  if (tool.body === "raw") {
    const content = typeof args.content === "string" ? args.content : "";
    const bytes = args.encoding === "base64" ? fromBase64(content) : new TextEncoder().encode(content);
    return requestFor(tool.operationId, pathValues, { query, body: bytes, bodyKind: "raw" });
  }
  let body: Obj | undefined;
  if (tool.body === "json") {
    body = {};
    for (const f of tool.bodyFields) if (args[f] !== undefined && args[f] !== null) body[f] = args[f];
    for (const [k, v] of Object.entries(tool.bodyDefaults)) if (body[k] === undefined) body[k] = v;
  }
  return requestFor(tool.operationId, pathValues, body === undefined ? { query } : { query, body });
}

// ---------------------------------------------------------------------------------------------------------------
// Running a tool

export const TERMINAL = new Set(["succeeded", "failed", "canceled", "completed", "stopped"]);
export const isTerminal = (status: unknown) => typeof status === "string" && TERMINAL.has(status);

export function numArg(args: Obj, k: string, dflt: number): number {
  const v = args[k];
  return typeof v === "number" && Number.isFinite(v) ? v : dflt;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function abortError(): ToolCallError {
  return new ToolCallError({ code: "aborted", detail: "the call was canceled" });
}

/** Waits for a job through `io.waitJob`, else by polling its continuation operation, for up to `waitS` seconds. */
export async function waitFor(
  tool: McpTableTool,
  job: JobLike,
  waitS: number,
  io: ToolIO,
  ctx: ToolContext,
): Promise<JobLike> {
  if (isTerminal(job.status) || waitS <= 0) return job;
  const report = (completed: number, total?: number) => ctx.progress?.(completed, total);
  if (io.waitJob) return io.waitJob(job, waitS * 1000, ctx.signal, report);
  const c = tool.continueWith;
  if (!c) return job;
  const deadline = Date.now() + waitS * 1000;
  let delay = 500;
  let cur = job;
  while (!isTerminal(cur.status)) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(delay, left), ctx.signal);
    delay = Math.min(delay * 2, 2000);
    cur = (await io.request(requestFor(c.operationId, [cur.id]), ctx.signal)) as JobLike;
    const p = cur.progress;
    if (p && typeof p.completed === "number") report(p.completed, p.total ?? undefined);
  }
  return cur;
}

/** Starts the tool's job, or continues the one named by `job_id`, and waits up to `wait_s`. */
export async function startOrContinue(tool: McpTableTool, args: Obj, io: ToolIO, ctx: ToolContext): Promise<JobLike> {
  const waitS = Math.max(0, Math.min(60, numArg(args, "wait_s", 50)));
  const c = tool.continueWith;
  const jobId = c ? args[c.arg] : undefined;
  if (c && typeof jobId === "string" && jobId) {
    const job = (await io.request(requestFor(c.operationId, [jobId]), ctx.signal)) as JobLike;
    return waitFor(tool, job, waitS, io, ctx);
  }
  // Without waitJob the API waits (`?wait=`, at most 60 s); with it the server answers at once and the SDK follows
  // the job's events, which carry progress.
  const job = (await io.request(buildRequest(tool, args, io.waitJob ? undefined : waitS), ctx.signal)) as JobLike;
  return io.waitJob ? waitFor(tool, job, waitS, io, ctx) : job;
}

export type Runner = (tool: McpTableTool, args: Obj, io: ToolIO, ctx: ToolContext) => Promise<ToolResult>;

/** One request; the JSON answer as text and structured content. */
export const runPlain: Runner = async (tool, args, io, ctx) => {
  const r = await io.request(buildRequest(tool, args), ctx.signal);
  return text(clip(json(r)), r);
};

// ---------------------------------------------------------------------------------------------------------------
// Base64 without Buffer, so Workers can run the tools too.

export const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
export function toBase64(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8) | (bytes[i + 2] as number);
    out +=
      B64[(n >> 18) & 63] + (B64[(n >> 12) & 63] as string) + (B64[(n >> 6) & 63] as string) + (B64[n & 63] as string);
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = (bytes[i] as number) << 16;
    out += `${B64[(n >> 18) & 63]}${B64[(n >> 12) & 63]}==`;
  } else if (rest === 2) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8);
    out += `${B64[(n >> 18) & 63]}${B64[(n >> 12) & 63]}${B64[(n >> 6) & 63]}=`;
  }
  return out;
}

export function fromBase64(s: string): Uint8Array {
  const clean = s.replace(/[^A-Za-z0-9+/]/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const n =
      (B64.indexOf(clean[i] ?? "A") << 18) |
      (B64.indexOf(clean[i + 1] ?? "A") << 12) |
      ((clean[i + 2] ? B64.indexOf(clean[i + 2] as string) : 0) << 6) |
      (clean[i + 3] ? B64.indexOf(clean[i + 3] as string) : 0);
    out[o++] = (n >> 16) & 255;
    if (clean[i + 2] !== undefined) out[o++] = (n >> 8) & 255;
    if (clean[i + 3] !== undefined) out[o++] = n & 255;
  }
  return out.slice(0, o);
}
