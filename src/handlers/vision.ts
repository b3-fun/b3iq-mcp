// Vision tool handlers of the MCP tool runtime: what each vision tool
// sends and how it answers, beyond one plain request. src/table.ts merges every product's
// RUNNERS.

import type { McpTableTool } from "../table-types.ts";
import {
  buildRequest,
  type ContentBlock,
  clip,
  invalid,
  isObj,
  json,
  MAX_TEXT,
  numArg,
  type Obj,
  pageReport,
  type Runner,
  requestFor,
  screenshotBlock,
  startOrContinue,
  type ToolContext,
  type ToolIO,
  type ToolResult,
  text,
} from "./_common.ts";

/** A job with pages (a crawl, a batch): start or continue it, wait, then read its pages as Markdown. */
async function pagedJob(
  kind: "crawl" | "batch",
  tool: McpTableTool,
  args: Obj,
  io: ToolIO,
  ctx: ToolContext,
): Promise<ToolResult> {
  const job = await startOrContinue(tool, args, io, ctx);
  const prog = isObj(job.progress) ? job.progress : undefined;
  const head = `${kind} ${job.id}: ${job.status}${prog ? ` (${prog.completed}/${prog.total ?? "?"} pages)` : ""}`;
  if (job.status !== "succeeded" && job.status !== "running") return text(head, job);
  const per = numArg(args, "max_chars_per_page", 4000);
  const pagesOp = tool.continueWith?.pages;
  const pages: string[] = [];
  let cursor: string | undefined;
  while (pagesOp && pages.length < 500) {
    const page = (await io.request(
      requestFor(pagesOp.operationId, [job.id], { query: { limit: 100, ...(cursor ? { cursor } : {}) } }),
      ctx.signal,
    )) as { data?: Obj[]; next_cursor?: string | null };
    for (const p of page.data ?? []) {
      const scrape = isObj(p.scrape) ? p.scrape : {};
      const err = isObj(p.error) ? p.error : {};
      pages.push(
        `## ${p.url}\n${p.status === "succeeded" ? clip(String(scrape.markdown ?? ""), per) : `failed: ${err.detail ?? ""}`}`,
      );
      if (pages.length >= 500) break;
    }
    cursor = page.next_cursor ?? undefined;
    if (!cursor) break;
  }
  return text(clip([head, ...pages].join("\n\n")), {
    id: job.id,
    status: job.status,
    progress: job.progress,
    pages: pages.length,
  });
}

/**
 * Browsers routes a document to Parse: a scrape that read a PDF (its answer has
 * `pdf`) says that parse_document reads it, at the URL the page ended on, with its tables, blocks and scanned pages.
 * Only where parse_document is listed to the caller (the hosted server lists it to a key with parse:run; the stdio
 * server, which lists it to every key, first checks once that the key can use Parse): without it the answer
 * is as it was. For scanned pages it asks for mode auto only when the node lists auto available now
 * (GET /v1/parse/formats); otherwise fast, saying the scanned pages need a parse GPU. Null for any other page.
 */
export async function parseOffer(page: Obj, ctx: ToolContext, io: ToolIO): Promise<string | null> {
  if (!isObj(page.pdf) || !ctx.listed?.("parse_document")) return null;
  // The stdio server lists parse_document to every key: it names it only to a key that can use Parse.
  if (ctx.parseUsable && !(await ctx.parseUsable(ctx.signal))) return null;
  const pdf = page.pdf;
  const url =
    typeof page.final_url === "string" && page.final_url
      ? page.final_url
      : typeof page.url === "string"
        ? page.url
        : "";
  if (!url) return null;
  const input = `input {"url": ${JSON.stringify(url)}}`;
  const scanned = Array.isArray(pdf.no_text_pages) ? pdf.no_text_pages.length : 0;
  const pages = typeof pdf.pages === "number" ? `${pdf.pages} pages` : "a PDF";
  if (scanned === 0)
    return `This URL is a document (${pages}): call parse_document with ${input} for its tables and blocks with their boxes.`;
  let auto = false;
  let reason = "";
  try {
    // Five seconds at most: a formats read that takes longer counts as auto not available.
    const timeout = AbortSignal.timeout(5000);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
    const formats = (await io.request(requestFor("parseListFormats", []), signal)) as Obj;
    const modes = Array.isArray(formats.modes) ? (formats.modes as Obj[]) : [];
    const m = modes.find((x) => x.mode === "auto");
    auto = m?.available === true;
    reason = typeof m?.reason === "string" ? ` (${m.reason})` : "";
  } catch {
    auto = false;
  }
  const what = `${pages}, ${scanned} scanned with no text layer`;
  return auto
    ? `This URL is a document (${what}): call parse_document with ${input} and mode "auto" to read the scanned pages with the GPU model.`
    : `This URL is a document (${what}): parse_document with ${input} reads its text layer in mode "fast"; reading the scanned pages isn't available on this node now${reason}.`;
}

export const RUNNERS: Record<string, Runner> = {
  async vision_scrape(tool, args, io, ctx) {
    const page = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    const max = numArg(args, "max_chars", MAX_TEXT);
    const cache = isObj(page.cache) ? page.cache : {};
    // XT-7: a wall, an error page or a warning leads the text under the response's own field names (render's
    // screenshot text reads the same); a clean page adds nothing.
    const report = pageReport(page);
    const parts: string[] = [
      ...(report ? [report] : []),
      `${page.status_code} ${page.final_url} (${page.tier}, cache ${cache.state})`,
    ];
    const toParse = await parseOffer(page, ctx, io);
    if (toParse) parts.push(toParse);
    const meta = isObj(page.metadata) ? page.metadata : {};
    const title = typeof meta.title === "string" ? meta.title.trim() : "";
    const md = typeof page.markdown === "string" ? page.markdown.trimStart() : "";
    if (title && !md.startsWith(`# ${title}`)) parts.push(`# ${title}`);
    for (const k of ["markdown", "text", "html", "raw_html"])
      if (typeof page[k] === "string") parts.push(page[k] as string);
    if (page.json !== undefined) parts.push(json(page.json));
    if (Array.isArray(page.links) && page.links.length) parts.push(`Links:\n${page.links.join("\n")}`);
    const content: ContentBlock[] = [{ type: "text", text: clip(parts.join("\n\n"), max) }];
    const image = screenshotBlock(page.screenshot);
    if (image) content.push(image);
    const { markdown: _m, html: _h, raw_html: _r, text: _t, screenshot, ...rest } = page;
    // The image travels as its block; the structured result keeps what describes it.
    const shotInfo = isObj(screenshot)
      ? { format: screenshot.format, width: screenshot.width, height: screenshot.height }
      : undefined;
    return { content, structuredContent: shotInfo ? { ...rest, screenshot: shotInfo } : rest };
  },

  async vision_map(tool, args, io, ctx) {
    const r = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    const links = (Array.isArray(r.links) ? r.links : []) as Array<{ url: string; title?: string }>;
    const lines = links.map((l) => (l.title ? `${l.url}  ${l.title}` : l.url));
    return text(clip(`${links.length} URLs\n${lines.join("\n")}`), { url: r.url, links });
  },

  async vision_search(tool, args, io, ctx) {
    const r = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    const results = (Array.isArray(r.results) ? r.results : []) as Obj[];
    const per = numArg(args, "max_chars_per_result", 4000);
    const blocks = results.map((h) => {
      const desc = typeof h.description === "string" ? `\n${h.description}` : "";
      const head = `${h.position}. ${h.title}\n${h.url}${desc}`;
      const scrape = isObj(h.scrape) ? h.scrape : undefined;
      const err = isObj(h.error) ? h.error : undefined;
      if (scrape) return `${head}\n\n${clip(String(scrape.markdown ?? ""), per)}`;
      if (err) return `${head}\nnot scraped: ${String(err.detail ?? err.code ?? "")}`;
      return head;
    });
    // The structured result keeps each result's link and error; the pages travel in the text.
    const listed = results.map(({ scrape: _s, ...rest }) => rest);
    const warnings = Array.isArray(r.warnings) ? r.warnings : [];
    const head = `${results.length} results for "${String(r.query ?? "")}"`;
    return text(clip([head, ...warnings.map(String), ...blocks].join("\n\n")), {
      query: r.query,
      results: listed,
      ...(warnings.length ? { warnings } : {}),
    });
  },

  vision_crawl(tool, args, io, ctx) {
    if (!args.job_id && !args.url) throw invalid("give url (start a crawl) or job_id (continue one)", "/url");
    return pagedJob("crawl", tool, args, io, ctx);
  },

  vision_batch(tool, args, io, ctx) {
    if (!args.job_id && !(Array.isArray(args.urls) && args.urls.length))
      throw invalid("give urls (start a batch) or job_id (continue one)", "/urls");
    return pagedJob("batch", tool, args, io, ctx);
  },

  async vision_act(tool, args, io, ctx) {
    const given = (Array.isArray(args.actions) ? args.actions : []) as Obj[];
    const url = typeof args.url === "string" && args.url ? args.url : undefined;
    const actions: Obj[] = [...(url ? [{ kind: "navigate", url }] : []), ...given];
    if (!actions.length) throw invalid("give url or actions", "/actions");
    if (!actions.some((s) => s.kind === "markdown" || s.kind === "screenshot")) actions.push({ kind: "markdown" });
    let sid = typeof args.session_id === "string" && args.session_id ? args.session_id : undefined;
    const created = !sid;
    const profile = typeof args.profile === "string" && args.profile ? args.profile : undefined;
    if (sid && profile) throw invalid("profile loads into a new session; leave out session_id or profile", "/profile");
    if (!sid) {
      const s = (await io.request(
        requestFor("visionCreateSession", [], { body: { timeout_s: 600, ...(profile ? { profile } : {}) } }),
        ctx.signal,
      )) as Obj;
      sid = String(s.id);
    }
    try {
      const r = (await io.request(
        requestFor(tool.operationId, [sid], {
          body: { actions, continue_on_error: args.continue_on_error === true },
        }),
        ctx.signal,
      )) as { ok?: boolean; results?: Obj[] };
      const results = r.results ?? [];
      const content: ContentBlock[] = [];
      const lines: string[] = [`session ${sid}: ${r.ok ? "ok" : "an action failed"}`];
      results.forEach((s, i) => {
        const err = isObj(s.error) ? s.error : undefined;
        lines.push(
          `${i}. ${s.kind} ${s.status}${s.url ? ` ${s.url}` : ""}${err ? ` (${err.code}: ${err.detail})` : ""}`,
        );
        // A step's warnings (a screenshot cut at the 16,384 px limit, a Markdown read of the whole page) say
        // what the image or text leaves out.
        if (Array.isArray(s.warnings)) for (const w of s.warnings) lines.push(`   warning: ${String(w)}`);
        if (typeof s.markdown === "string" && s.markdown) lines.push(clip(s.markdown, 50_000));
        if (s.value !== undefined) lines.push(json(s.value));
        const image = screenshotBlock(s.screenshot);
        if (image) {
          content.push(image);
          lines.push(`   (the screenshot follows as image ${content.length})`);
        }
      });
      content.unshift({ type: "text", text: clip(lines.join("\n")) });
      return {
        content,
        structuredContent: {
          session_id: sid,
          ok: r.ok,
          results: results.map(({ screenshot, ...x }) =>
            isObj(screenshot)
              ? { ...x, screenshot: { format: screenshot.format, width: screenshot.width, height: screenshot.height } }
              : x,
          ),
        },
        isError: !r.ok,
      };
    } finally {
      if (created && args.keep_session !== true) {
        await io.request(requestFor("visionCloseSession", [sid]), undefined).catch(() => undefined);
      }
    }
  },
};
