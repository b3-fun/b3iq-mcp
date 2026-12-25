// Zero-dependency edit-distance typo suggestions for MCP tool names, methods, arguments, and enum values.
// Uses Optimal String Alignment (restricted Damerau-Levenshtein) distance with case/separator normalization
// and shared-segment trimming so sibling tools (e.g. vision_scrape vs vision_crawl) never produce noisy hints.

export interface SuggestOptions {
  /** Maximum number of suggestions to return (default 3). */
  maxResults?: number;
}

/**
 * Optimal String Alignment (restricted Damerau-Levenshtein) distance: insertion, deletion, substitution,
 * and adjacent transposition each cost 1.
 */
export function damerauLevenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev2 = new Int32Array(n + 1);
  let prev1 = new Int32Array(n + 1);
  let curr = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) prev1[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      const del = (prev1[j] as number) + 1;
      const ins = (curr[j - 1] as number) + 1;
      const sub = (prev1[j - 1] as number) + cost;
      let best = del < ins ? del : ins;
      if (sub < best) best = sub;
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === cb) {
        const trans = (prev2[j - 2] as number) + 1;
        if (trans < best) best = trans;
      }
      curr[j] = best;
    }
    const tmp = prev2;
    prev2 = prev1;
    prev1 = curr;
    curr = tmp;
  }
  return prev1[n] as number;
}

function normalize(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[-.\s/]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

/**
 * Strips matching leading and trailing `_`-separated segments when both sides have multiple segments,
 * preventing a shared namespace prefix (`vision_`, `sandbox_`) or suffix (`_file`) from letting
 * unrelated verbs (`scrape` vs `crawl`, `read` vs `write`) fall under the edit-distance cutoff.
 */
function stripSharedSegments(a: string, b: string): [string, string] {
  const partsA = a.split("_");
  const partsB = b.split("_");
  let start = 0;
  while (start < partsA.length - 1 && start < partsB.length - 1 && partsA[start] === partsB[start]) {
    start++;
  }
  let endA = partsA.length;
  let endB = partsB.length;
  while (endA - start > 1 && endB - start > 1 && partsA[endA - 1] === partsB[endB - 1]) {
    endA--;
    endB--;
  }
  return [partsA.slice(start, endA).join("_"), partsB.slice(start, endB).join("_")];
}

function maxEditDistance(a: string, b: string): number {
  const minLen = Math.min(a.length, b.length);
  const maxLen = Math.max(a.length, b.length);
  if (minLen <= 1) return 0;
  if (minLen <= 3) return maxLen <= 4 ? 1 : 0;
  return Math.max(2, Math.floor(minLen / 3));
}

interface CandidateMatch {
  candidate: string;
  tier: number;
  coreDist: number;
  fullDist: number;
  rawDist: number;
  lenDiff: number;
  index: number;
}

/**
 * Returns the closest candidate names for `input`, ordered best-first, capped at `maxResults` (default 3).
 * Returns `[]` when no candidate is close enough (e.g. gibberish or unrelated identifiers).
 */
export function suggestClosest(input: string, candidates: readonly string[], opts?: SuggestOptions): string[] {
  const maxResults = Math.max(0, opts?.maxResults ?? 3);
  if (maxResults === 0) return [];
  const normA = normalize(input);
  if (!normA) return [];

  const seen = new Set<string>();
  const matches: CandidateMatch[] = [];

  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index];
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const normB = normalize(candidate);
    if (!normB) continue;

    const rawDist = damerauLevenshtein(input, candidate);
    const lenDiff = Math.abs(candidate.length - input.length);

    // Tier 0: exact match after case & separator normalization (e.g. `sandbox-exec` -> `sandbox_exec`).
    if (normA === normB) {
      matches.push({ candidate, tier: 0, coreDist: 0, fullDist: 0, rawDist, lenDiff, index });
      continue;
    }

    const fullDist = damerauLevenshtein(normA, normB);
    const [coreA, coreB] = stripSharedSegments(normA, normB);
    const coreDist = coreA === normA && coreB === normB ? fullDist : damerauLevenshtein(coreA, coreB);

    // Tier 1: within edit-distance threshold on both full string and segment-trimmed core.
    if (fullDist <= maxEditDistance(normA, normB) && coreDist <= maxEditDistance(coreA, coreB)) {
      matches.push({ candidate, tier: 1, coreDist, fullDist, rawDist, lenDiff, index });
      continue;
    }

    // Tier 2: strong-prefix truncation/typo (e.g. `sandbx` -> `sandboxes`, `warn` -> `warning`).
    const prefix = commonPrefixLength(coreA, coreB);
    const coreMin = Math.min(coreA.length, coreB.length);
    const coreMax = Math.max(coreA.length, coreB.length);
    const exactPrefix =
      coreMin >= 4 &&
      (coreB.startsWith(coreA) || coreA.startsWith(coreB)) &&
      coreDist <= Math.min(4, Math.ceil(coreMax / 2));
    if (
      exactPrefix ||
      (prefix >= 4 && coreMin >= 4 && prefix / coreMin >= 0.7 && coreDist <= Math.min(3, Math.floor(coreMax / 3)))
    ) {
      matches.push({ candidate, tier: 2, coreDist, fullDist, rawDist, lenDiff, index });
      continue;
    }

    // Tier 3: token-prefix fallback (e.g. `deploy-app` -> `deploy` or `vision` -> `vision_scrape`).
    if ((normB.length >= 3 && normA.startsWith(`${normB}_`)) || (normA.length >= 4 && normB.startsWith(`${normA}_`))) {
      matches.push({ candidate, tier: 3, coreDist, fullDist, rawDist, lenDiff, index });
    }
  }

  if (!matches.length) return [];

  matches.sort(
    (x, y) =>
      x.tier - y.tier ||
      x.coreDist - y.coreDist ||
      x.fullDist - y.fullDist ||
      x.rawDist - y.rawDist ||
      x.lenDiff - y.lenDiff ||
      x.index - y.index,
  );

  const bestTier = matches[0]?.tier ?? 0;
  // Exact normalized matches suppress noisier lower tiers; strong edit-distance matches suppress broad token-prefix fallbacks.
  const filtered =
    bestTier === 0 ? matches.filter((m) => m.tier === 0) : bestTier <= 2 ? matches.filter((m) => m.tier <= 2) : matches;

  return filtered.slice(0, maxResults).map((m) => m.candidate);
}

/** Formats suggestions as a concise human-readable hint (`Did you mean "a", "b"?`), or `""` if empty. */
export function formatDidYouMean(suggestions: readonly string[]): string {
  if (!suggestions.length) return "";
  return `Did you mean ${suggestions.map((s) => `"${s}"`).join(", ")}?`;
}
