// Agents (Actors) tool handlers of the MCP tool runtime: what each agents tool
// sends and how it answers, beyond one plain request. src/table.ts merges every product's
// RUNNERS.

import {
  buildRequest,
  clip,
  invalid,
  isObj,
  type JobLike,
  json,
  numArg,
  type Obj,
  type Runner,
  runPlain,
  startOrContinue,
  ToolCallError,
  text,
  waitFor,
} from "./_common.ts";

// Both tools list a flat input schema. Creating requires one definition; a patch can leave it alone.
const writeAgent: Runner = (tool, args, io, ctx) => {
  const missingDefinition = tool.name === "agent_create" && args.entry == null && args.harness == null;
  if (missingDefinition || (args.entry != null && args.harness != null)) {
    const detail = args.entry == null ? "give either entry or harness" : "give entry or harness, not both";
    throw new ToolCallError({
      code: "invalid_request",
      status: 400,
      detail,
      errors: ["/entry", "/harness"].map((pointer) => ({ pointer, detail })),
    });
  }
  if (isObj(args.harness)) {
    const schema = tool.inputSchema.properties.harness as { properties: Obj; additionalProperties?: boolean };
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(args.harness)) {
        if (!Object.hasOwn(schema.properties, key)) {
          const pointer = `/harness/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
          throw invalid(`unknown harness member ${JSON.stringify(key)}`, pointer);
        }
      }
    }
  }
  return runPlain(tool, args, io, ctx);
};

export const RUNNERS: Record<string, Runner> = {
  agent_create: writeAgent,
  agent_update: writeAgent,

  /**
   * agentsSendMessage: the message body is the caller's `payload` with the reserved members (`type`, `conversation`,
   * `subject`, `metadata`, `create`) beside it, which win. With `job_id`, the turn of that session is waited on.
   */
  async agent_send(tool, args, io, ctx) {
    let ses: JobLike;
    if (typeof args.job_id === "string" && args.job_id) {
      ses = await startOrContinue(tool, args, io, ctx);
    } else {
      if (!args.agent || !args.key)
        throw invalid("give agent and key (send a message) or job_id (continue a turn)", "/agent");
      const waitS = Math.max(0, Math.min(60, numArg(args, "wait_s", 50)));
      const req = buildRequest(tool, args, io.waitJob ? undefined : waitS);
      const payload = isObj(args.payload) ? args.payload : {};
      req.body = { ...payload, ...((req.body as Obj | undefined) ?? {}) };
      ses = (await io.request(req, ctx.signal)) as JobLike;
      if (io.waitJob) ses = await waitFor(tool, ses, waitS, io, ctx);
    }
    const s = ses as JobLike & Obj;
    const head = [`session ${s.id}: ${s.status}`];
    if (typeof s.woke_from === "string") head.push(`woke_from ${s.woke_from}${s.recovered ? " (recovered)" : ""}`);
    const lines = [head.join(", ")];
    if (s.result !== undefined) lines.push(json(s.result));
    const err = isObj(s.error) ? s.error : undefined;
    if (err) lines.push(`${err.code}: ${err.detail}`);
    if (s.status === "queued" || s.status === "running")
      lines.push(`The turn is still ${s.status}: call agent_send with job_id ${s.id} to keep waiting.`);
    return { ...text(clip(lines.join("\n")), ses), isError: s.status === "failed" };
  },
};
