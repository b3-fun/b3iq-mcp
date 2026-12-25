// The server's prompts: a few first things to try, which a client offers the person as commands. Claude
// Code lists each as `/b3iq:<name> (MCP)` and runs it as `/mcp__b3iq__<name>`. A prompt only asks the model to use
// tools, so it is listed only when the caller has every tool it names, and it never carries anything but the
// person's own argument.

export interface PromptDef {
  name: string;
  title: string;
  description: string;
  arguments?: readonly { name: string; description: string; required: boolean }[];
  /** Every tool the text asks for. */
  tools: readonly string[];
  text(args: Readonly<Record<string, string>>): string;
}

const EXAMPLE_URL = "https://example.com";
const URL_ARGUMENT = [
  { name: "url", description: `The page's address (${EXAMPLE_URL} when left out)`, required: false },
] as const;

/** A person's argument a prompt can't use. Its message is shown to them. */
export class PromptArgumentError extends Error {}

/** An http(s) address from the `url` argument, or the example page. Throws PromptArgumentError on anything else. */
function pageUrl(args: Readonly<Record<string, string>>): string {
  const raw = args.url?.trim();
  if (!raw) return EXAMPLE_URL;
  // People type `b3iq.org`, not `https://b3iq.org`.
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  if (url?.protocol !== "https:" && url?.protocol !== "http:") {
    throw new PromptArgumentError("url must be a web address, such as https://example.com");
  }
  return url.href;
}

export const PROMPTS: readonly PromptDef[] = [
  {
    name: "try-sandbox",
    title: "Run code in a sandbox",
    description: "Run a one-line Python program in a cloud sandbox, then delete the sandbox",
    tools: ["sandbox_create", "sandbox_exec", "sandbox_delete"],
    text: () =>
      'Create a B3IQ sandbox with sandbox_create, run python3 -c "print(sum(range(101)))" in it with sandbox_exec, ' +
      "show me the output and delete the sandbox with sandbox_delete.",
  },
  {
    name: "screenshot",
    title: "Take a screenshot of a page",
    description: "Take a screenshot of a web page and say what is on it",
    arguments: URL_ARGUMENT,
    tools: ["render_screenshot"],
    text: (args) =>
      `Take a screenshot of ${pageUrl(args)} with B3IQ's render_screenshot and tell me what is on the page.`,
  },
  {
    name: "read-page",
    title: "Read a web page",
    description: "Read a web page in a cloud browser and summarize it",
    arguments: URL_ARGUMENT,
    tools: ["vision_scrape"],
    text: (args) => `Read ${pageUrl(args)} with B3IQ's vision_scrape and give me a short summary.`,
  },
];
