// Types of the MCP tool table (src/table.gen.ts, table/table.json): what a server needs to list a tool and to turn
// its arguments into an API request. No runtime code, so any consumer can import it.

export interface JsonSchemaObject {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
  [k: string]: unknown;
}

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** An API operation a tool calls. */
export interface McpTableOperation {
  method: string;
  path: string;
  pathParams: readonly string[];
  scope: string;
  servedBy: string;
  /** Takes `Idempotency-Key` (`idempotent_key`). */
  idempotent: boolean;
}

/** A query parameter of the tool's operation: an argument of the same name, or filled from a tool argument. */
export interface McpTableQueryParam {
  name: string;
  /** Filled from this tool argument instead (`wait` from `wait_s`). */
  from?: string;
  /** The argument is a boolean sent as `1` / `0` (the API's integer flag). */
  encode?: "01";
}

/** An operation the tool calls after the main one when an argument is present (`job_id` continues a job). */
export interface McpTableContinuation {
  arg: string;
  operationId: string;
  method: string;
  path: string;
  pathParam: string;
  /** A paginated companion read after the job (a crawl's pages). */
  pages?: { operationId: string; method: string; path: string };
}

export interface McpTableTool {
  name: string;
  /** `core` tools are always listed; other groups are opt-in toolsets. */
  group: string;
  title: string;
  description: string;
  annotations: ToolAnnotations;
  inputSchema: JsonSchemaObject;
  /** Short text per argument, for the compact tools/list (compact.ts). Every argument of a core tool has one. */
  briefs?: Readonly<Record<string, string>>;
  /** The operation the tool calls (operationId in the API's specification). */
  operationId: string;
  method: string;
  path: string;
  /** `x-b3os-scope`: the edge lists a tool only to credentials that hold it. */
  scope: string;
  servedBy: string;
  /**
   * `preview`: the operation is `x-b3os-stage: preview`. The tool is listed only to an organization
   * with `flag` on (selectTools); absent for every other stage.
   */
  stage?: "preview";
  /** The operation's `x-b3os-flag`, set with `stage: "preview"`. */
  flag?: string;
  /** Path parameters, each an argument of the same name. */
  pathParams: readonly string[];
  queryParams: readonly McpTableQueryParam[];
  /** `json`: `bodyFields` arguments become the JSON body; `raw`: `content` (+ `encoding`) is the binary body. */
  body: "none" | "json" | "raw";
  bodyFields: readonly string[];
  rawFields: readonly string[];
  /** Arguments the tool consumes itself; never sent to the API. */
  toolArgs: readonly string[];
  /** Sent when the caller leaves them out. */
  bodyDefaults: Readonly<Record<string, unknown>>;
  queryDefaults: Readonly<Record<string, unknown>>;
  continueWith?: McpTableContinuation;
  /** Client-specific keys for tools/list `_meta` (Claude Code's `anthropic/maxResultSizeChars`, PD6). */
  meta?: Readonly<Record<string, unknown>>;
}
