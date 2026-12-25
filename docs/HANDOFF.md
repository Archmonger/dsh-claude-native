# Handoff — maintaining `dsh-claude-native`

This file is written for a new DeepSeek Harness session opened in the
`dsh-claude-native` workspace. Read it first, then work from the repository.

## What this repository is

A Host bundle for DeepSeek Harness that registers the `claude-native` model
provider. It follows opencode's design: run the user's own, unmodified `claude`
binary through Anthropic's official Claude Agent SDK. Authentication stays in
Claude Code; the plugin contributes the harness tools (over MCP), history,
sessions and usage accounting.

Public repository: <https://github.com/Archmonger/dsh-claude-native>

Current release: `v1.2.0` (MIT).

## State on the author's machine

- Repository and installed bundle: `/Users/carlos/dsh-plugins/dsh-claude-native`
  (the profile links to this exact directory, so do not move it without
  reinstalling the bundle).
- Registered workspace: `dsh-claude-native`
  (`1257a4f4-d62a-4ded-b594-178824652aa1`).
- The provider is installed in the `desktop` profile as `dsh-claude-native` and
  loaded by the Host. After changing `lib/*.js`, reload the plugin row or restart
  DSH so the Host loads the new module generation.
- Model catalog cache: `~/.dsh/state/claude-native/models.json`.
- Session records: `~/.dsh/state/claude-native/sessions.json`.
- `npm test` runs the offline unit/regression suite (Node's module mocks are used by the adapter test).
- `npm run smoke` performs real Claude calls and spends tokens. It uses a
  temporary `DSH_HOME`, so it does not touch real state.

## Architecture

```
DeepSeek Harness ──MCP tools──► `claude` (user login) ──► Anthropic
      history, UI                 official Agent SDK
```

- `index.js` registers the `LlmAdapter` for provider `claude-native`.
- `lib/adapter.js` is the session state machine: launch fingerprint, resume,
  tool parking, idle shutdown, usage.
- `lib/session.js` wraps one `claude` process (`query()`, streaming input,
  per-turn reading, usage aggregation).
- `lib/tools.js` is the in-process MCP server plus `PendingTools` and the
  `PreToolUse` id hook.
- `lib/history.js` fingerprints harness messages, matches prefixes, builds
  `<conversation-checkpoint>` content (preserving producer kind/form, hidden
  context, compaction checkpoints and tool calls) and collects tool results.
- `lib/openai-wire.js` converts Harness request options and response streams to
  and from standard OpenAI Chat Completions wire format, preserving message
  provenance, tool calls/arguments, images and usage.
- `lib/mtm-server.js` is the loopback middleware wire server (random port,
  per-instance bearer token). `lib/adapter.js` routes the registered provider
  through it via captured Host `fetch` so Host middleware sees/re-writes the
  request before Claude receives it.
- `lib/turn.js` converts SDK messages into harness stream chunks.
- `lib/catalog.js` probes Claude for models, context windows and efforts.
- `lib/config.js` exports the Settings → Models schema (`models` volatile field).
- `client/client.js` registers the Claude models settings card.
- `lib/env.js` holds the isolation environment and connection mapping.
- `lib/store.js` persists Claude session ids and the model catalog.
- `lib/errors.js` maps SDK failures to harness error codes.

## Prompt-cache findings (important)

Measured on a real 28-step turn with `claude-haiku` (Claude Code 2.1.317):

- Real steady-state hit: 97–99.8% per tool round; 95.4% across the whole turn.
- Step 1 is 0% by definition: the new prefix is written.
- Step 4 dropped to 25% because a 69k-token thinking block became new prefix and
  had to be written on the next call. Native Claude Code does the same.
- Two reporting bugs were fixed in `lib/session.js` and `lib/turn.js`:
  1. `totalTokens` was missing, so DSH's turn panel computed
     `cacheRead / (totalTokens - outputTokens)` with `NaN`. The snapshot now
     reports `totalTokens = input + cacheRead + cacheWrite + output`.
  2. `SDKResultMessage.usage` was applied on top of per-message usage. That field
     is the whole turn's aggregate, so the last step doubled the turn (6.54M
     recorded vs 3.35M real cache reads). It is now a fallback only when no
     per-message usage arrived.

Do not regress either fix. `npm run smoke` prints the per-step cache hit and is
the quickest check.

## Open work / known limitations

- `forkSession` on an edited history is not implemented; the adapter rebuilds a
  transcript and sends a checkpoint (correct but loses the cached prefix).
- Titles and compaction use an ephemeral process without tools, not a cached
  branch of the conversation.
- The loopback wire layer adds a local serialization hop per turn; keep the
  cancellation, backpressure and retiring-disposal paths covered by the wire
  tests when changing either side.
- `cwd` is a provider setting; DSH does not pass the session directory in
  `GenerateOptions`.
- PDFs are not sent as native documents; DSH delivers files as text handles.
- The whole DSH system prompt is appended to Claude Code's prompt, so its
  date/environment section may appear twice.
- The `totalTokens`/result-usage fixes apply to new steps. Historical session
  logs recorded before them stay inflated (session logs are immutable).

## Policy constraints

Do not:

- read `~/.claude/.credentials.json` or any credential store;
- implement an OAuth or login flow, or ask for a token;
- read credentials, or proxy/record/replay Anthropic requests outside the
  user's own `claude` process; the loopback wire endpoint is local-only and
  exposes the Host's provider request to Host middleware, not Claude
  credentials or Anthropic egress;
- modify the Claude Code binary or disable an authentication method;
- call the product "Claude Code". The allowed name is "Claude Agent".

Keep the README's compliance section and links to Anthropic's
[Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance.md)
and the [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview.md)
current. For a hosted product, the correct route is API keys, not a user's
subscription.

## Release checklist

```sh
npm install
npm run smoke                 # real calls; temporary DSH_HOME
git status
git add ...
git commit -m "..."
git push origin main
gh release create vX.Y.Z --title ... --notes ...
```

After changing runtime files, reload the plugin row in DSH, then confirm the
model catalog probe rewrites `~/.dsh/state/claude-native/models.json` (it proves
the Host loaded the new module and ran the SDK).
After changing client files, refresh the web shell and confirm the Claude
models card appears when the provider row is opened for editing.
