// The MCP payload budget: what `tools/list` sends by default. A model reads every listed schema on
// every turn, and the full table cost 22,080 bytes for the 15 core tools (2026-11-03; 21,475 on production on 11-02,
// about 16% of a 32,768-token context, challenge.md 1.2), most of it argument prose.
//
// The compact listing keeps what picks a tool and shapes a call:
//   - the tool's name, title and description, unchanged;
//   - every top-level argument with its type, enum and requiredness;
//   - its `brief`: a short text written for this list, with the tool's own default and limits, and the shape
//     of an object or array argument. gen-table.mjs refuses a core tool that has an argument without one. Until then
//     scalar arguments had no text here, so an agent (and every directory that rates the list) saw bare names;
//   - an object argument's required fields, not its nested properties; without a brief (opt-in toolsets), the first
//     sentence of an object or array argument's description;
//   - for an array, its items' type and enum.
// Left out: the full descriptions, defaults, patterns, bounds, formats and nested properties. The full schema still
// checks every call, and a refused call quotes the full description of each argument it names (detailFor, used by
// server.ts). `detail: "full"` (`?detail=full` on /mcp, `--detail full` or B3IQ_MCP_DETAIL=full on stdio) lists the
// full schemas.

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Longest first sentence kept for an object or array argument. */
export const MAX_ARG_DESCRIPTION = 160;

/**
 * The first sentence of `text`, at most MAX_ARG_DESCRIPTION characters: up to the first ". " (or ".\n") that is
 * outside backticks, braces, brackets and parentheses, so an inline example such as `{say: 'Open billing.'}` is never
 * cut in half. A longer sentence is cut at a word boundary and ends with an ellipsis.
 */
export function firstSentence(text: string): string {
  let depth = 0;
  let code = false;
  let end = text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "`") code = !code;
    else if (!code && (ch === "{" || ch === "[" || ch === "(")) depth++;
    else if (!code && (ch === "}" || ch === "]" || ch === ")")) depth = Math.max(0, depth - 1);
    else if (!code && depth === 0 && ch === "." && (i + 1 === text.length || /\s/.test(text[i + 1] ?? ""))) {
      end = i + 1;
      break;
    }
  }
  const s = text.slice(0, end).replace(/\s+/g, " ").trim();
  if (s.length <= MAX_ARG_DESCRIPTION) return s;
  const cut = s.slice(0, MAX_ARG_DESCRIPTION - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > 80 ? cut.slice(0, space) : cut).replace(/[,;:]$/, "")}…`;
}

const typeOf = (s: Obj): unknown => s.type;
const isComposite = (s: Obj): boolean => {
  const t = typeOf(s);
  const types = Array.isArray(t) ? t : [t];
  return types.includes("object") || types.includes("array");
};

/** An array's items: their type and enum only (an object item is just `{type: "object"}`). */
function items(schema: unknown): unknown {
  if (!isObj(schema)) return schema;
  const out: Obj = {};
  if (schema.type !== undefined) out.type = schema.type;
  if (Array.isArray(schema.enum)) out.enum = Object.freeze([...schema.enum]);
  if (schema.const !== undefined) out.const = schema.const;
  return Object.freeze(out);
}

/** One top-level argument in the compact listing. */
function argument(schema: unknown, brief: string | undefined): unknown {
  if (!isObj(schema)) return schema;
  const out: Obj = {};
  if (schema.type !== undefined) out.type = Array.isArray(schema.type) ? Object.freeze([...schema.type]) : schema.type;
  if (Array.isArray(schema.enum)) out.enum = Object.freeze([...schema.enum]);
  if (schema.const !== undefined) out.const = schema.const;
  if (Array.isArray(schema.required) && schema.required.length) out.required = Object.freeze([...schema.required]);
  if (schema.items !== undefined) out.items = items(schema.items);
  for (const k of ["oneOf", "anyOf"] as const)
    if (Array.isArray(schema[k])) out[k] = Object.freeze((schema[k] as unknown[]).map(items));
  if (brief) out.description = brief;
  else if (isComposite(schema) && out.enum === undefined && typeof schema.description === "string") {
    out.description = firstSentence(schema.description);
  }
  return Object.freeze(out);
}

type Briefs = Readonly<Record<string, string>>;
const NO_BRIEFS: Briefs = Object.freeze({});
const compactCache = new WeakMap<Obj, { briefs: Briefs; out: Obj }>();

/**
 * The compact form of a tool's input schema with its arguments' `briefs` (memoized and frozen by the identity of
 * both).
 */
export function compactSchema(schema: Obj, briefs: Briefs = NO_BRIEFS): Obj {
  const cached = compactCache.get(schema);
  if (cached?.briefs === briefs) return cached.out;
  const out: Obj = { type: schema.type ?? "object" };
  if (isObj(schema.properties)) {
    out.properties = Object.freeze(
      Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, argument(v, briefs[k])])),
    );
  }
  if (Array.isArray(schema.required) && schema.required.length) out.required = Object.freeze([...schema.required]);
  if (schema.additionalProperties === false) out.additionalProperties = false;
  Object.freeze(out);
  compactCache.set(schema, { briefs, out });
  return out;
}

/**
 * The full description of the argument a JSON pointer names (`/beats/0/do/0/kind` finds `beats`, then each level
 * that has one, and keeps the deepest), or null. Pointers are the API's and checkArgs' `errors[].pointer`.
 */
export function argumentDetail(schema: Obj, pointer: string): { path: string; description: string } | null {
  const segs = pointer
    .split("/")
    .slice(1)
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur: unknown = schema;
  let found: { path: string; description: string } | null = null;
  const seen: string[] = [];
  for (const seg of segs) {
    if (!isObj(cur)) break;
    if (isObj(cur.properties) && seg in cur.properties) cur = cur.properties[seg];
    else if (cur.items !== undefined && /^\d+$/.test(seg)) cur = cur.items;
    else break;
    seen.push(seg);
    if (isObj(cur) && typeof cur.description === "string")
      found = { path: seen.join("."), description: cur.description };
  }
  return found;
}

/**
 * The lines a refused call adds for the arguments its errors name: each argument's full description, once, so a
 * model that wrote a call from the compact listing gets the detail it left out exactly when it needs it.
 */
export function detailFor(schema: Obj, errors: readonly { pointer: string }[]): string[] {
  const out = new Map<string, string>();
  for (const e of errors) {
    const d = argumentDetail(schema, e.pointer);
    if (d && !out.has(d.path)) out.set(d.path, d.description.replace(/\s+/g, " ").trim());
  }
  return [...out].map(([path, d]) => `${path}: ${d}`);
}
