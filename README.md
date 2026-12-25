<img src="https://b3iq.org/brand/kit/b3iq-app-icon-256.png" alt="B3IQ" width="80" height="80">

# B3IQ MCP server

Gives your coding agent tools that run on B3IQ instead of your computer: isolated sandboxes for code, real browsers for web pages, screenshots and product videos, and actions in other services.

It works with Claude Code, Cursor, Codex and any other MCP client. [Docs](https://docs.b3iq.org/sdks/mcp) · [npm](https://www.npmjs.com/package/@b3iq/mcp) · [Official MCP Registry](https://registry.modelcontextprotocol.io/) (`org.b3iq/platform`)

## Connect

**With a browser sign-in.** The hosted server needs no install and no key in Claude Code:

```bash
claude mcp add --transport http b3iq https://api.b3iq.org/mcp
```

Type `/mcp` in Claude Code, choose `b3iq` and sign in. Other clients take the same address, `https://api.b3iq.org/mcp`. [Setup for each client](https://docs.b3iq.org/quickstart/mcp)

**On your computer.** This repository is that server. It needs Node.js 22.3 or newer and [a B3IQ key](https://docs.b3iq.org/quickstart#get-a-key):

```json
{
  "mcpServers": {
    "b3iq": {
      "command": "npx",
      "args": ["-y", "@b3iq/mcp@0.3"],
      "env": { "B3IQ_API_KEY": "b3iq_key_..." }
    }
  }
}
```

It starts and lists its tools without a key. A call needs one.

**Then say this to your agent:**

> Create a B3IQ sandbox, run `python3 -c "print(sum(range(101)))"` in it, show me the output and delete the sandbox.

## Tools

These 16 are always listed:

| Tool | What it does |
|---|---|
| `vision_scrape` | Reads a web page as Markdown, HTML, links or JSON |
| `vision_map` | Lists a site's URLs |
| `vision_crawl` | Reads many pages of a site |
| `vision_act` | Clicks, types and signs in on a page |
| `parse_document` | Reads a PDF or another document to Markdown |
| `render_screenshot` | Takes a screenshot |
| `render_video` | Records a product video |
| `sandbox_create` | Starts a sandbox |
| `sandbox_exec` | Runs a command in it |
| `sandbox_read_file` | Reads a file in it |
| `sandbox_write_file` | Writes a file in it |
| `sandbox_delete` | Deletes it |
| `routine_run` | Runs one of your saved automations |
| `actions_search` | Finds an action in another service |
| `actions_describe` | Says what an action needs |
| `actions_call` | Runs an action |

More come in groups, such as sandbox snapshots, browser sessions, traces and agents. [All tools and the scopes they need](https://docs.b3iq.org/sdks/mcp)

## Options

| Option | Variable | What it does |
|---|---|---|
| `--toolsets sandboxes,vision` | `B3IQ_MCP_TOOLSETS` | Adds groups of tools, or `all` |
| `--tools vision_scrape,sandbox_exec` | `B3IQ_MCP_TOOLS` | Lists only these tools |
| `--packs github,slack` | `B3IQ_MCP_PACKS` | Lists a service's actions as tools |
| `--effects read` | `B3IQ_MCP_EFFECTS` | Keeps only the pack actions that read |
| `--routines digest,triage` | `B3IQ_MCP_ROUTINES` | Lists your automations as tools |
| `--detail full` | `B3IQ_MCP_DETAIL` | Describes every argument in full |

`npx -y @b3iq/mcp --help` lists them all.

## What it does with your key

It reads `B3IQ_API_KEY`, or the key you saved with `b3iq inference key-save`. It never uses the login of the `b3iq` command line, because that one can do more than an agent should. You choose [what a key may do](https://docs.b3iq.org/concepts/auth#scopes).

## Build it yourself

```bash
npm install
npm test        # builds, then starts the server and talks to it; needs no key
node bin/b3iq-mcp.js --help
```

With Docker:

```bash
docker build -t b3iq-mcp .
docker run -i --rm -e B3IQ_API_KEY b3iq-mcp
```

| Folder | What is in it |
|---|---|
| `src/server.ts`, `src/stdio.ts` | The MCP protocol, and the server over stdin and stdout |
| `src/table.gen.ts` | Every tool's name, description and arguments, generated from our API's specification |
| `src/table.ts`, `src/handlers/` | How each tool calls the API and words its answer |

We update this repository with each release of [`@b3iq/mcp`](https://www.npmjs.com/package/@b3iq/mcp). The code here is version 0.3.13. Found a problem? [Open an issue](https://github.com/b3-fun/b3iq-mcp/issues).

## License

[Apache 2.0](LICENSE)
