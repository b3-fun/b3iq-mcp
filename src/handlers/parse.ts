// Parse tool handlers of the MCP tool runtime: what parse_document
// sends and how it answers. The Markdown (or the text or HTML asked for instead) travels in the text, cut to
// max_chars; the structured content carries the parse's facts, and its pages' blocks when the call asked for them.
// src/table.ts merges every product's RUNNERS.

import { clip, invalid, isObj, numArg, type Obj, type Runner, startOrContinue, text } from "./_common.ts";

/** The first line of a parse's answer: its id, status, mode and the pages it billed. */
export function parseHead(p: Obj): string {
  const usage = isObj(p.usage) ? p.usage : {};
  const input = isObj(p.input) ? p.input : {};
  const billed = typeof usage.pages_billed === "number" ? `, ${usage.pages_billed} pages billed` : "";
  const ocr = typeof usage.ocr_pages === "number" && usage.ocr_pages > 0 ? ` (${usage.ocr_pages} by the model)` : "";
  const name = typeof input.filename === "string" && input.filename ? ` ${input.filename}` : "";
  return `parse ${p.id}${name}: ${p.status} (mode ${p.mode}${billed}${ocr})`;
}

/** The formats that put a text in the result: a call asking for none of them (blocks alone) gets the Markdown too. */
const TEXTS = ["markdown", "text", "html"];

/**
 * `args` with markdown added to a `formats` that holds no text format. The API reads `formats` as the whole list, so
 * blocks alone would answer no text, and a client older than structured content would get nothing for its pages.
 */
export function withText(args: Obj): Obj {
  const f = args.formats;
  if (!Array.isArray(f) || f.some((x) => TEXTS.includes(String(x)))) return args;
  return { ...args, formats: [...f, "markdown"] };
}

export const RUNNERS: Record<string, Runner> = {
  async parse_document(tool, args, io, ctx) {
    if (!args.job_id && !isObj(args.input))
      throw invalid("give input (start a parse) or job_id (continue one)", "/input");
    const job = (await startOrContinue(tool, withText(args), io, ctx)) as Obj;
    const head = parseHead(job);
    const facts: Obj = {
      id: job.id,
      status: job.status,
      mode: job.mode,
      input: job.input,
      usage: job.usage,
      ...(job.error ? { error: job.error } : {}),
      ...(Array.isArray(job.warnings) && job.warnings.length ? { warnings: job.warnings } : {}),
      ...(job.expires_at ? { expires_at: job.expires_at } : {}),
    };
    if (job.status === "queued" || job.status === "running")
      return text(`${head}\nStill reading: call parse_document again with job_id ${job.id}.`, facts);
    if (job.status !== "succeeded") {
      const err = isObj(job.error) ? job.error : {};
      const reason = typeof err.reason === "string" ? ` (${err.reason})` : "";
      return text(`${head}\n${String(err.code ?? "failed")}${reason}: ${String(err.detail ?? "")}`.trimEnd(), facts);
    }
    const result = isObj(job.result) ? job.result : {};
    const warnings = Array.isArray(job.warnings) ? job.warnings.map((w) => `warning: ${String(w)}`) : [];
    // The text asked for: the Markdown, else the plain text or the HTML (formats replaces the default markdown).
    const body = [result.markdown, result.text, result.html].find((t): t is string => typeof t === "string") ?? "";
    const max = numArg(args, "max_chars", 100_000);
    const pages = Array.isArray(result.pages) ? (result.pages as Obj[]) : [];
    const blocks = pages.some((p) => Array.isArray(p.blocks));
    return text([head, ...warnings, clip(body, max)].join("\n\n"), {
      ...facts,
      pages: pages.length,
      ...(blocks ? { result: { pages: pages.map(({ markdown: _md, ...rest }) => rest) } } : {}),
    });
  },
};
