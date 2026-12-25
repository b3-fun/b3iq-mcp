// Render tool handlers of the MCP tool runtime: what each render tool
// sends and how it answers, beyond one plain request. src/table.ts merges every product's
// RUNNERS.

import {
  buildRequest,
  type ContentBlock,
  invalid,
  isObj,
  type Obj,
  pageReport,
  type Runner,
  requestFor,
  startOrContinue,
  type ToolIO,
  type ToolResult,
  text,
  toBase64,
} from "./_common.ts";

/** The image content block of an artifact URL, when the server can fetch artifacts (undefined otherwise). */
async function imageOf(
  url: string | undefined,
  contentType: unknown,
  io: ToolIO,
  signal: AbortSignal | undefined,
): Promise<ContentBlock | undefined> {
  if (!url || !io.fetchBytes) return undefined;
  const got = await io.fetchBytes(url, signal).catch(() => undefined);
  if (!got) return undefined;
  return {
    type: "image",
    data: toBase64(got.bytes),
    mimeType: (typeof contentType === "string" ? contentType : got.contentType) ?? "image/png",
  };
}

/**
 * The text of a screenshot answer: size and format, the image link, then what the site answered and what the clean
 * capture did (render.3, XT-7: the response's own field names, so a model reads the same words in JSON and text).
 */
export function screenshotText(shot: Obj, url: string | undefined): string {
  const lines = [`${shot.width}x${shot.height} ${shot.format}${url ? `\n${url}` : ""}`];
  // XT-7: the same lines vision_scrape leads with (pageReport): `status_code 404 · page_state error (status)`, then
  // one `warning: ...` per warning; nothing for a clean page.
  const report = pageReport(shot);
  if (report) lines.push(report);
  const removed = (Array.isArray(shot.overlays_removed) ? shot.overlays_removed : []).filter(isObj);
  if (removed.length > 0) {
    lines.push(`overlays_removed ${removed.map((r) => `${r.kind} ${r.signal} x${r.count}`).join(", ")}`);
  }
  return lines.join("\n");
}

/**
 * The text of an inspection answer: its summary lines (the same events as `report` and `trace`), then the sheet's
 * size and token cost, its link, and what the site answered when it was not a 2xx or the answer has warnings (the
 * lines pageReport shares with vision_scrape). The whole answer is the structured content.
 */
export function inspectionText(ins: Obj): string {
  const lines = (Array.isArray(ins.summary) ? ins.summary : []).filter((l): l is string => typeof l === "string");
  const sheet = isObj(ins.sheet) ? ins.sheet : undefined;
  const art = sheet && isObj(sheet.artifact) ? sheet.artifact : undefined;
  if (sheet) lines.push(`sheet ${sheet.width}x${sheet.height}, ${sheet.tokens} tokens`);
  if (typeof art?.url === "string") lines.push(art.url);
  const source = isObj(ins.source) ? ins.source : {};
  const report = pageReport({ status_code: source.status_code, warnings: ins.warnings });
  if (report) lines.push(report);
  return lines.join("\n");
}

/**
 * The text of a review set: its summary lines (the totals, then each shot that changed, failed or has an
 * issue), the sheet's size and token cost and its link, and each changed shot's diff image link. The whole answer is
 * the structured content.
 */
export function reviewText(set: Obj): string {
  const lines = (Array.isArray(set.summary) ? set.summary : []).filter((l): l is string => typeof l === "string");
  const sheet = isObj(set.sheet) ? set.sheet : undefined;
  const art = sheet && isObj(sheet.artifact) ? sheet.artifact : undefined;
  if (sheet) lines.push(`sheet ${sheet.width}x${sheet.height}, ${sheet.tokens} tokens`);
  if (typeof art?.url === "string") lines.push(art.url);
  for (const s of (Array.isArray(set.shots) ? set.shots : []).filter(isObj)) {
    const d = isObj(s.diff) ? s.diff : undefined;
    const da = d && isObj(d.artifact) ? d.artifact : undefined;
    if (d?.status === "changed" && typeof da?.url === "string") lines.push(`diff ${s.key}: ${da.url}`);
  }
  return lines.join("\n");
}

/** A beat as one line: `title: say [steps]`. */
function beatLine(b: unknown): string {
  if (!isObj(b)) return "";
  const steps = (Array.isArray(b.do) ? b.do : []).filter(isObj).map((s) => {
    const t = isObj(s.target) ? s.target : {};
    const what = t.role ? `${t.role} ${JSON.stringify(t.name ?? "")}` : JSON.stringify(t.text ?? t.selector ?? "");
    return s.kind === "type" ? `type ${JSON.stringify(s.text ?? "")} into ${what}` : `${s.kind} ${what}`;
  });
  const head = [b.title, b.say].filter((x) => typeof x === "string" && x).join(": ");
  return `${head} [${steps.join("; ")}]`;
}

/** What a goal-planned video's text adds: the state, then each planned beat; the advice when planning failed. */
const GOAL_ADVICE = "Give beats, or a goal that names something on that page.";

/**
 * A video's text: its status, its artifacts, the alias it was made with and the one that keeps it, its share, the
 * goal's state and planned beats, and its error. `goal_unplanned` reads `goal_unplanned (<reason>): <detail> <advice>`.
 */
export function videoText(v: Obj): string {
  const result = isObj(v.result) ? v.result : {};
  const arts = (Array.isArray(result.artifacts) ? result.artifacts : []) as Obj[];
  const lines = [`video ${v.id}: ${v.status}`, ...arts.map((a) => `${a.kind} ${a.url ?? ""}`)];
  if (typeof v.alias === "string") lines.push(`alias ${v.alias}`);
  if (typeof v.kept_by_alias === "string") lines.push(`kept while ${v.kept_by_alias} points at it`);
  // A share B3 took down says so; its page answers 451.
  if (isObj(v.share) && typeof v.share.url === "string")
    lines.push(`share ${v.share.url}${v.share.blocked === true ? " (taken down by B3: abuse@b3iq.org)" : ""}`);
  if (isObj(v.goal)) {
    const g = v.goal;
    const beats = Array.isArray(g.beats) ? g.beats : [];
    lines.push(`goal ${g.state}${beats.length ? `: ${beats.length} beats` : ""}${g.model ? ` (${g.model})` : ""}`);
    for (const b of beats) lines.push(`  ${beatLine(b)}`);
  }
  const err = isObj(v.error) ? v.error : undefined;
  if (err?.code === "goal_unplanned") lines.push(`goal_unplanned (${err.reason}): ${err.detail} ${GOAL_ADVICE}`);
  else if (err) lines.push(`${err.code}: ${err.detail}`);
  return lines.join("\n");
}

/** A video answer with its poster as an image once it succeeded (unless include_poster is false). */
async function videoResult(v: Obj, args: Obj, io: ToolIO, signal: AbortSignal | undefined): Promise<ToolResult> {
  const out = { ...text(videoText(v), v), isError: v.status === "failed" };
  const result = isObj(v.result) ? v.result : {};
  const arts = (Array.isArray(result.artifacts) ? result.artifacts : []) as Obj[];
  // The poster frame as an image, so a model sees what the video shows without downloading the MP4.
  const poster = arts.find((a) => a.kind === "poster");
  if (v.status === "succeeded" && poster && args.include_poster !== false) {
    const image = await imageOf(
      typeof poster.url === "string" ? poster.url : undefined,
      poster.content_type,
      io,
      signal,
    );
    if (image) out.content = [...out.content, image];
  }
  return out;
}

/** A share's text: its URLs and how long it lasts. */
export function shareText(s: Obj): string {
  const media = isObj(s.media) ? s.media : {};
  const lines = [`share ${s.url}`, `embed_html ${s.embed_html}`, `oembed_url ${s.oembed_url}`];
  for (const k of ["mp4", "gif", "poster"]) if (typeof media[k] === "string") lines.push(`${k} ${media[k]}`);
  lines.push(
    s.alias
      ? `plays alias ${s.alias} (now ${s.video_id ?? "no video"}); kept while the alias points at its video`
      : `expires_at ${s.expires_at}`,
  );
  return lines.join("\n");
}

export const RUNNERS: Record<string, Runner> = {
  async render_screenshot(tool, args, io, ctx) {
    if (!args.url && !args.html) throw invalid("give url or html", "/url");
    const shot = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    const arts = (Array.isArray(shot.artifacts) ? shot.artifacts : []) as Obj[];
    const art = arts[0];
    const url = typeof art?.url === "string" ? art.url : undefined;
    const content: ContentBlock[] = [{ type: "text", text: screenshotText(shot, url) }];
    if (args.include_image !== false) {
      const image = await imageOf(url, art?.content_type, io, ctx.signal);
      if (image) content.push(image);
    }
    return { content, structuredContent: shot };
  },

  // render_screenshot_file (the render toolset): the same capture, saved to a file on the user's machine by the
  // local server, answered with the path, size and URL and never the image (about 100 KB of base64 the model would
  // carry). render_screenshot stays as it is: its definition must not change.
  async render_screenshot_file(tool, args, io, ctx) {
    if (!args.url && !args.html) throw invalid("give url or html", "/url");
    if (typeof args.path !== "string" || !args.path) throw invalid("give path: the file to save the image to", "/path");
    const shot = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    const arts = (Array.isArray(shot.artifacts) ? shot.artifacts : []) as Obj[];
    const url = typeof arts[0]?.url === "string" ? (arts[0].url as string) : undefined;
    // A server that cannot write files (the hosted /mcp) still took the screenshot: it says so, with the URL.
    if (!ctx.saveFile)
      return text(
        `${screenshotText(shot, url)}\nnot saved: only the local server (npx @b3iq/mcp, b3os mcp serve) writes files; download the URL`,
        { ...shot, saved_to: null },
      );
    const got = url && io.fetchBytes ? await io.fetchBytes(url, ctx.signal).catch(() => undefined) : undefined;
    if (!got) throw invalid("the image could not be downloaded to save it; render_screenshot returns its URL", "/path");
    const saved = await ctx.saveFile(args.path, got.bytes).catch((e: unknown) => {
      throw invalid((e as Error).message, "/path");
    });
    return text(`${screenshotText(shot, url)}\nsaved_to ${saved.saved_to} (${saved.bytes} bytes)`, {
      ...shot,
      ...saved,
    });
  },

  async render_inspect(tool, args, io, ctx) {
    if (!args.url === !args.video_id) throw invalid("give url or video_id, not both", "/url");
    const ins = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    const content: ContentBlock[] = [{ type: "text", text: inspectionText(ins) }];
    const art = isObj(ins.sheet) && isObj(ins.sheet.artifact) ? ins.sheet.artifact : undefined;
    if (args.include_image !== false) {
      const image = await imageOf(
        typeof art?.url === "string" ? art.url : undefined,
        art?.content_type,
        io,
        ctx.signal,
      );
      if (image) content.push(image);
    }
    return { content, structuredContent: ins };
  },

  async render_review(tool, args, io, ctx) {
    if (!isObj(args.source)) throw invalid("give source: {sandbox, port}, {app} or {url}", "/source");
    const set = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    const content: ContentBlock[] = [{ type: "text", text: reviewText(set) }];
    const art = isObj(set.sheet) && isObj(set.sheet.artifact) ? set.sheet.artifact : undefined;
    if (args.include_image !== false) {
      const image = await imageOf(
        typeof art?.url === "string" ? art.url : undefined,
        art?.content_type,
        io,
        ctx.signal,
      );
      if (image) content.push(image);
    }
    return { content, structuredContent: set };
  },

  async render_video(tool, args, io, ctx) {
    if (!args.job_id) {
      if (!args.source || (!args.beats && !args.goal))
        throw invalid("give source with beats or goal, or job_id", "/source");
      if (args.beats && args.goal) throw invalid("give beats or goal, not both", "/goal");
    }
    const v = (await startOrContinue(tool, args, io, ctx)) as Obj;
    return videoResult(v, args, io, ctx.signal);
  },

  // The turn arguments become source.agent_turn; the rest runs as render_video does.
  async render_agent_turn(tool, args, io, ctx) {
    if (!args.job_id) {
      if (typeof args.agent !== "string" || !args.agent) throw invalid("give agent (a name or agt_ ID)", "/agent");
      if (typeof args.instance !== "string" || !args.instance) throw invalid("give instance (its key)", "/instance");
    }
    const turn: Obj = { agent: args.agent, instance: args.instance };
    for (const k of ["turn", "conversation", "share", "narrate", "max_duration_s"])
      if (args[k] !== undefined && args[k] !== null) turn[k] = args[k];
    // A seq comes as digits; the API takes it as a number.
    if (typeof turn.turn === "string" && /^[1-9][0-9]{0,18}$/.test(turn.turn)) turn.turn = Number(turn.turn);
    const v = (await startOrContinue(
      { ...tool, bodyFields: [...tool.bodyFields, "source"] },
      { ...args, source: { agent_turn: turn } },
      io,
      ctx,
    )) as Obj;
    return videoResult(v, args, io, ctx.signal);
  },

  async render_get(tool, args, io, ctx) {
    if (typeof args.video_id !== "string" || !args.video_id) throw invalid("give video_id", "/video_id");
    const v = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    return videoResult(v, args, io, ctx.signal);
  },

  async render_restyle(tool, args, io, ctx) {
    if (!args.job_id && !args.video_id) throw invalid("give video_id, or job_id", "/video_id");
    const v = (await startOrContinue(tool, args, io, ctx)) as Obj;
    return videoResult(v, args, io, ctx.signal);
  },

  async render_presets(tool, args, io, ctx) {
    const r = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    const data = (Array.isArray(r.data) ? r.data : []).filter(isObj);
    return text(data.map((p) => `${p.id} (${p.kind}): ${p.name}`).join("\n"), r);
  },

  async render_share(tool, args, io, ctx) {
    const video = typeof args.video_id === "string" && args.video_id ? args.video_id : undefined;
    const alias = typeof args.alias === "string" && args.alias ? args.alias : undefined;
    if (!video === !alias) throw invalid("give exactly one of video_id and alias", video ? "/alias" : "/video_id");
    const stop = args.stop === true;
    const title = typeof args.title === "string" && args.title ? { title: args.title } : undefined;
    const req = stop
      ? video
        ? requestFor("renderUnshareVideo", [video])
        : requestFor("renderUnshareAlias", [alias])
      : video
        ? buildRequest(tool, args)
        : requestFor("renderShareAlias", [alias], title ? { body: title } : {});
    const r = (await io.request(req, ctx.signal)) as Obj;
    if (stop) return text(`stopped; the link answers 404 within 60 s (${video ?? alias})`, r);
    return text(shareText(r), r);
  },
};
