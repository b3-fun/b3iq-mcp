// Routines tool handlers of the MCP tool runtime: what each routines tool
// sends and how it answers, beyond one plain request. src/table.ts merges every product's
// RUNNERS.

import type { JsonSchemaObject } from "../table-types.ts";
import {
  abortError,
  buildRequest,
  clip,
  intArg,
  invalid,
  isObj,
  isTerminal,
  json,
  listOf,
  ms,
  nextCursor,
  type Obj,
  type Runner,
  requestFor,
  short,
  startOrContinue,
  ToolCallError,
  text,
  when,
} from "./_common.ts";

/** Steps listed in a run's text at most; the rest are counted. */
export const RUN_STEPS_SHOWN = 60;
/** A run's output in its text at most, in characters; the structured content has all of it. */
export const RUN_OUTPUT_CHARS = 4000;

/**
 * `failed at step fetch: upstream_error: ...`, from the run's error and the failed step's own problem, with the step
 * it names (the error's `step`, else the first failed step).
 */
function failure(run: Obj, steps: readonly Obj[]): { line: string; at: unknown } | undefined {
  const err = isObj(run.error) ? run.error : undefined;
  if (!err) return undefined;
  const at = typeof err.step === "string" ? err.step : steps.find((s) => s.status === "failed")?.id;
  const stepErr = steps.find((s) => s.id === at)?.error;
  const code = isObj(stepErr) && typeof stepErr.code === "string" ? stepErr.code : err.code;
  const detail = isObj(stepErr) && typeof stepErr.detail === "string" ? stepErr.detail : err.detail;
  return { line: at ? `failed at step ${at}: ${code}: ${detail}` : `${err.code}: ${err.detail}`, at };
}

/**
 * A run as an agent reads it: the status line, where and why it failed, one line per step (a failed step's error
 * under it), then the output, cut at RUN_OUTPUT_CHARS. The full run is the structured content.
 */
export function runText(run: Obj): string {
  const steps = Array.isArray(run.steps) ? run.steps.filter(isObj) : [];
  const trigger = isObj(run.trigger) ? run.trigger : {};
  const head = [`run ${run.id}: ${run.status}`];
  if (run.version_number !== undefined) head.push(`v${run.version_number}`);
  if (trigger.type) head.push(`trigger ${trigger.type}${trigger.id ? ` ${trigger.id}` : ""}`);
  const timing = isObj(run.timing) ? run.timing : {};
  if (timing.total_ms !== undefined) head.push(ms(timing.total_ms));
  const lines = [head.join(", ")];
  const failed = failure(run, steps);
  if (failed) lines.push(failed.line);
  // An ephemeral run read after it ended kept its summary only: say so instead of listing no steps.
  if (run.steps_kept === false) lines.push("steps: not kept (an ephemeral run keeps only its summary once it ends)");
  else if (steps.length) {
    lines.push("steps:");
    for (const s of steps.slice(0, RUN_STEPS_SHOWN)) {
      const e = isObj(s.error) && typeof s.error.code === "string" ? ` ${s.error.code}` : "";
      const tries = typeof s.attempt === "number" && s.attempt > 1 ? ` (attempt ${s.attempt})` : "";
      const copied = s.replayed ? " (copied)" : "";
      const waits = s.status === "waiting" && isObj(s.waiting_for) ? ` ${waitingFor(s.waiting_for)}` : "";
      lines.push(`  ${s.id} ${s.uses ?? ""} ${s.status}${waits}${e}${tries}${copied} ${ms(s.duration_ms)}`.trimEnd());
      // A failed step's detail, unless the failure line above already gave it.
      if (isObj(s.error) && typeof s.error.detail === "string" && s.id !== failed?.at)
        lines.push(`    ${short(s.error.detail, 200)}`);
    }
    if (steps.length > RUN_STEPS_SHOWN)
      lines.push(`  (${steps.length - RUN_STEPS_SHOWN} more steps; the structured content lists them)`);
  }
  if (run.result !== undefined) {
    const out = json(run.result);
    lines.push(
      out.length <= RUN_OUTPUT_CHARS
        ? `output: ${out}`
        : `output: ${out.slice(0, RUN_OUTPUT_CHARS)} [cut at ${RUN_OUTPUT_CHARS} of ${out.length} characters; the structured content has all of it]`,
    );
  }
  if (run.status === "failed") lines.push(`routine_run_events ${run.id} reads its event log (retries, run.log lines)`);
  return lines.join("\n");
}

/** A run in a line (and its failure on the next): what the console's run list shows first. */
function runLines(r: Obj): string[] {
  const trigger = isObj(r.trigger) ? r.trigger : {};
  const timing = isObj(r.timing) ? r.timing : {};
  const facts = [
    r.version_number !== undefined ? `v${r.version_number}` : "",
    trigger.type ? String(trigger.type) : "",
    timing.total_ms !== undefined ? ms(timing.total_ms) : "",
  ].filter(Boolean);
  const summary = typeof r.summary === "string" && r.summary ? `: ${r.summary}` : "";
  const out = [`${r.id} ${r.status} ${when(r.created_at)} ${facts.join(" ")}${summary}`.trimEnd()];
  const steps = Array.isArray(r.steps) ? r.steps.filter(isObj) : [];
  const failed = failure(r, steps);
  if (failed) out.push(`  ${short(failed.line, 240)}`);
  return out;
}

/** One event of a run's stream in a line: number, time, type, then the step, its time and its error. */
function eventLine(e: Obj): string {
  const t = typeof e.ts === "string" ? e.ts.slice(11) : "";
  const head = `#${e.seq ?? "?"} ${t} ${e.type}`;
  if (e.type === "run.log") return `${head} [${e.level ?? "info"}] ${e.step_id ?? ""}: ${short(e.message, 300)}`;
  const s = isObj(e.step) ? e.step : undefined;
  if (s) {
    const item = typeof s.item_index === "number" ? `[${s.item_index}]` : "";
    const tries = typeof s.attempt === "number" && s.attempt > 1 ? ` (attempt ${s.attempt})` : "";
    const took = typeof s.duration_ms === "number" ? ` ${ms(s.duration_ms)}` : "";
    const waits = isObj(s.waiting_for) ? ` ${waitingFor(s.waiting_for)}` : "";
    const err = isObj(s.error) ? `: ${s.error.code}: ${short(s.error.detail, 200)}` : "";
    return `${head} ${s.id}${item}${s.uses ? ` ${s.uses}` : ""}${tries}${took}${waits}${err}`;
  }
  const job = isObj(e.job) ? e.job : undefined;
  const err = job && isObj(job.error) ? job.error : undefined;
  if (err) return `${head}: ${err.step ? `step ${err.step}: ` : ""}${err.code}: ${short(err.detail, 200)}`;
  return job && typeof job.summary === "string" ? `${head}: ${job.summary}` : head;
}

/** How long reading a finished run's stream may take before the tool gives up (it ends after the terminal event). */
export const EVENTS_READ_MS = 30_000;

/**
 * What a waiting step waits for, in a few words: an event (and its match), a person's answer (the prompt's title;
 * the routine sent them a link), or a signal, with the deadline.
 */
function waitingFor(w: Obj): string {
  const until = typeof w.until === "string" ? ` until ${w.until}` : "";
  if (typeof w.event === "string") return `for event ${w.event}${isObj(w.match) ? ` ${json(w.match)}` : ""}${until}`;
  if (w.token || isObj(w.prompt)) {
    const title = isObj(w.prompt) && typeof w.prompt.title === "string" ? `: ${w.prompt.title}` : "";
    const sig = typeof w.signal === "string" ? ` (signal ${w.signal}${w.token ? ", or its link" : ""})` : "";
    return `for a person's answer${title}${sig}${until}`;
  }
  return typeof w.signal === "string" ? `for signal ${w.signal}${until}` : until.trim();
}

export const RUNNERS: Record<string, Runner> = {
  async routine_get_run(tool, args, io, ctx) {
    const run = await io.request(buildRequest(tool, args), ctx.signal);
    if (!isObj(run)) return text(clip(json(run)));
    return { ...text(clip(runText(run)), run), isError: run.status === "failed" };
  },

  async routine_list_runs(tool, args, io, ctx) {
    const page = await io.request(buildRequest(tool, args), ctx.signal);
    const rows = listOf(page);
    const next = nextCursor(page);
    const of = `${args.routine}${args.status ? ` (${args.status})` : ""}`;
    const lines = [
      rows.length ? `${rows.length} run${rows.length === 1 ? "" : "s"} of ${of}, newest first:` : `no runs of ${of}`,
    ];
    for (const r of rows) lines.push(...runLines(r));
    if (next) lines.push(`more: call again with cursor ${next}`);
    if (rows.length) lines.push("routine_get_run <run id> reads a run's steps; routine_run_events its event log");
    return text(clip(lines.join("\n")), {
      runs: rows.map((r) => ({
        id: r.id,
        status: r.status,
        created_at: r.created_at,
        version_number: r.version_number,
        trigger: isObj(r.trigger) ? r.trigger.type : undefined,
        total_ms: isObj(r.timing) ? r.timing.total_ms : undefined,
        summary: r.summary,
        error: isObj(r.error) ? { code: r.error.code, detail: r.error.detail, step: r.error.step } : undefined,
      })),
      next_cursor: next ?? null,
    });
  },

  async routine_run_events(tool, args, io, ctx) {
    const runId = args.run_id;
    const run = await io.request(requestFor("routinesGetRun", [runId]), ctx.signal);
    if (!isObj(run)) return text(clip(json(run)));
    // The stream of a run in progress stays open until the run ends, which a tool call cannot wait for: answer with
    // its steps so far instead.
    if (!isTerminal(run.status))
      return text(
        clip(
          `run ${run.id} is ${run.status}: its events are read once it ends (routine_run with job_id waits for it). ` +
            `Its state now:\n${runText(run)}`,
        ),
        run,
      );
    const timeout = AbortSignal.timeout(EVENTS_READ_MS);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
    let got: unknown;
    try {
      got = await io.request({ ...buildRequest(tool, args), accept: "events" }, signal);
    } catch (e) {
      if (ctx.signal?.aborted) throw abortError();
      if (timeout.aborted)
        throw new ToolCallError({
          code: "timeout",
          detail: `the event stream of ${run.id} did not end within ${EVENTS_READ_MS / 1000} s; routine_get_run reads its steps`,
        });
      throw e;
    }
    const events = (Array.isArray(got) ? got : []).filter(isObj);
    const max = intArg(args, "max_events", 40, 1, 500);
    const shown = events.slice(-max);
    const lines = [
      `run ${run.id}: ${run.status}, ${events.length} event${events.length === 1 ? "" : "s"}${events.length > shown.length ? ` (the last ${shown.length} shown)` : ""}${typeof run.created_at === "string" ? `, created ${run.created_at}` : ""}`,
    ];
    if (events.length > shown.length)
      lines.push(
        `(${events.length - shown.length} earlier events not shown: call again with a larger max_events, at most 500)`,
      );
    if (run.steps_kept === false)
      lines.push("(an ephemeral run keeps only its terminal event once it ends; the event stream had its steps live)");
    for (const e of shown) lines.push(eventLine(e));
    return {
      ...text(clip(lines.join("\n")), {
        run_id: run.id,
        status: run.status,
        events: events.length,
        shown: shown.map((e) => ({ seq: e.seq, ts: e.ts, type: e.type })),
      }),
      isError: run.status === "failed",
    };
  },

  async routine_validate(tool, args, io, ctx) {
    let def: unknown = args.definition;
    if (typeof def === "string") {
      try {
        def = JSON.parse(def);
      } catch {
        throw invalid("definition must be a JSON object (send YAML to PUT /v1/routines/{name} instead)", "/definition");
      }
    }
    if (!isObj(def)) throw invalid("give definition: the routine as a JSON object", "/definition");
    const v = await io.request(requestFor(tool.operationId, [], { body: def }), ctx.signal);
    if (!isObj(v)) return text(clip(json(v)));
    const diags = Array.isArray(v.diagnostics) ? v.diagnostics.filter(isObj) : [];
    const lines = [v.valid ? `valid: ${v.steps ?? "?"} steps` : `not valid: ${diags.length} problems`];
    for (const d of diags) lines.push(`${d.severity ?? "error"} ${d.pointer || "/"} ${d.code}: ${d.detail}`);
    return text(clip(lines.join("\n")), v);
  },

  async routine_publish(tool, args, io, ctx) {
    let def: unknown = args.definition;
    if (typeof def === "string") {
      try {
        def = JSON.parse(def);
      } catch {
        throw invalid("definition must be a JSON object (the routine's YAML as JSON)", "/definition");
      }
    }
    if (!isObj(def)) throw invalid("give definition: the routine as a JSON object", "/definition");
    const name = typeof args.routine === "string" && args.routine ? args.routine : def.name;
    if (typeof name !== "string" || !name)
      throw invalid("give the routine's name in definition.name", "/definition/name");
    const r = await io.request(requestFor(tool.operationId, [name], { body: def }), ctx.signal);
    if (!isObj(r)) return text(clip(json(r)));
    const v = isObj(r.version) ? r.version : {};
    return text(
      `published ${r.name ?? name} (${r.id ?? "?"}) version ${v.number ?? "?"}: run it with routine_run, routine ${r.name ?? name}`,
      r,
    );
  },

  async routine_run(tool, args, io, ctx) {
    if (!args.job_id && !args.routine) throw invalid("give routine (start a run) or job_id (continue one)", "/routine");
    const run = await startOrContinue(tool, args, io, ctx);
    const lines = [`run ${run.id}: ${run.status}`];
    if (run.result !== undefined) lines.push(json(run.result));
    const err = isObj(run.error) ? run.error : undefined;
    if (err) lines.push(`${err.code}: ${err.detail}`);
    return { ...text(clip(lines.join("\n")), run), isError: run.status === "failed" };
  },
};

// ---------------------------------------------------------------------------------------------------------------
// Published routines as direct tools (`--routines digest,triage` or `all`, on the stdio server only): routine.schema.json
// names the tool routine_<name> with - mapped to _, its description is the definition's, its input schema the
// definition's `inputs`.

/** A routine exposed as its own tool. */
export interface RoutineTool {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchemaObject;
  annotations: Record<string, unknown>;
  /** The routine's name (what the run is started with). */
  routine: string;
}

const ROUTINE_TOOL_WAIT =
  "The tool waits up to 50 s for the run, then returns its run_ id: continue with routine_run job_id.";

/** The tool for a routine (`GET /v1/routines/{routine}`) and its active version (`GET …/versions/{n}`). */
export function routineToolFromDefinition(routine: Obj, version: Obj): RoutineTool | undefined {
  const name = typeof routine.name === "string" ? routine.name : undefined;
  if (!name || routine.status === "paused") return undefined;
  const def = isObj(version.definition) ? version.definition : {};
  const inputs = isObj(def.inputs) ? def.inputs : undefined;
  const schema: JsonSchemaObject =
    inputs && (inputs.type === undefined || inputs.type === "object")
      ? ({
          ...inputs,
          type: "object",
          properties: isObj(inputs.properties) ? inputs.properties : {},
        } as JsonSchemaObject)
      : { type: "object", properties: {}, additionalProperties: false };
  const text = String(def.description ?? routine.description ?? "").trim() || `Run the routine ${name}.`;
  return {
    name: `routine_${name.replace(/-/g, "_")}`.slice(0, 64),
    title: `Routine ${name}`,
    description: `${text} ${ROUTINE_TOOL_WAIT}`,
    inputSchema: schema,
    annotations: { title: `Routine ${name}`, readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    routine: name,
  };
}
