// `b3iq-mcp [--packs github,slack] [--effects read] [--actions github/create-issue]`: the stdio entry point MCP
// clients start.

import { SERVER_INFO } from "./server.ts";
import { serveStdio } from "./stdio.ts";
import { toolsets as toolsetNames } from "./table.ts";
import type { PackToolFilter } from "./tools.ts";

const EFFECTS = ["pure", "read", "write", "irreversible"] as const;

const list = (s: string | undefined) =>
  (s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

export async function main(argv: string[]): Promise<number> {
  let packs: string[] | undefined;
  let routines: string[] | undefined;
  let toolsets: string[] | undefined;
  let effects: string | undefined;
  let actions: string[] | undefined;
  let preview: string[] | undefined;
  let only: string[] | undefined;
  let detail: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--packs") packs = list(argv[++i]);
    else if (a.startsWith("--packs=")) packs = list(a.slice(8));
    else if (a === "--routines") routines = list(argv[++i]);
    else if (a.startsWith("--routines=")) routines = list(a.slice(11));
    else if (a === "--toolsets") toolsets = list(argv[++i]);
    else if (a.startsWith("--toolsets=")) toolsets = list(a.slice(11));
    else if (a === "--effects") effects = argv[++i];
    else if (a.startsWith("--effects=")) effects = a.slice(10);
    else if (a === "--actions") actions = list(argv[++i]);
    else if (a.startsWith("--actions=")) actions = list(a.slice(10));
    else if (a === "--preview") preview = list(argv[++i]);
    else if (a.startsWith("--preview=")) preview = list(a.slice(10));
    else if (a === "--tools") only = list(argv[++i]);
    else if (a.startsWith("--tools=")) only = list(a.slice(8));
    else if (a === "--detail") detail = argv[++i];
    else if (a.startsWith("--detail=")) detail = a.slice(9);
    else if (a === "--help" || a === "-h") {
      process.stderr.write(
        `usage: b3iq-mcp [--packs github,slack] [--routines digest,triage|all] [--toolsets ${toolsetNames()
          .filter((s) => s !== "core")
          .join(",")}|all]\n` +
          "Serves the B3IQ Platform MCP tools over stdio: the core tools, plus the actions of --packs, the published\n" +
          "routines of --routines as routine_<name> tools and the tools of --toolsets (also B3IQ_MCP_PACKS,\n" +
          "B3IQ_MCP_ROUTINES, B3IQ_MCP_TOOLSETS). --effects pure|read|write|irreversible serves only pack tools\n" +
          "that do at most that; --actions github/create-issue,slack/send-message serves only those actions of\n" +
          "their packs (a bare key applies to every pack; B3IQ_MCP_EFFECTS, B3IQ_MCP_ACTIONS). --preview\n" +
          "flag,... also lists the tools of preview operations behind those feature flags (B3IQ_MCP_PREVIEW);\n" +
          "the API answers 404 feature_not_enabled unless the flag is on for your organization. --tools\n" +
          "vision_scrape,sandbox_exec lists and serves only those tools (B3IQ_MCP_TOOLS). tools/list sends compact\n" +
          "schemas (types, enums, required, a short text; a refused call quotes the full one); --detail full sends the\n" +
          "full ones (B3IQ_MCP_DETAIL). Credentials: B3IQ_API_KEY (fallback B3OS_API_KEY), else the key\n" +
          "`b3iq inference key-save` saved (~/.b3iq/api-key; on a developer's machine, for https://api.b3iq.org\n" +
          "only; never the key `b3iq login` saves).\n",
      );
      return 0;
    } else if (a === "--version") {
      process.stdout.write(`b3iq-mcp ${SERVER_INFO.version}\n`);
      return 0;
    } else if (a.startsWith("-")) {
      // An MCP client starts this process, so a typo must not stop it; say so where its log shows stderr.
      process.stderr.write(
        `b3iq-mcp: ignoring ${a.split("=")[0]}, which is not an option (b3iq-mcp --help lists them)\n`,
      );
    }
  }
  effects ??= process.env.B3IQ_MCP_EFFECTS || process.env.B3OS_MCP_EFFECTS || undefined;
  if (effects !== undefined && !(EFFECTS as readonly string[]).includes(effects)) {
    process.stderr.write(`b3iq-mcp: --effects must be one of ${EFFECTS.join(", ")} (got ${effects})\n`);
    return 2;
  }
  actions ??= list(process.env.B3IQ_MCP_ACTIONS ?? process.env.B3OS_MCP_ACTIONS);
  detail ??= process.env.B3IQ_MCP_DETAIL || process.env.B3OS_MCP_DETAIL || undefined;
  if (detail !== undefined && detail !== "full" && detail !== "compact") {
    process.stderr.write(`b3iq-mcp: --detail must be compact or full (got ${detail})\n`);
    return 2;
  }
  const packFilter: PackToolFilter = {
    ...(effects ? { effects: effects as PackToolFilter["effects"] } : {}),
    ...(actions.length ? { actions } : {}),
  };
  await serveStdio({
    packFilter,
    packs: packs ?? list(process.env.B3IQ_MCP_PACKS ?? process.env.B3OS_MCP_PACKS),
    routines: routines ?? list(process.env.B3IQ_MCP_ROUTINES ?? process.env.B3OS_MCP_ROUTINES),
    toolsets: toolsets ?? list(process.env.B3IQ_MCP_TOOLSETS ?? process.env.B3OS_MCP_TOOLSETS),
    flags: preview ?? list(process.env.B3IQ_MCP_PREVIEW ?? process.env.B3OS_MCP_PREVIEW),
    only: only ?? list(process.env.B3IQ_MCP_TOOLS ?? process.env.B3OS_MCP_TOOLS),
    ...(detail ? { detail: detail as "compact" | "full" } : {}),
  });
  return 0;
}

if (/[\\/]src[\\/]main\.ts$/.test(process.argv[1] ?? "")) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
