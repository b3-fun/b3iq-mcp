// Platform tool handlers of the MCP tool runtime: the read tools for traces, the
// request log and kept model calls, so an agent can look at
// what its own calls did. src/table.ts merges every product's RUNNERS.
//
// Every answer is shaped for a model to read: a header line, then one or two lines per record with the fields the
// console shows first (time, operation, status, duration, error), then how to read more (a cursor, from_span,
// max_chars). The structured content is the API's answer for one-record tools and a compact copy of what the text
// shows for the others. A kept call's prompt and answer come only from llm_calls_get_prompt_and_answer, which the
// API answers only to a key that holds platform:content:read, cut by default and with its redaction markers intact.
//
// The API says what a turn is (GET /v1/traces); nothing is grouped here. A request's usage is its usage records.

import {
  abortError,
  buildRequest,
  clip,
  int,
  intArg,
  isObj,
  json,
  listOf,
  ms,
  nextCursor,
  type Obj,
  type Runner,
  requestFor,
  short,
  type ToolContext,
  text,
  when,
} from "./_common.ts";

// ---------------------------------------------------------------------------------------------------------------
// Spans: what a request is, as the edge's trace route and the console name it

/** The span kinds, as the API names them. */
type SpanKind = "model" | "sandbox.exec" | "vision" | "render" | "action" | "routine" | "request" | "tool" | "code";

/** Each kind's count in words: `2 model calls, 1 page, 1 command`. */
const KIND_COUNT: Record<SpanKind, [string, string]> = {
  model: ["model call", "model calls"],
  vision: ["page", "pages"],
  routine: ["routine", "routines"],
  action: ["pack action", "pack actions"],
  "sandbox.exec": ["command", "commands"],
  render: ["render", "renders"],
  request: ["other call", "other calls"],
  tool: ["tool run in your code", "tool runs in your code"],
  code: ["step of your code", "steps of your code"],
};

/** A kind a later API adds counts with the other calls. */
function kindSummary(kinds: readonly string[]): string {
  const counts = new Map<SpanKind, number>();
  for (const k of kinds) {
    const kind = k in KIND_COUNT ? (k as SpanKind) : "request";
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return [...counts].map(([k, n]) => `${n} ${KIND_COUNT[k][n === 1 ? 0 : 1]}`).join(", ");
}

const failed = (r: Obj) => typeof r.status_code === "number" && r.status_code >= 400;

// ---------------------------------------------------------------------------------------------------------------
// Usage

type Usage = { unit: string; qty: number };

/** Usage summed by unit, in unit order. */
function sumUsage(rows: readonly Obj[]): Usage[] {
  const m = new Map<string, number>();
  for (const r of rows)
    if (typeof r.unit === "string" && typeof r.qty === "number") m.set(r.unit, (m.get(r.unit) ?? 0) + r.qty);
  return [...m].map(([unit, qty]) => ({ unit, qty })).sort((a, b) => (a.unit < b.unit ? -1 : a.unit > b.unit ? 1 : 0));
}

const qty = (n: number) => (Number.isInteger(n) ? int(n) : `${+n.toPrecision(4)}`);

/** `1,830 in / 212 out tokens, vision.page 1`: model tokens first, in words, then every other unit as recorded. */
function usageText(usage: readonly Usage[]): string {
  const of = (u: string) => usage.find((x) => x.unit === u)?.qty;
  const tin = of("infer.input_tokens");
  const tout = of("infer.output_tokens");
  const parts: string[] = [];
  if (tin !== undefined || tout !== undefined) parts.push(`${qty(tin ?? 0)} in / ${qty(tout ?? 0)} out tokens`);
  for (const u of usage)
    if (u.unit !== "infer.input_tokens" && u.unit !== "infer.output_tokens") parts.push(`${u.unit} ${qty(u.qty)}`);
  return parts.join(", ");
}

const usageOf = (v: unknown): Usage[] => sumUsage(Array.isArray(v) ? v.filter(isObj) : []);

// ---------------------------------------------------------------------------------------------------------------
// The request log

/** A request record in a line (plus its error on the next): what the console's Requests page shows first. */
function requestLines(r: Obj): string[] {
  const where = [r.source, r.sandbox_id ? `from ${r.sandbox_id}` : "", r.trace_id ? `trace ${r.trace_id}` : ""].filter(
    Boolean,
  );
  const head = `${r.id} ${when(r.started_at)} ${r.method} ${short(r.path, 100)} ${r.status_code} ${ms(r.duration_ms)} ${where.join(" ")}`;
  const out = [head.trimEnd()];
  if (failed(r)) out.push(`  ${r.error_code ?? "error"}${r.error_detail ? `: ${short(r.error_detail, 200)}` : ""}`);
  return out;
}

/** A secondary read that may fail without failing the tool: its answer, or the problem's code. A canceled call
 * still ends the tool. */
async function maybe<T>(ctx: ToolContext, read: () => Promise<T>): Promise<T | { failed: string }> {
  try {
    return await read();
  } catch (e) {
    if (ctx.signal?.aborted) throw abortError();
    const code = (e as { code?: unknown })?.code;
    return { failed: typeof code === "string" ? code : "error" };
  }
}
const isFailure = (v: unknown): v is { failed: string } => isObj(v) && typeof v.failed === "string";

// ---------------------------------------------------------------------------------------------------------------
// Traces

/** Steps of a turn its line shows; the rest are counted. */
const STEPS_SHOWN = 6;

/** Dollars as a person reads them: `$0.0010`, `$1.24`, and nothing when the cost is not known. */
const usd = (v: unknown): string =>
  typeof v !== "number" ? "" : v > 0 && v < 0.0001 ? "under $0.0001" : `$${v.toFixed(v !== 0 && v < 0.1 ? 4 : 2)}`;

/** A turn in a line or two: what it is, what it called in order, then its first error. */
function turnLines(t: Obj): string[] {
  const steps = Array.isArray(t.steps) ? t.steps.filter(isObj) : [];
  const counts = isObj(t.counts) ? t.counts : {};
  const shown = steps.slice(0, STEPS_SHOWN).map((s) => `${s.name}${Number(s.count) > 1 ? ` x${s.count}` : ""}`);
  const left = Number(counts.spans ?? 0) - steps.slice(0, STEPS_SHOWN).reduce((n, s) => n + Number(s.count ?? 1), 0);
  if (left > 0) shown.push(`${left} more`);
  const facts = [
    when(t.started_at),
    ms(t.duration_ms),
    t.status,
    usd(t.cost_usd),
    t.name ? json(short(t.name, 100)) : "",
  ];
  const from = [t.client, t.app ? `app ${t.app}` : ""].filter(Boolean).join(", ");
  const out = [`${t.id} ${facts.filter(Boolean).join(" ")}${from ? ` (${from})` : ""}: ${shown.join(", ")}`];
  const e = isObj(t.first_error) ? t.first_error : undefined;
  if (e) {
    const name = e.name ?? steps.find((s) => s.operation_id === e.operation_id)?.name ?? e.operation_id;
    const detail = e.detail ? `: ${short(e.detail, 160)}` : "";
    out.push(`  first error: ${[name, e.status_code, e.code].filter(Boolean).join(" ")}${detail}`);
  }
  return out;
}

/** A span of a trace in a line or two: number, offset, duration, kind, operation, status, request id, then what it
 * called (model, tokens, time to first token, tools chosen) and its error. */
function spanLines(
  s: Obj,
  n: number,
  call: Obj | undefined,
  manySandboxes: boolean,
  parent: number | undefined,
): string[] {
  const off = typeof s.offset_ms === "number" ? `+${ms(s.offset_ms)}` : "";
  const facts: string[] = [];
  if (parent) facts.push(`made by #${parent}`);
  const model = s.model ?? call?.model;
  if (typeof model === "string") facts.push(model);
  const usage = usageOf(s.usage);
  const tokens = isObj(call?.tokens) ? call.tokens : undefined;
  if (!usage.some((u) => u.unit.startsWith("infer.")) && tokens && typeof tokens.input === "number")
    facts.push(`${int(tokens.input)} in / ${int(Number(tokens.output ?? 0))} out tokens`);
  const u = usageText(usage);
  if (u) facts.push(u);
  const ttft = (Array.isArray(s.phases) ? s.phases.filter(isObj) : []).find((p) => p.name === "ttft");
  if (ttft) facts.push(`ttft ${ms(ttft.duration_ms)}`);
  const chose = (Array.isArray(call?.tool_calls) ? call.tool_calls.filter(isObj) : []).map((c) => c.name);
  if (chose.length) facts.push(`chose ${chose.join(", ")}`);
  if (manySandboxes && typeof s.sandbox_id === "string") facts.push(`from ${s.sandbox_id}`);
  // A span the customer's code sent has no request, and may have no status.
  const head = [`#${n}`, off, ms(s.duration_ms), s.kind, s.name, s.status_code ?? s.status, s.request_id]
    .filter(Boolean)
    .join(" ");
  const out = [`${head}${facts.length ? ` ${facts.join(", ")}` : ""}`];
  if (s.status === "error" || failed(s))
    out.push(
      `   error: ${s.error_code ?? "error"}${s.status_code ? ` (${s.status_code})` : ""}${s.error_detail ? `: ${short(s.error_detail, 200)}` : ""}`,
    );
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Kept model calls

function callLine(c: Obj): string {
  const t = isObj(c.tokens) ? c.tokens : {};
  const timing = isObj(c.timing) ? c.timing : {};
  const facts = [
    `${int(Number(t.input ?? 0))} in${t.cached ? ` (${int(Number(t.cached))} cached)` : ""} / ${int(Number(t.output ?? 0))} out tokens`,
    typeof timing.ttft_ms === "number" ? `ttft ${ms(timing.ttft_ms)}` : "",
    ms(timing.total_ms),
  ];
  const chose = (Array.isArray(c.tool_calls) ? c.tool_calls.filter(isObj) : []).map((x) => x.name);
  if (chose.length) facts.push(`chose ${chose.join(", ")}`);
  const content = isObj(c.content) ? c.content : {};
  facts.push(content.state === "kept" ? "content kept" : `metadata only (${content.state ?? "no content"})`);
  if (c.trace_id) facts.push(`trace ${c.trace_id}`);
  const err = c.error_code ? ` ${c.error_code}` : "";
  return `${c.id} ${when(c.started_at)} ${c.model} ${c.status_code}${err} ${c.finish_reason ?? "-"}: ${facts.filter(Boolean).join(", ")}`;
}

const NO_CALLS =
  "no kept model calls: prompt logging keeps calls only while the project's platform.capture_content setting is " +
  "model (it is off by default), for 7 days";

function scalarText(v: unknown): string {
  return typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : short(json(v), 120);
}

// The prompt and answer of a kept call: every string longer than max_field_chars is cut in the middle (as the call
// log itself cuts strings to keep a call within 256 KiB), never through a redaction marker, and the whole text stops
// at max_chars.

const REDACTION = /\[redacted:[a-z0-9_]+\]/g;

/** `s` cut to about `max` characters by removing its middle; a cut never splits a `[redacted:<kind>]` marker. */
export function cutMiddle(s: string, max: number): { text: string; cut: number } {
  if (s.length <= max) return { text: s, cut: 0 };
  let head = Math.ceil(max / 2);
  let tail = s.length - Math.floor(max / 2);
  for (const m of s.matchAll(REDACTION)) {
    const a = m.index ?? 0;
    const b = a + m[0].length;
    if (head > a && head < b) head = a; // the marker goes into the cut, whole
    if (tail > a && tail < b) tail = a; // the marker stays in the tail, whole
  }
  if (tail <= head) return { text: s, cut: 0 };
  return {
    text: `${s.slice(0, head)} [... ${int(tail - head)} characters cut ...] ${s.slice(tail)}`,
    cut: tail - head,
  };
}

/** A message's content as text: strings as they are, typed parts by their text, other parts by their type. */
function contentText(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map(contentText).filter(Boolean).join("\n");
  if (!isObj(c)) return c === undefined || c === null ? "" : String(c);
  if (typeof c.text === "string") return c.text;
  if (c.type === "tool_use") return `tool_use ${c.name ?? ""}(${json(c.input ?? {})})`;
  if (c.type === "tool_result") return `tool_result ${c.tool_use_id ?? ""}: ${contentText(c.content)}`;
  return `[${typeof c.type === "string" ? c.type : "part"}]`;
}

/** The items of the request in order, as `{label, text}`: chat messages, a Responses input, Messages' system. */
function promptItems(surface: unknown, req: Obj): Array<{ label: string; text: string }> {
  const items: Obj[] = [];
  if (surface === "responses") {
    if (typeof req.instructions === "string") items.push({ role: "instructions", content: req.instructions });
    if (typeof req.input === "string") items.push({ role: "user", content: req.input });
    else if (Array.isArray(req.input)) items.push(...req.input.filter(isObj));
  } else {
    if (req.system !== undefined) items.push({ role: "system", content: req.system });
    if (Array.isArray(req.messages)) items.push(...req.messages.filter(isObj));
  }
  return items.map((m) => {
    const label =
      m.role === "tool" && m.tool_call_id
        ? `tool ${m.tool_call_id}`
        : m.type === "function_call_output"
          ? `function_call_output ${m.call_id ?? ""}`.trimEnd()
          : String(m.role ?? m.type ?? "item");
    const parts: string[] = [];
    const body = contentText(m.content ?? m.output);
    if (body) parts.push(body);
    if (m.type === "function_call")
      parts.push(`${m.name ?? ""}(${typeof m.arguments === "string" ? m.arguments : json(m.arguments)})`);
    for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls.filter(isObj) : []) {
      const fn = isObj(tc.function) ? tc.function : tc;
      parts.push(
        `tool call ${fn.name ?? ""}(${typeof fn.arguments === "string" ? fn.arguments : json(fn.arguments ?? {})})`,
      );
    }
    return { label, text: parts.join("\n") };
  });
}

/** The names of the tools the request offered (chat, Responses and Messages shapes). */
function toolNames(req: Obj): string[] {
  return (Array.isArray(req.tools) ? req.tools.filter(isObj) : []).map((t) =>
    String((isObj(t.function) ? t.function.name : t.name) ?? t.type ?? "?"),
  );
}

const PROMPT_FIELDS = new Set(["messages", "input", "instructions", "system", "tools", "model", "stream"]);

/** The kept call as text, and how much was cut: header, answer, prompt, then media. */
export function promptAndAnswer(content: Obj, maxField: number): { text: string; cuts: number } {
  let cuts = 0;
  const cut = (s: string) => {
    const r = cutMiddle(s, maxField);
    if (r.cut) cuts++;
    return r.text;
  };
  const req = isObj(content.request) ? content.request : {};
  const out = isObj(content.output) ? content.output : {};
  const lines: string[] = [];
  lines.push(`answer (finish_reason ${out.finish_reason ?? "-"}):`);
  if (typeof out.text === "string" && out.text) lines.push(`  text: ${cut(out.text)}`);
  if (typeof out.reasoning === "string" && out.reasoning) lines.push(`  reasoning: ${cut(out.reasoning)}`);
  for (const tc of Array.isArray(out.tool_calls) ? out.tool_calls.filter(isObj) : [])
    lines.push(`  tool call ${tc.name}${tc.id ? ` (${tc.id})` : ""}: ${cut(String(tc.arguments ?? ""))}`);
  if (lines.length === 1) lines.push("  (no text and no tool calls)");
  const err = isObj(content.error) ? content.error : undefined;
  if (err) lines.push(`error: ${err.code ?? "error"}`);
  const items = promptItems(content.surface, req);
  const tools = toolNames(req);
  lines.push(
    `prompt: ${items.length} item${items.length === 1 ? "" : "s"}${tools.length ? `; tools offered (schemas not shown): ${tools.join(", ")}` : ""}`,
  );
  const settings = Object.entries(req)
    .filter(([k, v]) => !PROMPT_FIELDS.has(k) && v !== undefined && v !== null)
    .map(([k, v]) => `${k} ${scalarText(v)}`);
  if (settings.length) lines.push(`  settings: ${settings.join(", ")}`);
  items.forEach((m, i) => {
    lines.push(`  [${i + 1}] ${m.label}: ${cut(m.text)}`);
  });
  const media = Array.isArray(content.media) ? content.media.filter(isObj) : [];
  if (media.length)
    lines.push(
      `media (references, never the bytes): ${media
        .map((m) =>
          [m.type, m.media_type ?? (m.url ? "url" : ""), typeof m.bytes === "number" ? `${int(m.bytes)} B` : ""]
            .filter(Boolean)
            .join(" "),
        )
        .join("; ")}`,
    );
  return { text: lines.join("\n"), cuts };
}

// ---------------------------------------------------------------------------------------------------------------
// The tools

export const RUNNERS: Record<string, Runner> = {
  async requests_list(tool, args, io, ctx) {
    const page = await io.request(buildRequest(tool, args), ctx.signal);
    const rows = listOf(page);
    const next = nextCursor(page);
    const lines = [
      rows.length
        ? `${rows.length} request${rows.length === 1 ? "" : "s"}, newest first:`
        : "no requests match (the log keeps 7 days; a request the edge answered itself is read by its ID with requests_get)",
    ];
    for (const r of rows) lines.push(...requestLines(r));
    if (next) lines.push(`more: call again with cursor ${next}`);
    return text(clip(lines.join("\n")), isObj(page) ? page : undefined);
  },

  async requests_get(tool, args, io, ctx) {
    const r = await io.request(buildRequest(tool, args), ctx.signal);
    if (!isObj(r)) return text(clip(json(r)));
    const records = await maybe(ctx, () =>
      io.request(
        requestFor("platformListUsageRecords", [], { query: { request_id: args.request_id, limit: 100 } }),
        ctx.signal,
      ),
    );
    const usage = isFailure(records) ? undefined : sumUsage(listOf(records));
    const lines = [`${r.id}: ${r.method} ${short(r.path, 200)}, ${r.status_code} in ${ms(r.duration_ms)}`];
    const bytes = `${int(Number(r.request_bytes ?? 0))} B in, ${int(Number(r.response_bytes ?? 0))} B out`;
    const who = [
      `source ${r.source}`,
      r.key_id ? `key ${r.key_id}` : "",
      r.sandbox_id ? `sandbox ${r.sandbox_id}` : "",
    ];
    // `machine`; `node` from a server before it.
    const machine = r.machine ?? r.node;
    const path = `connection ${r.connection}${machine ? `, machine ${machine}` : ", answered by the API"}`;
    const op = r.operation_id ? `${r.operation_id}${r.product ? ` (${r.product})` : ""}` : "";
    lines.push([`started ${r.started_at}`, op, who.filter(Boolean).join(" "), path, bytes].filter(Boolean).join("; "));
    if (r.trace_id) lines.push(`trace ${r.trace_id} (traces_get shows every call of it)`);
    if (failed(r)) lines.push(`failed: ${r.error_code ?? "error"}${r.error_detail ? `: ${r.error_detail}` : ""}`);
    const phases = Array.isArray(r.phases) ? r.phases.filter(isObj) : [];
    if (phases.length) {
      lines.push("timing:");
      const w = Math.max(...phases.map((p) => String(p.name).length));
      for (const p of phases) lines.push(`  ${String(p.name).padEnd(w)} ${ms(p.duration_ms)}`);
    }
    lines.push(
      isFailure(records)
        ? `usage: not read (${records.failed})`
        : `usage: ${usage?.length ? usageText(usage) : "none recorded (yet: nodes report usage within a minute)"}`,
    );
    if (r.product === "infer") lines.push(`llm_calls_get ${r.id} shows the model call, if prompt logging kept it`);
    return text(clip(lines.join("\n")), usage ? { ...r, usage } : r);
  },

  async traces_list(tool, args, io, ctx) {
    const page = await io.request(buildRequest(tool, args), ctx.signal);
    const turns = listOf(page);
    const next = nextCursor(page);
    const cut = isObj(page) && page.truncated === true;
    const back = isObj(page) && cut ? ` back to ${when(page.searched_to)}` : "";
    const lines = [
      turns.length
        ? `${turns.length} turn${turns.length === 1 ? "" : "s"}${back}, newest first:`
        : `no turns match${back} (the log keeps 7 days; a call made outside a turn is in requests_list)`,
    ];
    for (const t of turns) lines.push(...turnLines(t));
    if (next) lines.push(`${cut ? "there may be more" : "more"}: call again with cursor ${next}`);
    if (turns.length) lines.push("traces_get <trace id> shows every call of one");
    return text(clip(lines.join("\n")), isObj(page) ? page : undefined);
  },

  async traces_get(tool, args, io, ctx) {
    const trace = await io.request(buildRequest(tool, args), ctx.signal);
    if (!isObj(trace)) return text(clip(json(trace)));
    const spans = Array.isArray(trace.spans) ? trace.spans.filter(isObj) : [];
    // The model, tokens and chosen tools of the trace's kept model calls (prompt logging), when it kept any.
    const calls = new Map<string, Obj>();
    if (spans.some((s) => s.kind === "model")) {
      const kept = await maybe(ctx, () =>
        io.request(requestFor("platformListLlmCalls", [], { query: { trace_id: trace.id, limit: 100 } }), ctx.signal),
      );
      for (const c of listOf(kept)) if (typeof c.id === "string") calls.set(c.id, c);
    }
    const counts = isObj(trace.counts) ? trace.counts : {};
    const errors = Number(counts.errors ?? spans.filter((s) => s.status === "error").length);
    // A call's failure before that of the customer's own step around it.
    const firstCall = spans.findIndex((s) => s.status === "error" && s.kind !== "code");
    const firstErr = firstCall >= 0 ? firstCall : spans.findIndex((s) => s.status === "error");
    const kinds = spans.map((s) => String(s.kind));
    const head = [
      `trace ${trace.id}${trace.name ? ` ${json(short(trace.name, 100))}` : ""}: ${trace.status}, ${ms(trace.duration_ms)}, ${spans.length} span${spans.length === 1 ? "" : "s"} (${kindSummary(kinds)})`,
    ];
    if (errors) head.push(`${errors} failed${firstErr >= 0 ? ` (first: #${firstErr + 1})` : ""}`);
    if (typeof trace.harness_ms === "number") head.push(`${ms(trace.harness_ms)} with no call in flight`);
    const lines = [head.join(", ")];
    const tags = [
      trace.client ? `from ${trace.client}` : "",
      trace.conversation_id ? `conversation ${trace.conversation_id}` : "",
      trace.subject ? `subject ${trace.subject}` : "",
      trace.app ? `app ${trace.app}` : "",
      trace.service ? `service ${trace.service}` : "",
      trace.deploy ? `deploy ${trace.deploy}` : "",
    ].filter(Boolean);
    const usage = usageText(usageOf(trace.usage));
    const cost = usage ? usd(trace.cost_usd) : "";
    lines.push(
      [`started ${trace.started_at}`, ...tags, usage ? `usage ${usage}` : "", cost ? `cost ${cost}` : ""]
        .filter(Boolean)
        .join("; "),
    );
    const max = intArg(args, "max_spans", 25, 1, 300);
    const from = intArg(args, "from_span", 1, 1, 1300);
    const window = spans.slice(from - 1, from - 1 + max);
    const to = from - 1 + window.length;
    const manySandboxes = new Set(spans.map((s) => s.sandbox_id).filter(Boolean)).size > 1;
    // A span made for another span of the trace (an MCP product tool's request) names that span's number.
    const numberOf = new Map<string, number>();
    spans.forEach((s, i) => {
      if (typeof s.span_id === "string" && !numberOf.has(s.span_id)) numberOf.set(s.span_id, i + 1);
    });
    const parentOf = (s: Obj) =>
      typeof s.parent_span_id === "string" && s.parent_span_id !== s.span_id
        ? numberOf.get(s.parent_span_id)
        : undefined;
    if (window.length) {
      lines.push(
        `spans ${from}-${to} of ${spans.length} in start order (offset from the first call, duration${trace.nested === true ? "; a call made for another says which" : ""}):`,
      );
      window.forEach((s, i) => {
        lines.push(...spanLines(s, from + i, calls.get(String(s.request_id)), manySandboxes, parentOf(s)));
      });
    } else lines.push(`no spans from #${from}: the trace has ${spans.length}`);
    const rest: string[] = [];
    if (from > 1) rest.push(`spans 1-${from - 1} not shown: call again with from_span 1`);
    if (to < spans.length) rest.push(`spans ${to + 1}-${spans.length} not shown: call again with from_span ${to + 1}`);
    if (trace.truncated === true) rest.push("the trace read stopped at its 300-request cap");
    lines.push(...rest.map((r) => `(${r})`));
    lines.push(
      "requests_get <request id> shows a call's timing; llm_calls_get_prompt_and_answer a kept model call's prompt",
    );
    return text(clip(lines.join("\n")), {
      id: trace.id,
      name: trace.name ?? null,
      conversation_id: trace.conversation_id ?? null,
      subject: trace.subject ?? null,
      metadata: trace.metadata ?? null,
      client: trace.client ?? null,
      models: trace.models ?? [],
      status: trace.status,
      started_at: trace.started_at,
      duration_ms: trace.duration_ms,
      harness_ms: trace.harness_ms,
      app: trace.app ?? null,
      service: trace.service ?? null,
      counts: trace.counts,
      usage: trace.usage,
      cost_usd: trace.cost_usd ?? null,
      truncated: trace.truncated,
      from_span: from,
      spans: window.map((s, i) => ({
        n: from + i,
        request_id: s.request_id,
        kind: s.kind,
        name: s.name,
        status_code: s.status_code,
        error_code: s.error_code ?? null,
        ...(s.error_detail ? { error_detail: s.error_detail } : {}),
        offset_ms: s.offset_ms,
        duration_ms: s.duration_ms,
        ...(parentOf(s) ? { parent: parentOf(s) } : {}),
        usage: s.usage,
        model: s.model ?? calls.get(String(s.request_id))?.model ?? null,
      })),
    });
  },

  async llm_calls_list(tool, args, io, ctx) {
    const page = await io.request(buildRequest(tool, args), ctx.signal);
    const rows = listOf(page);
    const next = nextCursor(page);
    const lines = [
      rows.length ? `${rows.length} kept model call${rows.length === 1 ? "" : "s"}, newest first:` : NO_CALLS,
    ];
    for (const c of rows) lines.push(callLine(c));
    if (next) lines.push(`more: call again with cursor ${next}`);
    if (rows.length)
      lines.push("llm_calls_get_prompt_and_answer <request id> reads one's prompt and answer (platform:content:read)");
    return text(clip(lines.join("\n")), isObj(page) ? page : undefined);
  },

  async llm_calls_get(tool, args, io, ctx) {
    const c = await io.request(buildRequest(tool, args), ctx.signal);
    if (!isObj(c)) return text(clip(json(c)));
    const t = isObj(c.tokens) ? c.tokens : {};
    const timing = isObj(c.timing) ? c.timing : {};
    const content = isObj(c.content) ? c.content : {};
    const capture = isObj(c.capture) ? c.capture : {};
    const params = isObj(c.params) ? Object.entries(c.params).map(([k, v]) => `${k} ${scalarText(v)}`) : [];
    const offered = Array.isArray(c.tools) ? c.tools.map(String) : [];
    const chose = (Array.isArray(c.tool_calls) ? c.tool_calls.filter(isObj) : []).map(
      (x) => `${x.name}${x.id ? ` (${x.id})` : ""}`,
    );
    const lines = [
      `model call ${c.id}: ${c.model} on ${c.surface} (${c.route}${c.stream ? ", streamed" : ""}), ${c.status_code} ${c.finish_reason ?? "-"}, started ${c.started_at}`,
      `tokens ${int(Number(t.input ?? 0))} in (${int(Number(t.cached ?? 0))} cached), ${int(Number(t.output ?? 0))} out; time ${typeof timing.ttft_ms === "number" ? `ttft ${ms(timing.ttft_ms)}, ` : ""}total ${ms(timing.total_ms)}`,
    ];
    if (params.length) lines.push(`settings: ${params.join(", ")}`);
    if (offered.length || chose.length)
      lines.push(`tools offered: ${offered.join(", ") || "none"}; chose: ${chose.join(", ") || "none"}`);
    if (c.error_code) lines.push(`error: ${c.error_code}`);
    const red = isObj(content.redactions) ? Object.entries(content.redactions) : [];
    const kept =
      content.state === "kept"
        ? `content kept: ${int(Number(content.bytes ?? 0))} B${red.length ? `, redacted ${red.map(([k, n]) => `${k} ${n}`).join(", ")}` : ""}${content.truncated ? ", long strings cut to fit 256 KiB" : ""}, until ${content.expires_at}; llm_calls_get_prompt_and_answer reads it (needs platform:content:read)`
        : `content not kept (${content.state ?? "unknown"}): metadata only`;
    lines.push(kept);
    const refs = [
      `capture ${capture.value ?? "-"} (from ${capture.from ?? "-"})`,
      c.trace_id ? `trace ${c.trace_id}` : "",
      c.sandbox_id ? `sandbox ${c.sandbox_id}` : "",
      c.key_id ? `key ${c.key_id}` : "",
      c.replay_of ? `replay of ${c.replay_of}` : "",
    ].filter(Boolean);
    lines.push(refs.join("; "));
    return text(clip(lines.join("\n")), c);
  },

  async llm_calls_get_prompt_and_answer(tool, args, io, ctx) {
    const content = await io.request(buildRequest(tool, args), ctx.signal);
    if (!isObj(content)) return text(clip(json(content), 2000));
    const maxChars = intArg(args, "max_chars", 12_000, 1000, 100_000);
    const maxField = intArg(args, "max_field_chars", 2000, 200, 100_000);
    const body = promptAndAnswer(content, maxField);
    const req = isObj(content.request) ? content.request : {};
    const head = [
      `model call ${content.id} (${content.surface}${typeof req.model === "string" ? `, ${req.model}` : ""}): its prompt and answer as kept; known key shapes read [redacted:<kind>]`,
    ];
    if (body.cuts)
      head.push(
        `(${body.cuts} string${body.cuts === 1 ? "" : "s"} over ${int(maxField)} characters cut in the middle: raise max_field_chars to read more)`,
      );
    const whole = `${head.join("\n")}\n${body.text}`;
    const out =
      whole.length <= maxChars
        ? whole
        : `${whole.slice(0, maxChars)}\n\n[stopped at ${int(maxChars)} of ${int(whole.length)} characters: call again with a larger max_chars (at most 100,000)]`;
    return text(out, {
      id: content.id,
      surface: content.surface,
      chars: whole.length,
      returned_chars: Math.min(whole.length, maxChars),
      fields_cut: body.cuts,
      stopped: whole.length > maxChars,
    });
  },

  async scores_summary(tool, args, io, ctx) {
    const s = await io.request(buildRequest(tool, args), ctx.signal);
    if (!isObj(s)) return text(clip(json(s)));
    const rows = listOf(s);
    const score = (v: unknown) => (typeof v === "number" ? String(Number(v.toFixed(2))) : "none");
    const lines = [
      rows.length
        ? `scores of the last ${s.range}, from 0 to 1:`
        : "no scores: the project has no scorer, and none were sent",
    ];
    for (const r of rows) {
      const points = (Array.isArray(r.points) ? r.points : []).filter(isObj).filter((p) => p.average !== null);
      const alert = isObj(r.alert) ? r.alert : null;
      lines.push(
        `${r.scorer} (${r.type}): ${score(r.average)} from ${int(Number(r.scored))} turns, ${score(r.previous_average)} in the ${s.range} before${Number(r.unscored) ? `, ${int(Number(r.unscored))} not scored` : ""}`,
      );
      if (points.length)
        lines.push(
          `  by ${s.bucket}: ${points.map((p) => `${String(p.at).slice(5, s.bucket === "hour" ? 13 : 10)} ${score(p.average)}`).join(", ")}`,
        );
      if (alert)
        lines.push(
          `  alert under ${alert.below}: ${alert.state === "waiting" ? "waiting for 20 scored turns in 24 hours" : alert.state}`,
        );
    }
    if (rows.length) lines.push("times are UTC; traces_get shows a turn's own scores");
    return text(clip(lines.join("\n")), s);
  },

  async datasets_add_turn(tool, args, io, ctx) {
    const expected = typeof args.expected === "string" && args.expected ? args.expected : undefined;
    const body = { from: { trace_id: args.trace_id }, ...(expected === undefined ? {} : { expected }) };
    const item = await io.request(requestFor(tool.operationId, [args.name], { body }), ctx.signal);
    if (!isObj(item)) return text(clip(json(item)));
    const lines = [`saved as ${item.id} in ${item.dataset}`, ...itemLines(item, 1000)];
    if (item.expected === null)
      lines.push(
        "The expected answer is empty. Ask a person what the right answer is and call again with expected; do not fill in the agent's own.",
      );
    return text(clip(lines.join("\n")), itemRef(item));
  },

  async datasets_list_items(tool, args, io, ctx) {
    const page = await io.request(buildRequest(tool, args), ctx.signal);
    const items = listOf(page);
    const next = nextCursor(page);
    const max = intArg(args, "max_field_chars", 1000, 200, 100_000);
    const lines = [items.length ? `${items.length} test case${items.length === 1 ? "" : "s"}:` : "no test cases"];
    for (const i of items) lines.push(`${i.id}`, ...itemLines(i, max));
    if (next) lines.push(`more: call again with cursor ${next}`);
    return text(clip(lines.join("\n")), { items: items.map(itemRef), next_cursor: next ?? null });
  },
};

/** A test case in a few lines: its input, what is expected, and apart from it what the agent said. */
function itemLines(item: Obj, max: number): string[] {
  const cut = (v: unknown) => cutMiddle(typeof v === "string" ? v : json(v), max).text;
  const messages = Array.isArray(item.input) && item.input.length > 0 && item.input.every((m) => isObj(m) && m.role);
  const lines = messages
    ? (item.input as Obj[]).map((m) => `  ${m.role}: ${cut(contentText(m.content))}`)
    : [`  input: ${cut(item.input)}`];
  lines.push(`  expected: ${item.expected === null ? "(empty)" : cut(item.expected)}`);
  if (typeof item.answer === "string") lines.push(`  the agent said: ${cut(item.answer)}`);
  if (isObj(item.source) && item.source.truncated === true) lines.push("  (the input was kept with long texts cut)");
  return lines;
}

/** What names a test case, without its content. */
const itemRef = (item: Obj): Obj => ({
  id: item.id,
  dataset: item.dataset,
  has_expected: item.expected !== null,
  trace_id: isObj(item.source) ? (item.source.trace_id ?? null) : null,
});
