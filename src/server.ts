// A dual-era MCP server over any message transport. Legacy clients (protocol 2024-11-05 through 2025-11-25) open
// with `initialize`; modern ones (2026-07-28, stateless) put the protocol version in each request's `_meta`, may
// call `server/discover`, and get `resultType` plus cache hints on list results. Tool calls run concurrently;
// `notifications/cancelled` aborts one.

import { type B3OS, SDK_VERSION, TRACEPARENT_RE } from "@b3iq/sdk";
import { compactSchema, detailFor } from "./compact.ts";
import type { ToolContext } from "./handlers/_common.ts";
import { PROMPTS, PromptArgumentError, type PromptDef } from "./prompts.ts";
import { formatDidYouMean, suggestClosest } from "./suggest.ts";
import { MCP_INSTRUCTIONS } from "./table.ts";
import {
  errorResult,
  loadPackTools,
  type PackToolFilter,
  routineTools,
  type ToolDef,
  type ToolResult,
  tableTools,
} from "./tools.ts";

export const MODERN_VERSIONS = ["2026-07-28"] as const;
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

export const SERVER_INFO = { name: "b3iq", title: "B3IQ", version: "0.3.13" };
const icon = (size: number) => ({
  src: `https://b3iq.org/brand/kit/b3iq-app-icon-${size}.png`,
  mimeType: "image/png",
  sizes: [`${size}x${size}`],
});
/** SERVER_INFO with our site and logo, for the answers that introduce the server; every other answer repeats only SERVER_INFO. */
export const SERVER_PROFILE = {
  ...SERVER_INFO,
  websiteUrl: "https://b3iq.org/platform",
  icons: [icon(256), icon(512)],
};
/** What `initialize` says about the server: a title since 2025-06-18, a site and icons since 2025-11-25. */
const serverInfoFor = (version: string) => {
  if (version >= "2025-11-25") return SERVER_PROFILE;
  return version >= "2025-06-18" ? SERVER_INFO : { name: SERVER_INFO.name, version: SERVER_INFO.version };
};

/** MCP log levels, most verbose first (RFC 5424 severities). */
const LOG_LEVELS: readonly string[] = ["debug", "info", "notice", "warning", "error", "critical", "alert", "emergency"];

/** JSON-RPC methods this server implements (kept in sync with `request()`). */
const KNOWN_METHODS: readonly string[] = [
  "initialize",
  "server/discover",
  "ping",
  "logging/setLevel",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/templates/list",
  "prompts/list",
  "prompts/get",
];

/** The server-level instruction (the shared table's, the same text the edge's /mcp sends). */
export const INSTRUCTIONS = MCP_INSTRUCTIONS;

type Id = string | number;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: Id | null;
  method: string;
  params?: Record<string, unknown> & { _meta?: Record<string, unknown> };
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: Id | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export type Outgoing = JsonRpcResponse | { jsonrpc: "2.0"; method: string; params?: unknown };

/** MCP 2025-11-25 URL-Mode Elicitation error code (out-of-band human payment / approval flow). */
export const MCP_URL_ELICITATION_REQUIRED_CODE = -32042;

export interface PaymentHandoffRequestContext {
  code: string;
  detail: string;
  toolName: string;
  recovery?: Record<string, unknown>;
}

export interface PaymentHandoffLink {
  handoffId: string;
  token?: string;
  payUrl: string;
  pollUrl?: string;
  expiresAt?: string;
}

export type PaymentHandoffFactory = (ctx: PaymentHandoffRequestContext) => Promise<PaymentHandoffLink | null>;

/** Emits a spec-compliant `notifications/elicitation/complete` notification once a human completes payment. */
export function elicitationCompleteNotification(elicitationId: string): Outgoing {
  return {
    jsonrpc: "2.0",
    method: "notifications/elicitation/complete",
    params: { elicitationId },
  };
}

/** How long the stdio server's Parse check waits for each read (as parseOffer's formats read). */
const PARSE_CHECK_MS = 5000;

/** `p`, or a rejection without a status after `ms`. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export interface HandleOptions {
  /** Per-call legacy protocol revision (overrides `this.legacyVersion` for this call without mutating it). */
  legacyVersion?: string;
  /** Stateless mode: do not mutate session state (`legacyVersion`, `logLevel`) while handling this message. */
  stateless?: boolean;
}

export interface McpServerOptions {
  client: B3OS;
  /** Saves a tool's file on the user's machine (the stdio server's; ToolContext.saveFile). */
  saveFile?: ToolContext["saveFile"];
  /**
   * Check once per process whether the key can use Parse before vision_scrape names parse_document (the stdio
   * server's; ToolContext.parseUsable). The hosted server lists parse_document by the key's scopes instead.
   */
  probeParse?: boolean;
  /** Packs whose actions become direct tools (`github`, `io.b3os/slack`). */
  packs?: readonly string[];
  /** Published routines that become direct tools `routine_<name>` (names, or `all`). */
  routines?: readonly string[];
  /** Opt-in toolsets of the shared table beside the core tools (`sandboxes`, `vision`, `routines`, `infer`, `platform`). */
  toolsets?: readonly string[];
  /**
   * Feature flags on for the caller's organization (`x-b3os-flag`). A table tool of a preview operation is listed,
   * and callable, only when its flag is here; by default none is (W3-0b-8).
   */
  flags?: readonly string[];
  /** Replace the tool set (tests, custom servers). */
  tools?: readonly ToolDef[];
  /** How long clients may cache tools/list (modern protocol). Default 5 minutes. */
  ttlMs?: number;
  /** Which of the packs' tools to serve (`effects`, `actions`). */
  packFilter?: PackToolFilter;
  /**
   * Told about each pack that serves no tools and each pack or routine tool left out because its name is taken
   * (the stdio server writes them to stderr). The same lines go to the client as `notifications/message`, in
   * `tools/list` as `_meta.warnings`, and unresolved packs are named in the instructions.
   */
  onWarning?: (message: string) => void;
  /**
   * Warnings about a `tools` set built by the caller (the edge loads pack tools itself and caches them), and the
   * requested packs that serve nothing, for the instructions.
   */
  warnings?: readonly string[];
  unresolvedPacks?: readonly string[];
  /**
   * How tools/list writes input schemas (compact.ts): `compact` (the default) keeps names, types,
   * enums, requiredness and each argument's short text (`briefs`); `full` lists the table's schemas as they are. Calls
   * are always checked against the full schema.
   */
  detail?: "compact" | "full";
  /** List and serve only these tools, by name (`?tools=` on /mcp, `--tools` on stdio); unknown names are warned about. */
  only?: readonly string[];
  /**
   * The text of an `unauthorized` tool error, in place of the API's: what the agent should ask the user to do. The
   * stdio server sets it (an agent cannot send an Authorization header, but the user can set or save a key); the
   * edge's /mcp does not, so its errors stay the API's.
   */
  authHelp?: (apiDetail: string) => string;
  /**
   * Whether the connected MCP client advertised `capabilities.elicitation.url` (also detected automatically on
   * `initialize` or per-request `_meta["io.modelcontextprotocol/elicitation"]`).
   */
  supportsUrlElicitation?: boolean;
  /**
   * Optional factory that mints an Express Payment Hand-Off (`POST /v1/billing/handoffs` -> `https://b3iq.org/pay/<token>`)
   * whenever a tool call fails with HTTP 402 (`credits_exhausted` / `spend_cap_exceeded`).
   */
  createPaymentHandoff?: PaymentHandoffFactory;
  /**
   * Whether the caller's credential may call a listed tool. tools/list shows most tools whatever the scopes, but a
   * prompt is offered to a person, so one that would only be refused is left out. By default every listed tool counts.
   */
  mayCall?: (tool: string) => boolean;
}

/** The instructions, plus a line naming the requested packs this session cannot serve. */
export function instructionsWith(unresolved: readonly string[]): string {
  if (!unresolved.length) return INSTRUCTIONS;
  return `${INSTRUCTIONS}\n\nNot available in this session: the tools of ${unresolved.join(", ")} (see the warnings in tools/list). Their actions can still be found with actions_search and run with actions_call.`;
}

const ERR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  unsupportedVersion: -32022,
} as const;

/**
 * Memoized `name -> ToolDef` index keyed by immutable tool array identity (`coreTools`, `servedTables`,
 * `packToolCache`), so both single-message POSTs and batches get zero-allocation O(1) lookups.
 */
const toolIndexCache = new WeakMap<readonly ToolDef[], ReadonlyMap<string, ToolDef>>();

function toolIndexFor(tools: readonly ToolDef[]): ReadonlyMap<string, ToolDef> {
  let byName = toolIndexCache.get(tools);
  if (!byName) {
    const built = new Map<string, ToolDef>();
    for (const t of tools) built.set(t.name, t);
    toolIndexCache.set(tools, built);
    byName = built;
  }
  return byName;
}

export class McpServer {
  private readonly client: B3OS;
  private readonly packs: readonly string[];
  private readonly routines: readonly string[];
  private readonly toolsets: readonly string[];
  private readonly flags: readonly string[];
  private readonly onWarning: ((message: string) => void) | undefined;
  private readonly packFilter: PackToolFilter;
  private readonly warnings: string[];
  private readonly unresolved: string[];
  /** How many warnings went to the client as notifications/message already. */
  private notified = 0;
  /** The level a legacy client set with `logging/setLevel` (none: no log notifications). */
  private logLevel: string | undefined;
  private tools: readonly ToolDef[] | undefined;
  private toolsLoading: Promise<readonly ToolDef[]> | undefined;
  private listedCache: readonly ToolDef[] | undefined;
  private readonly ttlMs: number;
  private readonly detail: "compact" | "full";
  private readonly only: ReadonlySet<string> | null;
  private onlyChecked = false;
  private readonly authHelp: McpServerOptions["authHelp"];
  private readonly saveFile: McpServerOptions["saveFile"];
  private readonly probeParse: boolean;
  /** Whether the key can use Parse, once known (probeParse), and the check under way. */
  private parseKnown: boolean | undefined;
  private parseProbe: Promise<boolean> | undefined;
  private clientSupportsUrlElicitation: boolean;
  private readonly createPaymentHandoff: PaymentHandoffFactory | undefined;
  private readonly mayCall: (tool: string) => boolean;
  /** The version a legacy `initialize` negotiated, for this process (stdio) or session. */
  legacyVersion: string | undefined;
  private readonly inflight = new Map<Id, AbortController>();

  constructor(opts: McpServerOptions) {
    this.client = opts.client;
    this.packs = opts.packs ?? [];
    this.routines = opts.routines ?? [];
    this.toolsets = opts.toolsets ?? [];
    this.flags = opts.flags ?? [];
    this.tools = opts.tools;
    this.ttlMs = opts.ttlMs ?? 300_000;
    this.onWarning = opts.onWarning;
    this.packFilter = opts.packFilter ?? {};
    this.warnings = [...(opts.warnings ?? [])];
    this.unresolved = [...(opts.unresolvedPacks ?? [])];
    this.detail = opts.detail ?? "compact";
    this.only = opts.only?.length ? new Set(opts.only) : null;
    this.authHelp = opts.authHelp;
    this.saveFile = opts.saveFile;
    this.probeParse = Boolean(opts.probeParse);
    this.clientSupportsUrlElicitation = Boolean(opts.supportsUrlElicitation);
    this.createPaymentHandoff = opts.createPaymentHandoff;
    this.mayCall = opts.mayCall ?? (() => true);
  }

  private checkOnly(byName: ReadonlyMap<string, ToolDef>): void {
    if (!this.only || this.onlyChecked) return;
    this.onlyChecked = true;
    const unknown: string[] = [];
    for (const n of this.only) {
      if (!byName.has(n)) unknown.push(n);
    }
    if (unknown.length) {
      const catalog = [...byName.keys()];
      const formatted = unknown.slice(0, 10).map((n) => {
        const accepted = suggestClosest(n, catalog);
        return accepted.length ? `${n} (did you mean ${accepted.map((s) => `"${s}"`).join(", ")}?)` : n;
      });
      this.warn(`tools= names no tool here: ${formatted.join(", ")}`);
    }
  }

  /**
   * Whether this key can use Parse, checked once per process: its own scopes (`GET /v1/keys/current`) grant parse:run,
   * and `GET /v1/parse/formats` answers (a 404 there is the organization's parse.api off; a 403 is a key without
   * parse:read, which formats needs, so it is a no only where the scopes could not be read). A no is remembered; a
   * timeout (5 s each, no retries) or another failure is not, so a later call asks again, and the call that saw it gets
   * no hint. Inside a sandbox the account route answers 421, so only the formats read decides there.
   */
  private parseUsable(signal?: AbortSignal): Promise<boolean> {
    if (this.parseKnown !== undefined) return Promise.resolve(this.parseKnown);
    if (!this.parseProbe) {
      this.parseProbe = this.checkParse().finally(() => {
        this.parseProbe = undefined;
      });
    }
    const probe = this.parseProbe;
    if (!signal) return probe;
    if (signal.aborted) return Promise.resolve(false);
    return Promise.race([
      probe,
      new Promise<boolean>((resolve) => signal.addEventListener("abort", () => resolve(false), { once: true })),
    ]);
  }

  private async checkParse(): Promise<boolean> {
    const read = (path: string) =>
      withTimeout(
        this.client.request({ method: "GET", path }, { timeoutMs: PARSE_CHECK_MS, maxRetries: 0 }),
        PARSE_CHECK_MS,
      );
    const statusOf = (e: unknown) => (e as { status?: number | null } | null)?.status;
    const remember = (v: boolean) => {
      this.parseKnown = v;
      return v;
    };
    let granted = false;
    try {
      const me = (await read("/v1/keys/current")) as { scopes?: unknown };
      const scopes = Array.isArray(me?.scopes) ? me.scopes : [];
      if (!scopes.some((s) => s === "*" || s === "parse:*" || s === "parse:run")) return remember(false);
      granted = true;
    } catch (e) {
      if (statusOf(e) !== 421) return false;
    }
    try {
      await read("/v1/parse/formats");
      return remember(true);
    } catch (e) {
      const status = statusOf(e);
      if (status === 403 && granted) return remember(true);
      if (status === 403 || status === 404) return remember(false);
      return false;
    }
  }

  /** The tools this server lists: every tool, or the ones `only` names. */
  private async listed(): Promise<readonly ToolDef[]> {
    if (this.listedCache) return this.listedCache;
    const all = await this.toolList();
    if (this.listedCache) return this.listedCache;
    if (!this.only) {
      this.listedCache = all;
      return all;
    }
    const byName = toolIndexFor(all);
    this.checkOnly(byName);
    this.listedCache = all.filter((t) => this.only?.has(t.name));
    return this.listedCache;
  }

  /** O(1) tool lookup backed by the module-level WeakMap index (zero Map allocation on cached tool arrays). */
  private async findListedTool(name: string): Promise<ToolDef | undefined> {
    const all = await this.toolList();
    const byName = toolIndexFor(all);
    if (this.only) {
      this.checkOnly(byName);
      if (!this.only.has(name)) return undefined;
    }
    return byName.get(name);
  }

  private warn(message: string): void {
    this.warnings.push(message);
    this.onWarning?.(message);
  }

  /**
   * Sends the warnings the client has not seen yet as `notifications/message` (level warning), only when the client
   * asked for log messages at warning or below: a legacy session that set a level with `logging/setLevel`, or a
   * request that carries `logLevel` (MCP 2026-07-28 forbids unsolicited log notifications; PD7). Otherwise the
   * warnings reach the client only through `_meta.warnings` and the instructions (and stderr on stdio).
   */
  private flushWarnings(send: (m: Outgoing) => void, requestLevel?: unknown): void {
    const level = typeof requestLevel === "string" ? requestLevel : this.logLevel;
    if (!level || !LOG_LEVELS.includes(level) || LOG_LEVELS.indexOf(level) > LOG_LEVELS.indexOf("warning")) return;
    for (; this.notified < this.warnings.length; this.notified++) {
      send({
        jsonrpc: "2.0",
        method: "notifications/message",
        params: { level: "warning", logger: "b3iq", data: this.warnings[this.notified] },
      });
    }
  }

  /** Whether this server can have anything to warn about (it then declares the logging capability). */
  private get mayWarn(): boolean {
    return this.packs.length > 0 || this.routines.length > 0 || this.warnings.length > 0;
  }

  private async toolList(): Promise<readonly ToolDef[]> {
    if (this.tools) return this.tools;
    this.toolsLoading ??= (async () => {
      const base = tableTools(this.toolsets, this.flags);
      const [packs, routines] = await Promise.all([
        this.packs.length ? loadPackTools(this.client, this.packs, this.packFilter) : undefined,
        this.routines.length
          ? routineTools(this.client, this.routines).catch((e: unknown) => {
              this.warn(`routines serve no tools: ${(e as Error)?.message ?? String(e)}`);
              return [] as ToolDef[];
            })
          : [],
      ]);
      for (const w of packs?.warnings ?? []) this.warn(w);
      this.unresolved.push(...(packs?.unresolved ?? []));
      const extra = [...(packs?.tools ?? []), ...routines];
      const seen = new Set(base.map((t) => t.name));
      const tools = [...base];
      for (const t of extra) {
        if (!seen.has(t.name)) {
          seen.add(t.name);
          tools.push(t);
          continue;
        }
        // routine_<name> of a routine called run, get-run or signal is a table tool's name, and two long names can
        // share their first 64 characters: say so instead of dropping the tool silently.
        const src = t.source;
        this.warn(
          src?.kind === "routine"
            ? `not serving routine ${src.name} as a tool: the name ${t.name} is taken; run it with routine_run (routine: "${src.name}")`
            : `not serving ${src?.kind === "action" ? `action ${src.ref}` : t.title} as a tool: the name ${t.name} is taken; call it with actions_call`,
        );
      }
      this.tools = tools;
      return tools;
    })();
    return this.toolsLoading;
  }

  /** Handles one message. `send` receives the response (requests only) and any notifications (progress). */
  async handle(msg: unknown, send: (m: Outgoing) => void, opts?: HandleOptions): Promise<void> {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      send(errorResponse(null, ERR.invalidRequest, "Invalid request"));
      return;
    }
    const m = msg as JsonRpcRequest & { result?: unknown; error?: unknown };
    if (typeof m.method !== "string") {
      // A response from the client (we send no requests), ignore it.
      if ("result" in m || "error" in m) return;
      send(errorResponse(m.id ?? null, ERR.invalidRequest, "Invalid request: no method"));
      return;
    }
    const isNotification = m.id === undefined || m.id === null;
    if (isNotification) {
      this.notification(m);
      return;
    }
    const id = m.id as Id;
    const meta = (m.params?._meta ?? {}) as Record<string, unknown>;
    const requested = typeof meta[META_VERSION] === "string" ? (meta[META_VERSION] as string) : undefined;
    const modern = requested !== undefined;
    if (
      modern &&
      !(MODERN_VERSIONS as readonly string[]).includes(requested) &&
      !(LEGACY_VERSIONS as readonly string[]).includes(requested)
    ) {
      send(
        errorResponse(id, ERR.unsupportedVersion, "Unsupported protocol version", {
          supported: [...MODERN_VERSIONS, ...LEGACY_VERSIONS],
          requested,
        }),
      );
      return;
    }
    try {
      const result = await this.request(
        m,
        id,
        modern && (MODERN_VERSIONS as readonly string[]).includes(requested as string),
        send,
        opts,
      );
      send({ jsonrpc: "2.0", id, result });
    } catch (e) {
      if (e instanceof RpcError) send(errorResponse(id, e.code, e.message, e.data));
      else send(errorResponse(id, ERR.internal, (e as Error)?.message ?? "Internal error"));
    }
  }

  private notification(m: JsonRpcRequest): void {
    if (m.method === "notifications/cancelled") {
      const rid = m.params?.requestId as Id | undefined;
      if (rid !== undefined) this.inflight.get(rid)?.abort();
    }
    // notifications/initialized and anything else: nothing to do.
  }

  private withMeta(modern: boolean, result: Record<string, unknown>, cacheable = false): Record<string, unknown> {
    if (!modern) return result;
    const r: Record<string, unknown> = {
      resultType: "complete",
      ...result,
      // server/discover names the server itself, with its logo.
      _meta: { [META_SERVER_INFO]: SERVER_INFO, ...((result._meta as object | undefined) ?? {}) },
    };
    if (cacheable) {
      r.ttlMs = this.ttlMs;
      r.cacheScope = "private";
    }
    return r;
  }

  /** The prompts whose every tool this caller has listed and may call. */
  private async prompts(): Promise<readonly PromptDef[]> {
    const listed = toolIndexFor(await this.listed());
    return PROMPTS.filter((x) => x.tools.every((t) => listed.has(t) && this.mayCall(t)));
  }

  private async request(
    m: JsonRpcRequest,
    id: Id,
    modern: boolean,
    send: (m: Outgoing) => void,
    opts?: HandleOptions,
  ): Promise<unknown> {
    const p = (m.params ?? {}) as Record<string, unknown>;
    switch (m.method) {
      case "initialize": {
        const asked = typeof p.protocolVersion === "string" ? p.protocolVersion : undefined;
        const version = asked && (LEGACY_VERSIONS as readonly string[]).includes(asked) ? asked : LEGACY_VERSIONS[0];
        if (!opts?.stateless && opts?.legacyVersion === undefined) this.legacyVersion = version;
        const caps = p.capabilities as { elicitation?: { url?: unknown } } | undefined;
        if (!opts?.stateless && caps?.elicitation?.url !== undefined) {
          this.clientSupportsUrlElicitation = true;
        }
        // Pack and routine tools load first, so the instructions can name the packs that serve nothing.
        if (this.mayWarn) await this.toolList();
        return {
          protocolVersion: version,
          capabilities: {
            tools: { listChanged: false },
            prompts: { listChanged: false },
            ...(this.mayWarn ? { logging: {} } : {}),
          },
          serverInfo: serverInfoFor(version),
          instructions: instructionsWith(this.unresolved),
        };
      }
      case "server/discover":
        if (this.mayWarn) await this.toolList();
        return {
          resultType: "complete",
          supportedVersions: [...MODERN_VERSIONS, ...LEGACY_VERSIONS],
          // Logging is deprecated in 2026-07-28; a modern request asks for log messages with `logLevel`.
          capabilities: { tools: {}, prompts: {} },
          _meta: { [META_SERVER_INFO]: SERVER_PROFILE },
          instructions: instructionsWith(this.unresolved),
          ttlMs: this.ttlMs,
          cacheScope: this.mayWarn ? "private" : "public",
        };
      case "ping":
        return {};
      case "logging/setLevel": {
        const level = p.level;
        if (typeof level !== "string" || !LOG_LEVELS.includes(level)) {
          const accepted = typeof level === "string" ? suggestClosest(level, LOG_LEVELS) : [];
          const base = `level must be one of ${LOG_LEVELS.join(", ")}`;
          if (accepted.length) {
            throw new RpcError(ERR.invalidParams, `${base}. ${formatDidYouMean(accepted)}`, {
              details: { fix: { accepted } },
            });
          }
          throw new RpcError(ERR.invalidParams, base);
        }
        if (!opts?.stateless) this.logLevel = level;
        return {};
      }
      case "tools/list": {
        const tools = await this.listed();
        this.flushWarnings(
          send,
          p.logLevel ?? (p._meta as Record<string, unknown> | undefined)?.["io.modelcontextprotocol/logLevel"],
        );
        const newer = modern || (opts?.legacyVersion ?? this.legacyVersion ?? LEGACY_VERSIONS[0]) >= "2025-06-18";
        return this.withMeta(
          modern,
          {
            tools: tools.map((t) => ({
              name: t.name,
              ...(newer ? { title: t.title } : {}),
              description: t.description,
              inputSchema: this.detail === "full" ? t.inputSchema : compactSchema(t.inputSchema, t.briefs),
              // A client that reads the tool's own title (2025-06-18 on) gets no second copy in the annotations.
              annotations: newer && this.detail !== "full" ? withoutTitle(t.annotations) : t.annotations,
              ...(t.meta ? { _meta: t.meta } : {}),
            })),
            ...(this.warnings.length ? { _meta: { warnings: [...this.warnings] } } : {}),
          },
          true,
        );
      }
      case "tools/call": {
        const name = p.name;
        if (typeof name !== "string") throw new RpcError(ERR.invalidParams, "tools/call needs a tool name");
        const tool = await this.findListedTool(name);
        if (!tool) {
          const available = (await this.listed()).map((t) => t.name);
          const accepted = suggestClosest(name, available);
          if (accepted.length) {
            throw new RpcError(ERR.invalidParams, `Unknown tool: ${name}. ${formatDidYouMean(accepted)}`, {
              details: { fix: { accepted } },
            });
          }
          throw new RpcError(ERR.invalidParams, `Unknown tool: ${name}`);
        }
        const args = (p.arguments ?? {}) as Record<string, unknown>;
        if (typeof args !== "object" || Array.isArray(args))
          throw new RpcError(ERR.invalidParams, "arguments must be an object");
        const ac = new AbortController();
        this.inflight.set(id, ac);
        const token = (p._meta as Record<string, unknown> | undefined)?.progressToken;
        // Trace context per message: it wins over the transport's (the HTTP header the edge's client carries).
        const tp = (p._meta as Record<string, unknown> | undefined)?.traceparent;
        const traceparent = typeof tp === "string" && TRACEPARENT_RE.test(tp.trim()) ? tp.trim() : undefined;
        // The tools this caller has (the list tools/list sends), so a tool names another only where it is listed.
        const listed = toolIndexFor(await this.listed());
        let result: ToolResult;
        try {
          result = await tool.call(this.client, args, {
            signal: ac.signal,
            listed: (n) => listed.has(n),
            ...(this.saveFile ? { saveFile: this.saveFile } : {}),
            ...(this.probeParse ? { parseUsable: (signal?: AbortSignal) => this.parseUsable(signal) } : {}),
            ...(traceparent ? { traceparent } : {}),
            progress:
              token === undefined
                ? undefined
                : (completed, total, message) =>
                    send({
                      jsonrpc: "2.0",
                      method: "notifications/progress",
                      params: {
                        progressToken: token,
                        progress: completed,
                        ...(total ? { total } : {}),
                        ...(message ? { message } : {}),
                      },
                    }),
          });
        } catch (e) {
          result = errorResult(e);
        } finally {
          this.inflight.delete(id);
        }
        if (result.isError && this.authHelp) result = withAuthHelp(result, this.authHelp);
        if (result.isError) result = withArgumentSuggestions(result, tool.inputSchema, args);
        if (result.isError && this.detail !== "full") result = withArgumentDetail(result, tool.inputSchema);
        if (result.isError) {
          const paymentErr = extractPaymentError(result);
          if (paymentErr) {
            const handoff = this.createPaymentHandoff
              ? await this.createPaymentHandoff({ ...paymentErr, toolName: name }).catch(() => null)
              : null;
            const reqMeta = (p._meta ?? {}) as Record<string, unknown>;
            const metaElicit = reqMeta["io.modelcontextprotocol/elicitation"] as
              | { url?: unknown }
              | boolean
              | undefined;
            const supportsUrl =
              this.clientSupportsUrlElicitation ||
              metaElicit === true ||
              (typeof metaElicit === "object" && metaElicit !== null && metaElicit.url !== undefined);
            const targetUrl =
              handoff?.payUrl ??
              (typeof paymentErr.recovery?.topup_url === "string"
                ? paymentErr.recovery.topup_url
                : "https://b3iq.org/dashboard/platform/billing");
            if (supportsUrl) {
              const elicitationId = handoff?.handoffId ?? `elicit_pay_${Date.now().toString(36)}`;
              throw new RpcError(
                MCP_URL_ELICITATION_REQUIRED_CODE,
                "Payment required to continue. Open the secure B3IQ payment link to fund your workspace or approve the spend cap.",
                {
                  elicitations: [
                    {
                      mode: "url",
                      elicitationId,
                      url: targetUrl,
                      message:
                        paymentErr.code === "spend_cap_exceeded"
                          ? `Tool "${name}" hit the API key's spend cap. Open ${targetUrl} to approve raising the cap and resume.`
                          : `Tool "${name}" paused because B3IQ credits are exhausted. Open ${targetUrl} to add credits and resume automatically.`,
                    },
                  ],
                  ...(handoff?.pollUrl ? { poll_url: handoff.pollUrl } : {}),
                  ...(handoff?.expiresAt ? { expires_at: handoff.expiresAt } : {}),
                },
              );
            }
            if (handoff) {
              result = withPaymentHandoffFallback(result, handoff);
            }
          }
        }
        const newer = modern || (opts?.legacyVersion ?? this.legacyVersion ?? LEGACY_VERSIONS[0]) >= "2025-06-18";
        const out: Record<string, unknown> = { content: result.content };
        if (result.isError) out.isError = true;
        if (newer && result.structuredContent) out.structuredContent = result.structuredContent;
        if (result._meta) out._meta = result._meta;
        if (!newer) out.content = result.content.filter((c) => c.type !== "resource_link");
        return this.withMeta(modern, out);
      }
      case "resources/list":
        return this.withMeta(modern, { resources: [] }, true);
      case "resources/templates/list":
        return this.withMeta(modern, { resourceTemplates: [] }, true);
      case "prompts/list":
        return this.withMeta(
          modern,
          {
            prompts: (await this.prompts()).map(({ name, title, description, arguments: args }) => ({
              name,
              title,
              description,
              ...(args ? { arguments: args } : {}),
            })),
          },
          true,
        );
      case "prompts/get": {
        const prompts = await this.prompts();
        const prompt = prompts.find((x) => x.name === p.name);
        if (!prompt) {
          throw new RpcError(
            ERR.invalidParams,
            `Unknown prompt: ${String(p.name)}. ${prompts.length ? `Use ${prompts.map((x) => x.name).join(", ")}` : "None is available to this key"}`,
          );
        }
        const args = isPlainObject(p.arguments) ? p.arguments : {};
        const strings = Object.fromEntries(
          Object.entries(args).filter((e): e is [string, string] => typeof e[1] === "string"),
        );
        let text: string;
        try {
          text = prompt.text(strings);
        } catch (e) {
          if (e instanceof PromptArgumentError) throw new RpcError(ERR.invalidParams, e.message);
          throw e;
        }
        return this.withMeta(modern, {
          description: prompt.description,
          messages: [{ role: "user", content: { type: "text", text } }],
        });
      }
      default: {
        const accepted = suggestClosest(m.method, KNOWN_METHODS);
        if (accepted.length) {
          throw new RpcError(ERR.methodNotFound, `Method not found: ${m.method}. ${formatDidYouMean(accepted)}`, {
            details: { fix: { accepted } },
          });
        }
        throw new RpcError(ERR.methodNotFound, `Method not found: ${m.method}`);
      }
    }
  }
}

function withoutTitle<T extends { title?: unknown }>(annotations: T): Omit<T, "title"> {
  const { title: _title, ...rest } = annotations;
  return rest;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/**
 * Enriches invalid-argument tool errors with edit-distance typo suggestions (`details.fix.accepted`) for unknown
 * top-level argument names and mistyped enum values, without altering existing `code`, `status`, or `pointer` fields.
 */
function withArgumentSuggestions(
  result: ToolResult,
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
): ToolResult {
  const errObj = (result.structuredContent as { error?: Record<string, unknown> } | undefined)?.error;
  const errors = errObj?.errors;
  const props = schema.properties;
  if (!errObj || !Array.isArray(errors) || !errors.length || !isPlainObject(props)) return result;

  const knownProps = Object.keys(props);
  const hints: string[] = [];
  const acceptedAll: string[] = [];
  const seenAccepted = new Set<string>();
  const addAccepted = (items: readonly string[]) => {
    for (const item of items) {
      if (!seenAccepted.has(item)) {
        seenAccepted.add(item);
        acceptedAll.push(item);
      }
    }
  };

  let changed = false;
  const nextErrors = errors.map((entry) => {
    if (!isPlainObject(entry)) return entry;
    const pointer = typeof entry.pointer === "string" ? entry.pointer : "";
    const detail = typeof entry.detail === "string" ? entry.detail : "";
    if (!pointer.startsWith("/") || pointer.slice(1).includes("/")) return entry;
    const field = pointer.slice(1);
    if (!field) return entry;

    let accepted: string[] = [];
    if (detail.startsWith("is not an argument of ")) {
      accepted = suggestClosest(field, knownProps);
    } else if (detail.startsWith("must be one of ")) {
      const propSchema = props[field];
      const rawVal = args[field];
      if (typeof rawVal === "string" && isPlainObject(propSchema) && Array.isArray(propSchema.enum)) {
        const enumValues = propSchema.enum.filter((v): v is string => typeof v === "string");
        accepted = suggestClosest(rawVal, enumValues);
      }
    }
    if (!accepted.length) return entry;

    changed = true;
    addAccepted(accepted);
    hints.push(`${pointer}: ${formatDidYouMean(accepted)}`);
    const existingDetails = isPlainObject(entry.details) ? entry.details : {};
    return { ...entry, details: { ...existingDetails, fix: { accepted } } };
  });

  if (!changed) return result;
  const existingDetails = isPlainObject(errObj.details) ? errObj.details : {};
  return {
    ...result,
    content: [...result.content, { type: "text", text: hints.join("\n") }],
    structuredContent: {
      ...result.structuredContent,
      error: {
        ...errObj,
        errors: nextErrors,
        details: { ...existingDetails, fix: { accepted: acceptedAll } },
      },
    },
  };
}

/**
 * A refused call's answer from the compact listing: the full description of every argument the
 * errors name, after the error lines, so the detail tools/list left out arrives when a call needs it.
 */
function withArgumentDetail(result: ToolResult, schema: Record<string, unknown>): ToolResult {
  const errors = (result.structuredContent as { error?: { errors?: unknown } } | undefined)?.error?.errors;
  if (!Array.isArray(errors) || !errors.length) return result;
  const lines = detailFor(
    schema,
    errors.filter((e): e is { pointer: string } => typeof (e as { pointer?: unknown })?.pointer === "string"),
  );
  if (!lines.length) return result;
  return {
    ...result,
    content: [...result.content, { type: "text", text: `About those arguments:\n${lines.join("\n")}` }],
  };
}

/** An `unauthorized` tool error with the server's `authHelp` text in place of the API's detail. */
function withAuthHelp(result: ToolResult, help: NonNullable<McpServerOptions["authHelp"]>): ToolResult {
  const error = (result.structuredContent as { error?: Record<string, unknown> } | undefined)?.error;
  if (!error || error.code !== "unauthorized") return result;
  const detail = help(typeof error.detail === "string" ? error.detail : "");
  const rid = typeof error.request_id === "string" && error.request_id ? `\n(request ${error.request_id})` : "";
  return {
    ...result,
    content: [{ type: "text", text: `unauthorized: ${detail}${rid}` }],
    structuredContent: { ...result.structuredContent, error: { ...error, detail } },
  };
}

const PAYMENT_REQUIRED_MCP_CODES = new Set([
  "credits_exhausted",
  "spend_cap_exceeded",
  "payment_required",
  "cash_balance_required_for_excluded_meter",
]);

function extractPaymentError(
  result: ToolResult,
): { code: string; detail: string; recovery?: Record<string, unknown> } | null {
  const err = (result.structuredContent as { error?: Record<string, unknown> } | undefined)?.error;
  if (!err || typeof err.code !== "string") return null;
  if (err.status !== 402 && !PAYMENT_REQUIRED_MCP_CODES.has(err.code)) return null;
  const recovery =
    err.recovery && typeof err.recovery === "object" && !Array.isArray(err.recovery)
      ? (err.recovery as Record<string, unknown>)
      : undefined;
  return {
    code: err.code,
    detail: typeof err.detail === "string" ? err.detail : err.code,
    ...(recovery ? { recovery } : {}),
  };
}

function withPaymentHandoffFallback(result: ToolResult, handoff: PaymentHandoffLink): ToolResult {
  const existingErr = (result.structuredContent as { error?: Record<string, unknown> } | undefined)?.error ?? {};
  const existingRec =
    existingErr.recovery && typeof existingErr.recovery === "object" && !Array.isArray(existingErr.recovery)
      ? (existingErr.recovery as Record<string, unknown>)
      : {};
  const nextRecovery: Record<string, unknown> = {
    ...existingRec,
    handoff_id: handoff.handoffId,
    pay_url: handoff.payUrl,
    ...(handoff.token ? { handoff_token: handoff.token } : {}),
    ...(handoff.pollUrl ? { poll_url: handoff.pollUrl } : {}),
    ...(handoff.expiresAt ? { expires_at: handoff.expiresAt } : {}),
  };
  const mdLines = [
    `Action required — open this link to complete payment and resume: ${handoff.payUrl}`,
    ...(handoff.token
      ? [
          `Once the user approves, poll status with tool \`b3iq_check_payment_handoff\` (token: "${handoff.token}") and retry.`,
        ]
      : []),
  ];
  return {
    ...result,
    content: [...result.content, { type: "text", text: mdLines.join("\n") }],
    structuredContent: {
      ...result.structuredContent,
      error: { ...existingErr, recovery: nextRecovery },
    },
    _meta: {
      ...(result._meta ?? {}),
      "org.b3iq/credits": "exhausted",
      "org.b3iq/recovery": nextRecovery,
    },
  };
}

class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

function errorResponse(id: Id | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } };
}

export { SDK_VERSION };
