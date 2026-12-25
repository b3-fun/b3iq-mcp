// Sandboxes tool handlers of the MCP tool runtime: what each sandboxes tool
// sends and how it answers, beyond one plain request, the desktop toolset's included.
// src/table.ts merges every product's RUNNERS.

import {
  buildRequest,
  type ContentBlock,
  clip,
  int,
  invalid,
  isObj,
  json,
  listOf,
  MAX_TEXT,
  ms,
  nextCursor,
  numArg,
  type Obj,
  type Runner,
  requestFor,
  screenshotBlock,
  ToolCallError,
  type ToolResult,
  text,
  toBase64,
} from "./_common.ts";

/** A `cmd` argument is a shell line or an argv of strings. */
function checkCmd(cmd: unknown): void {
  if (typeof cmd !== "string" && !(Array.isArray(cmd) && cmd.every((c) => typeof c === "string")))
    throw invalid("cmd is a string or an array of strings", "/cmd");
}

/** An exec answer as a model reads it (sandbox_exec, desktop_run): the exit code, then stdout and stderr. */
function execResult(args: Obj, r: Obj, extra?: Obj): ToolResult {
  const structured = extra ? { ...r, ...extra } : r;
  if (args.background === true) return text(`started pid ${r.pid} (${r.status ?? "running"})`, structured);
  const out = [`exit ${r.exit_code ?? `signal ${r.signal}`}${r.timed_out ? " (timed out)" : ""}`];
  if (r.stdout) out.push(`stdout:\n${clip(String(r.stdout), 60_000)}`);
  if (r.stderr) out.push(`stderr:\n${clip(String(r.stderr), 30_000)}`);
  return { ...text(out.join("\n"), structured), isError: r.exit_code !== 0 };
}

/** One sandbox on one line: id, status, size and expiry. */
const sandboxLine = (s: Obj) =>
  `${s.id} ${s.status} (${s.vcpu} vCPU, ${s.memory_mib} MiB, until ${s.expires_at ?? "-"})`;

// ---------------------------------------------------------------------------------------------------------------
// The desktop toolset: desktops are sandboxes of the `desktop` template.

/** The template desktop_create starts and desktop_list keeps. */
const DESKTOP_TEMPLATE = "desktop";

/**
 * desktop_act's defaults: a screenshot after every call, JPEG at 80,
 * taken once the screen has been still for 80 ms or after 1,000 ms. The API's own default is neither.
 */
const ACT_SCREENSHOT: Readonly<Obj> = { format: "jpeg", quality: 80 };
const ACT_SETTLE: Readonly<Obj> = { quiet_ms: 80, max_ms: 1000 };

/** desktop_list reads at most this many pages of 100 sandboxes (the list has no template filter). */
const LIST_PAGES = 10;

const isDesktop = (s: Obj) => (isObj(s.template) ? s.template.name : s.template) === DESKTOP_TEMPLATE;

/** desktop_act's `screenshot` or `settle` as the API field: `false` is none, an object goes as given, else dflt. */
function option(v: unknown, dflt: Readonly<Obj>): Obj | undefined {
  if (v === false) return undefined;
  return isObj(v) ? v : { ...dflt };
}

/** The bytes a base64 string holds. */
const b64Bytes = (s: string) =>
  Math.max(0, Math.floor((s.length * 3) / 4) - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0));

/** A screenshot without its image data, for the text and structured result (the image travels as its block). */
function shotInfo(shot: Obj): Obj {
  const data = typeof shot.data_base64 === "string" ? shot.data_base64 : "";
  return { format: shot.format, width: shot.width, height: shot.height, bytes: b64Bytes(data) };
}

const shotLine = (i: Obj) => `screenshot ${i.width}x${i.height} ${i.format}, ${int(Number(i.bytes) || 0)} bytes`;

/** Exec answered 409 sandbox_not_running: the desktop is paused (or stopped), and the command did not start. */
function notRunning(e: unknown): boolean {
  const err = e as { code?: unknown; status?: unknown } | null;
  return err?.code === "sandbox_not_running" && err?.status === 409;
}

/** A limit's count against its maximum, when the answer has one. */
function count(v: unknown): { running: number; limit: number } | undefined {
  return isObj(v) && typeof v.running === "number" && typeof v.limit === "number"
    ? { running: v.running, limit: v.limit }
    : undefined;
}

/**
 * desktop_room's text from a `SandboxCapacity` answer: how many more desktops fit now and which limit binds (the
 * first to stop them while there is room, the one that refuses the next create when there is none), then the counts.
 */
function roomText(c: Obj): string {
  const shape = `${c.vcpu} vCPU, ${c.memory_mib} MiB`;
  const org = count(c.org);
  const desk = count(c.desktops);
  // `machine` (`node`, `parked` and `binding: node` from an older server).
  const machine = isObj(c.machine) ? c.machine : isObj(c.node) ? c.node : {};
  const machineRoom = typeof machine.room === "number" ? machine.room : undefined;
  const warm =
    typeof machine.warm === "number" ? machine.warm : typeof machine.parked === "number" ? machine.parked : undefined;
  const used = (n: { running: number; limit: number } | undefined) =>
    `${n?.running ?? "?"} of ${n?.limit ?? "?"} running or paused`;
  const label: Record<string, string> = {
    org_concurrency: `your organization's sandbox limit (sandboxes.concurrent: ${used(org)})`,
    desktops: `your organization's desktop limit (sandboxes.desktops_concurrent: ${used(desk)})`,
    machine:
      machineRoom === 0
        ? "the machine (its memory or disk is full)"
        : `the machine's memory (room for ${machineRoom ?? "?"})`,
  };
  const room = typeof c.room === "number" ? c.room : 0;
  const lines: string[] = [];
  if (room > 0) {
    // While there is room `binding` is null: name the limit with the fewest left, the one the next wave meets.
    const left: Array<[string, number | undefined]> = [
      ["desktops", desk && desk.limit - desk.running],
      ["org_concurrency", org && org.limit - org.running],
      ["machine", machineRoom],
    ];
    const first = left.find(([, n]) => n === room)?.[0];
    lines.push(
      `${room} more desktop${room === 1 ? "" : "s"} (${shape}) can be created now` +
        (first ? `; ${label[first]} binds first.` : "."),
    );
  } else {
    const b = c.binding === "node" ? "machine" : typeof c.binding === "string" ? c.binding : undefined;
    const retry = typeof c.retry_after_s === "number" ? ` Look again in ${c.retry_after_s} s.` : "";
    const paused = b === "machine" ? "" : " Running and paused desktops count: delete the ones you are done with.";
    const which = b && label[b] ? label[b] : "a limit";
    lines.push(`No room for another desktop (${shape}) now: ${which} refuses the next create.${retry}${paused}`);
  }
  const parts = [
    org ? `org sandboxes ${org.running} of ${org.limit}` : "",
    desk ? `desktops ${desk.running} of ${desk.limit}` : "",
    `machine room ${machineRoom ?? "unknown"}${warm === undefined ? "" : `, ${warm} warm`}`,
  ].filter(Boolean);
  lines.push(parts.join(" · "));
  return lines.join("\n");
}

/** desktop_act's text: a header, one line per action, the pointer and the settle, then what the screenshot is. */
function actText(actions: readonly unknown[], r: Obj, wanted: boolean): { text: string; failed: boolean } {
  const results = (Array.isArray(r.results) ? r.results : []).filter(isObj);
  const bad = results.findIndex((x) => x.ok !== true);
  const n = actions.length;
  const lines = [
    `${n} action${n === 1 ? "" : "s"}: ${bad < 0 ? "all ok" : `action ${bad} failed and the batch stopped there`}`,
  ];
  results.forEach((x, i) => {
    const a = actions[i];
    const name = isObj(a) && typeof a.action === "string" ? a.action : "action";
    const state = x.ok === true ? "ok" : typeof x.error === "string" && x.error ? `failed: ${x.error}` : "not run";
    lines.push(`${i}. ${name} ${state} (${x.delivery}, retry ${x.retry})`);
  });
  const cur = isObj(r.cursor) ? r.cursor : undefined;
  const pointer = cur
    ? `cursor (${cur.x}, ${cur.y})`
    : "cursor unknown: the desktop's X server went away during the batch";
  const settled = typeof r.settled_by === "string" ? ` · settled_by ${r.settled_by} in ${ms(r.settled_ms) || "?"}` : "";
  lines.push(pointer + settled);
  const shot = isObj(r.screenshot) ? r.screenshot : undefined;
  if (shot) lines.push(`${shotLine(shotInfo(shot))} (the image follows)`);
  else if (wanted) lines.push("no screenshot: it could not be taken; desktop_screenshot takes one");
  return { text: lines.join("\n"), failed: bad >= 0 };
}

const DESKTOP_RUNNERS: Record<string, Runner> = {
  async desktop_create(tool, args, io, ctx) {
    const s = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    return text(
      `${sandboxLine(s)}\nLook with desktop_screenshot, use the mouse and keyboard with desktop_act, run commands ` +
        `with desktop_run; desktop_delete ${s.id} when the task is done.`,
      s,
    );
  },

  async desktop_list(tool, args, io, ctx) {
    const status = typeof args.status === "string" && args.status ? args.status : undefined;
    const found: Obj[] = [];
    let cursor: string | undefined;
    let scanned = 0;
    for (let page = 0; page < LIST_PAGES; page++) {
      const query = { ...(status ? { status } : {}), limit: 100, ...(cursor ? { cursor } : {}) };
      const r = await io.request(requestFor(tool.operationId, [], { query }), ctx.signal);
      const rows = listOf(r);
      scanned += rows.length;
      found.push(...rows.filter(isDesktop));
      cursor = nextCursor(r);
      if (!cursor) break;
    }
    const what = `${status ? `${status} ` : ""}desktop`;
    const head = found.length ? `${found.length} ${what}${found.length === 1 ? "" : "s"}` : `no ${what}s`;
    const lines = found.map((s) => {
      const meta = isObj(s.metadata) && Object.keys(s.metadata).length ? ` metadata ${json(s.metadata)}` : "";
      return sandboxLine(s) + meta;
    });
    if (cursor) lines.push(`(read the newest ${scanned} sandboxes; older ones were not read)`);
    const desktops = found.map((s) => ({
      id: s.id,
      status: s.status,
      vcpu: s.vcpu,
      memory_mib: s.memory_mib,
      expires_at: s.expires_at ?? null,
      created_at: s.created_at ?? null,
      metadata: s.metadata ?? {},
    }));
    return text(clip([head, ...lines].join("\n")), { desktops, ...(cursor ? { complete: false } : {}) });
  },

  async desktop_delete(tool, args, io, ctx) {
    const s = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    return text(`${s.id} ${s.status}`, s);
  },

  async desktop_room(tool, args, io, ctx) {
    const c = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    return text(roomText(isObj(c) ? c : {}), c);
  },

  async desktop_screenshot(tool, args, io, ctx) {
    const shot = await io.request(buildRequest(tool, args), ctx.signal);
    const image = screenshotBlock(shot);
    if (!image || !isObj(shot))
      throw new ToolCallError({ code: "invalid_response", detail: "the screenshot answer holds no image" });
    const info = shotInfo(shot);
    return { content: [{ type: "text", text: shotLine(info) }, image], structuredContent: info };
  },

  async desktop_act(tool, args, io, ctx) {
    const actions = Array.isArray(args.actions) ? (args.actions as unknown[]) : [];
    if (!actions.length) throw invalid("actions holds 1 to 32 actions", "/actions");
    const screenshot = option(args.screenshot, ACT_SCREENSHOT);
    // settle waits before the screenshot only: with screenshot: false it is sent only when the caller gave one.
    const settle = screenshot ? option(args.settle, ACT_SETTLE) : isObj(args.settle) ? args.settle : undefined;
    const body = { actions, ...(screenshot ? { screenshot } : {}), ...(settle ? { settle } : {}) };
    const r = (await io.request(requestFor(tool.operationId, [args.sandbox_id], { body }), ctx.signal)) as Obj;
    const { text: t, failed } = actText(actions, isObj(r) ? r : {}, !!screenshot);
    const content: ContentBlock[] = [{ type: "text", text: t }];
    const image = screenshotBlock(r?.screenshot);
    if (image) content.push(image);
    const { screenshot: shot, ...rest } = isObj(r) ? r : ({} as Obj);
    return {
      content,
      structuredContent: { ...rest, screenshot: isObj(shot) ? shotInfo(shot) : null },
      isError: failed,
    };
  },

  async desktop_run(tool, args, io, ctx) {
    checkCmd(args.cmd);
    const req = buildRequest(tool, args);
    let r: Obj;
    let resumed = false;
    try {
      r = (await io.request(req, ctx.signal)) as Obj;
    } catch (e) {
      if (!notRunning(e)) throw e;
      // A paused desktop answers exec with 409 sandbox_not_running and the command never started: resume it once
      // and run the command. A stopped desktop cannot be resumed; that answer is the tool's error.
      await io.request(requestFor("sandboxesResumeSandbox", [args.sandbox_id]), ctx.signal);
      resumed = true;
      r = (await io.request(req, ctx.signal)) as Obj;
    }
    return execResult(args, r, resumed ? { resumed: true } : undefined);
  },
};

export const RUNNERS: Record<string, Runner> = {
  async sandbox_logs(tool, args, io, ctx) {
    const events = (await io.request({ ...buildRequest(tool, args), accept: "events" }, ctx.signal)) as unknown;
    const max = numArg(args, "max_chars", 50_000);
    const procs = new Map<string, { stdout: string; stderr: string; exit?: Obj }>();
    const of = (pid: unknown) => {
      const k = String(pid ?? "?");
      let p = procs.get(k);
      if (!p) procs.set(k, (p = { stdout: "", stderr: "" }));
      return p;
    };
    for (const e of Array.isArray(events) ? (events as Obj[]) : []) {
      if (!isObj(e)) continue;
      if (e.type === "log.stdout" && typeof e.data === "string") of(e.pid).stdout += e.data;
      else if (e.type === "log.stderr" && typeof e.data === "string") of(e.pid).stderr += e.data;
      else if (e.type === "process.exited") of(e.pid).exit = e;
    }
    const tail = (s: string) => (s.length > max ? `[... ${s.length - max} characters cut]\n${s.slice(-max)}` : s);
    const parts: string[] = [];
    for (const [pid, p] of procs) {
      const x = p.exit;
      const state = x
        ? `exited ${x.exit_code ?? (x.signal ? `signal ${x.signal}` : "")}`.trimEnd()
        : "running or no exit seen";
      parts.push(`pid ${pid} (${state})`);
      if (p.stdout) parts.push(`stdout:\n${tail(p.stdout)}`);
      if (p.stderr) parts.push(`stderr:\n${tail(p.stderr)}`);
    }
    const structured = {
      processes: [...procs].map(([pid, p]) => ({
        pid: Number(pid) || pid,
        stdout_chars: p.stdout.length,
        stderr_chars: p.stderr.length,
        ...(p.exit ? { exit_code: p.exit.exit_code ?? null, signal: p.exit.signal ?? null } : {}),
      })),
    };
    return text(parts.length ? clip(parts.join("\n")) : "no output", structured);
  },

  async sandbox_create(tool, args, io, ctx) {
    const s = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    return text(sandboxLine(s), s);
  },

  async sandbox_exec(tool, args, io, ctx) {
    checkCmd(args.cmd);
    const r = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    return execResult(args, r);
  },

  async sandbox_read_file(tool, args, io, ctx) {
    const path = String(args.path);
    if (args.list === true) {
      const l = (await io.request(buildRequest(tool, args), ctx.signal)) as { data?: Obj[] };
      return text(
        (l.data ?? [])
          .map((e) => `${e.type === "directory" ? "d" : "-"} ${String(e.size).padStart(10)} ${e.path}`)
          .join("\n"),
        l,
      );
    }
    const req = { ...buildRequest(tool, args), accept: "bytes" as const };
    const got = await io.request(req, ctx.signal);
    const bytes = got instanceof Uint8Array ? got : new TextEncoder().encode(typeof got === "string" ? got : json(got));
    try {
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return text(clip(decoded, numArg(args, "max_chars", MAX_TEXT)), {
        path,
        bytes: bytes.byteLength,
        encoding: "utf8",
      });
    } catch {
      return text(toBase64(bytes), { path, bytes: bytes.byteLength, encoding: "base64" });
    }
  },

  async sandbox_write_file(tool, args, io, ctx) {
    const e = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    return text(`wrote ${e.size} bytes to ${e.path}`, e);
  },

  async sandbox_delete(tool, args, io, ctx) {
    const s = (await io.request(buildRequest(tool, args), ctx.signal)) as Obj;
    return text(`${s.id} ${s.status}`, s);
  },

  ...DESKTOP_RUNNERS,
};
