# How opencode integrates Claude, and how this plugin follows it

Reviewed on 3 November 2026 against `anomalyco/opencode` at commit
`ff90ed91607cabf420a369e9009539c1aa0932af`.

## The idea in one sentence

opencode does not connect Claude through the API using a subscription token. It
adds a provider, `claude-agent`, that **runs the user's installed `claude`
program** through Anthropic's **official Claude Agent SDK**. Authentication, the
HTTP client and the request stay with Claude Code; opencode contributes the UI,
the tools and the history.

From the specification
[`specs/v2/claude-agent-provider.md`](https://github.com/anomalyco/opencode/blob/ff90ed91607cabf420a369e9009539c1aa0932af/specs/v2/claude-agent-provider.md):

> opencode runs the user's installed `claude` program through Anthropic's Claude
> Agent SDK.

> It only uses the public SDK. It never sits between Claude Code and Anthropic
> or changes Claude Code's requests.

> opencode never reads Claude Code's saved login. Users sign in with `claude` in
> their terminal. `/connect` only records that they chose this login method.

## The pieces

| File under `packages/core/src/plugin/provider/claude-agent/` | Role |
| --- | --- |
| `index.ts` | Registers the provider and skips environments that cannot spawn local processes. |
| `provider.ts` | Declares `claude-agent`, its model catalog and its prices. |
| `claude/probe.ts` | Starts `claude` without a prompt; reads version, account and models; measures context windows. |
| `claude/query-options.ts` | Builds the SDK options: isolation, tools, hooks, system prompt, model, effort. |
| `claude/session.ts` | One live `claude` process with streaming input and per-turn reading. |
| `claude/sessions.ts` | One process per harness session, resume, tool parking, fork and idle shutdown. |
| `claude/io.ts` | Everything outside opencode: find the binary, environment, on-disk sessions, fork. |
| `tools/server.ts` | In-process MCP server exposing opencode's tools to Claude. |
| `tools/pending.ts` | Pairs each `tool_use` with its result, in either arrival order. |
| `tools/hooks.ts` | `PreToolUse` for the call id, `PostToolUse` for images and PDFs. |
| `language-model/convert-*.ts` | Translates messages and the stream into opencode's vocabulary. |
| `sync/*.ts` | History fingerprints, checkpoints, continue/resume/branch decisions. |
| `instructions.ts` | Adds the agent role and opencode's instructions to Claude's prompt. |
| `integration.ts` | Records that the user chose the external Claude Code login. |

## The decisions that matter

### Login

- Finds `claude` on `PATH`, or uses `OPENCODE_CLAUDE_PATH`.
- Never reads `~/.claude/.credentials.json`, never opens an OAuth flow, never
  asks for a token.
- Any login works: subscription, API key, Bedrock, Vertex, a cloud account or an
  enterprise gateway.
- The user signs in with `claude auth login` in a terminal.

### What Claude sees

- Claude Code's system prompt (`preset: "claude_code"`), plus a short note that
  it runs inside opencode, plus the agent role and opencode's instructions
  (AGENTS.md, skills, MCP, references).
- opencode's date and environment are excluded because Claude Code writes its own.
- Claude Code's built-in tools are off (`tools: []`).
- opencode's tools arrive as an MCP server (`mcp__opencode__*`). A call is held
  until opencode executes it with its own permission system, then the result
  goes back to the parked process.
- A call to a tool that was not offered is answered by Claude Code itself; the
  plugin ignores it and never falls back to Claude Code's tools.
- A tool-list change restarts the process, because the SDK cannot swap tools
  while running.

### Isolation

Turned off on every launch:

- user/project/local settings (`settingSources: []`), settings hooks,
  `CLAUDE.md`, project MCP servers and skills;
- built-in tools;
- auto-compact, auto-memory, away summaries, tool search, advisor,
  non-streaming fallback and refusal fallback.

And three shell variables are cleared: `CLAUDE_CODE_SIMPLE` (would skip the
login), `CLAUDE_CODE_EFFORT_LEVEL` (would override the chosen effort) and
`MCP_TOOL_TIMEOUT` (would cap opencode's tools).

### Configuration

| opencode | Claude Code |
| --- | --- |
| `settings.baseURL` | `ANTHROPIC_BASE_URL` |
| `settings.apiKey` | `ANTHROPIC_API_KEY` |
| `settings.authToken` | `ANTHROPIC_AUTH_TOKEN` |
| `settings.headerTimeout` | `API_TIMEOUT_MS` |
| `settings.chunkTimeout` | `CLAUDE_STREAM_IDLE_TIMEOUT_MS` |
| `headers` | `ANTHROPIC_CUSTOM_HEADERS` |
| `body` | `CLAUDE_CODE_EXTRA_BODY` |
| `effort` | SDK option |
| max output tokens | `CLAUDE_CODE_MAX_OUTPUT_TOKENS` |

A model's config overrides the provider's. Everything is passed at launch;
changing any of it restarts the process.

### History

- opencode's history is the source of truth. Claude's replies are stored like
  any other model's.
- Claude cannot load history it did not write: when switching to Claude, what it
  has not seen is sent as one user message wrapped in
  `<conversation-checkpoint>`.
- Later, only the missing part is sent.
- After an edit or undo, the plugin copies Claude's transcript up to the last
  common checkpoint (`forkSession`) and continues from there.
- After an interrupted reply, Claude keeps its partial reply and the next
  message continues the same Claude session.

### Processes

- One `claude` process per session, stopped after five minutes idle.
- While a tool runs, the process is not idle: subagents, permission prompts and
  questions can take longer.
- It restarts when the system prompt, tools, connection or output limit change.
- Claude Code retries its own failures, so opencode does not retry.
- Usage keeps the highest count reported per message and uses the last call's
  input as context occupancy.

## Why this is defensible under Anthropic's rules

The current page is
[Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance.md).
It says:

> OAuth authentication is intended exclusively for purchasers of Claude Free,
> Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to
> support ordinary use of Claude Code and other native Anthropic applications.

> Developers building products or services that interact with Claude's
> capabilities, including those using the Agent SDK, should use API key
> authentication… Anthropic does not permit third-party developers to offer
> Claude.ai login into their own applications, or to route requests through
> Free, Pro, Max, or Ultra plan credentials on behalf of their users. Moreover,
> developers may not collect, store, or intermediate Claude.ai credentials or
> session tokens — sign-in to a Claude account must complete through Anthropic's
> own flow.

And, in the section about offering Claude Code inside a product:

> The Claude Code binary must not be modified. Claude Code must be installed and
> run as published by Anthropic, and customers may not remove, disable, or
> restrict any authentication method built into it.

> Nor does it prevent an end user from signing in to the unmodified Claude Code
> binary with their own Claude subscription, including where a platform hosts
> Claude Code…

The design fits the exception, not the prohibition:

1. **It offers no Claude.ai login.** No username/password, no OAuth, no token
   handling. The login happens in `claude`, Anthropic's own client.
2. **It does not collect, store or intermediate credentials.** The plugin never
   opens the credential file and never sees a token.
3. **It does not route Anthropic requests on anyone's behalf.** Every Anthropic
   request is made by the user's `claude` binary, on the user's machine, with
   the user's account. The plugin's private loopback wire endpoint only lets
   the local Harness middleware inspect/rewrite the provider request before
   Claude receives it; it does not handle credentials or forward Anthropic
   traffic through a shared service.
4. **It does not modify the binary.** It only passes documented options and
   environment variables.
5. **It does not disable authentication methods.** It clears
   `CLAUDE_CODE_SIMPLE`, which would bypass the login.
6. **Every user authenticates as themselves.** If the plugin is distributed,
   each person runs their own `claude auth login`; there is no shared credential.

Important nuance: the Agent SDK guide says that a **product** built on the SDK
should use API key authentication. That targets services that offer Claude to
their users. A local plugin running the user's own Claude Code is the case the
legal page explicitly permits. If this plugin ever becomes a hosted service that
provides Claude to third parties, the correct route is API keys (or a commercial
agreement), not the user's subscription.

Branding: the SDK guidelines allow "Claude Agent" and prohibit "Claude Code" as
a product name. This plugin is called **Claude Native** and uses no Claude Code
name or logo.

## What this plugin replicates, and what it does not

Replicated:

- provider `claude-native`, display name "Claude Native";
- the user's binary, no credential reading;
- the official SDK as the only path;
- harness tools over MCP with built-in tools off;
- id pairing through `PreToolUse` with a `_meta` fallback, and decoupled delivery;
- isolation of settings, memory, skills, compaction, fallbacks and tool search;
- the same connection variables and the same cleared variables;
- one process per session, resume, checkpoints, tool parking, idle shutdown;
- per-message usage with the highest report per message and the last call as
  context;
- model and effort discovery from Claude.

Not replicated (documented in the README):

- `forkSession` on edits: a new transcript plus a full checkpoint is used;
- side calls (titles, summaries) run in an ephemeral process rather than a
  cached branch;
- per-session `cwd`: DSH does not pass it in `GenerateOptions`, so it is a
  provider setting;
- PDFs as native documents: DSH delivers files as text handles.

## Verification

With Claude Code 2.1.317 and a subscription login:

- the SDK starts, reports the account and lists models;
- `dsh --profile claude-check` with `provider: claude-native` answers;
- a `bash` task produces `tool_call` → `tool_result` → a second call → answer;
- two separate DSH processes on the same session resume Claude's transcript
  (`41` → `42`) with a high cache-read count;
- the desktop Host reloads the bundle and rewrites the model catalog, proving
  the SDK runs inside the app.
