// Actions tool handlers of the MCP tool runtime: what each actions tool
// sends and how it answers, beyond one plain request. src/table.ts merges every product's
// RUNNERS.

import type { JsonSchemaObject } from "../table-types.ts";
import {
  buildRequest,
  type ContentBlock,
  clip,
  errorResult,
  forModel,
  isObj,
  json,
  type Obj,
  type Runner,
  requestFor,
  sentence,
  type ToolContext,
  type ToolIO,
  type ToolResult,
  text,
} from "./_common.ts";

export const RUNNERS: Record<string, Runner> = {
  async actions_search(tool, args, io, ctx) {
    const r = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj & { data?: Obj[] };
    const data = r.data ?? [];
    // A trigger hit (kind=trigger or any) has no effect class; it shows its trigger kind instead.
    const tag = (a: Obj) => (a.kind === "trigger" ? `trigger, ${a.trigger_kind}` : a.effects);
    const lines = data.map((a) => `${a.ref} [${tag(a)}] ${a.title}: ${sentence(String(a.description ?? ""), 160)}`);
    if (lines.length) return text(lines.join("\n"), r);
    // match: none says so in words, with what to use instead; a node from before it answers with no data only.
    const fallback = isObj(r.fallback) ? r.fallback : undefined;
    return text(typeof fallback?.detail === "string" ? fallback.detail : "No catalog action matches this query.", r);
  },

  async actions_describe(tool, args, io, ctx) {
    // What a model needs to call it: the full answer (output schema, MCP mirror) stays in structuredContent.
    const d = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    const conns = Array.isArray(d.connections) ? (d.connections as Obj[]) : [];
    const lines = [`${d.ref} [${d.effects}] ${d.title}`, String(d.description ?? "")];
    if (conns.length)
      lines.push(
        `connections: ${conns.map((c) => `${c.key} (${[c.type, c.required ? "required" : "optional"].filter(Boolean).join(", ")})`).join(", ")}`,
      );
    lines.push(`input_schema: ${json(forModel(d.input_schema))}`);
    return text(lines.join("\n"), d);
  },

  async actions_call(tool, args, io, ctx) {
    try {
      const r = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
      return withFileLinks(text(clip(json(r.output)), r), r.output);
    } catch (e) {
      const next = connectNext(e);
      if (!next) throw e;
      return next;
    }
  },

  async http_request(tool, args, io, ctx) {
    // `{status, headers, body}` for the model; the whole ActionResult (timing, upstream_status) stays structured.
    const r = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    return text(clip(json(r.output)), r);
  },
};

/** The host B3IQ Platform serves tool file links from (the node's `[actions.files] link_base`). */
export const FILE_LINK_HOST = "usercontent.b3os.org";
const FILE_PATH = /^\/tf\/(tfile-[0-9a-z]{1,64})\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;

/**
 * A hosted tool's output files (ToolFileOutput: `{"$link", "file", "name", "contentType", "bytes", "sha256",
 * "expiresAt"}`, a top-level output field each) as MCP resource links after the text, one per file, so a client can
 * offer the download. A tool writes its own output JSON, so only a link B3IQ Platform signed is passed on: https on
 * usercontent.b3os.org, the path `/tf/<host id>/<name>`, whose host id is `file` with `-` for `_` and whose name is
 * `name`. Any other `$link` stays in the text only. A client older than 2025-06-18 gets the text only (server.ts
 * drops resource_link for it); the text still carries each `$link`.
 */
export function fileLinks(output: unknown): ContentBlock[] {
  if (!isObj(output)) return [];
  const out: ContentBlock[] = [];
  for (const [field, v] of Object.entries(output)) {
    if (!isObj(v) || typeof v.$link !== "string" || typeof v.name !== "string" || typeof v.file !== "string") continue;
    let u: URL;
    try {
      u = new URL(v.$link);
    } catch {
      continue;
    }
    if (u.protocol !== "https:" || u.username || u.password || u.port || u.hostname !== FILE_LINK_HOST) continue;
    const m = FILE_PATH.exec(u.pathname);
    if (!m || m[1] !== v.file.replace("_", "-") || m[2] !== v.name) continue;
    const facts = [
      typeof v.bytes === "number" ? `${v.bytes} bytes` : "",
      typeof v.sha256 === "string" ? `sha256 ${v.sha256}` : "",
      typeof v.expiresAt === "string" ? `link valid until ${v.expiresAt}` : "",
    ].filter(Boolean);
    out.push({
      type: "resource_link",
      uri: v.$link,
      name: v.name,
      ...(typeof v.contentType === "string" ? { mimeType: v.contentType } : {}),
      description: `Output ${field}${facts.length ? `: ${facts.join(", ")}` : ""}`,
    });
  }
  return out;
}

function withFileLinks(r: ToolResult, output: unknown): ToolResult {
  const links = fileLinks(output);
  return links.length ? { ...r, content: [...r.content, ...links] } : r;
}

/** The dashboard link a `connection_required` carries (`connect_url`), from the problem or, when only the detail
 * reached the server (a ToolCallError keeps no extension members), from the detail's "add one at <url>". Only an
 * https URL with no credentials in it is passed on: an agent shows it to a person as a link to open. */
export function connectUrl(e: unknown): string | undefined {
  const err = e as { code?: unknown; detail?: unknown; problem?: unknown };
  if (err?.code !== "connection_required") return undefined;
  const p = isObj(err.problem) ? err.problem : undefined;
  if (typeof p?.connect_url === "string") return httpsLink(p.connect_url);
  const m =
    typeof err.detail === "string"
      ? /\badd (?:one|it) at (https:\/\/\S+?\/connections\?\S+?)(?:,|\s|$)/.exec(err.detail)
      : null;
  return m?.[1] ? httpsLink(m[1]) : undefined;
}

function httpsLink(raw: string): string | undefined {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && !u.username && !u.password ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** A `connection_required` answered as the next step: the error, then the link a person opens to add it. */
function connectNext(e: unknown): ToolResult | undefined {
  const url = connectUrl(e);
  if (!url) return undefined;
  const r = errorResult(e);
  const first = r.content[0];
  const lines = [
    first?.type === "text" ? first.text : "connection_required",
    `Next: ask the user to open ${url} and add the connection (the pack and key are filled in), then call actions_call again with the same input.`,
  ];
  return {
    isError: true,
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: { ...(r.structuredContent ?? {}), next_action: { type: "connect", url } },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Pack actions as direct tools (`--packs github`, `/mcp?packs=github`)

/** A pack action exposed as its own tool, from `GET /v1/actions/describe` (its `mcp` member). */
export interface PackTool {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchemaObject;
  annotations: Record<string, unknown>;
  ref: string;
}

export function packToolFromDescription(d: Obj): PackTool | undefined {
  const m = isObj(d.mcp) ? d.mcp : undefined;
  if (!m || typeof m.name !== "string" || typeof d.ref !== "string") return undefined;
  const title = typeof m.title === "string" ? m.title : String(d.title ?? m.name);
  return {
    name: m.name,
    title,
    description: typeof m.description === "string" ? m.description : String(d.description ?? ""),
    inputSchema: (isObj(m.inputSchema)
      ? m.inputSchema
      : isObj(d.input_schema)
        ? d.input_schema
        : { type: "object", properties: {} }) as JsonSchemaObject,
    annotations: { title, ...(isObj(d.annotations) ? d.annotations : {}) },
    ref: d.ref,
  };
}

/** Calls a pack action tool: the arguments are the action's input. */
export async function runPackTool(t: PackTool, args: Obj, io: ToolIO, ctx: ToolContext = {}): Promise<ToolResult> {
  try {
    const r = (await io.request(
      requestFor("actionsCall", [], { body: { ref: t.ref, input: args } }),
      ctx.signal,
    )) as Obj;
    return withFileLinks(text(clip(json(r.output)), r), r.output);
  } catch (e) {
    return errorResult(e);
  }
}
