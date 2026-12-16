# Security policy

## What this plugin does with authentication

Claude Native never handles Claude credentials. It runs the `claude` binary that
the user installed, and that binary authenticates with Anthropic using the login
the user created with `claude auth login` (or an API key, Bedrock, Vertex,
Foundry or a gateway configured by the user).

- It does not read `~/.claude/.credentials.json` or any credential file.
- It does not open an OAuth flow, show a login form, or accept tokens.
- It does not proxy, rewrite, record or replay model requests.
- It stores only its own session metadata under
  `$DSH_HOME/state/claude-native/`: the Claude session id, history fingerprints,
  and the last model catalog. No credentials, no message text.
- It passes documented SDK options and environment variables to the child
  process, and it does not modify the Claude Code binary.

## Reporting a vulnerability

Please use GitHub's private security advisories on this repository:

<https://github.com/Archmonger/dsh-claude-native/security/advisories/new>

Do not open a public issue for a vulnerability that could expose credentials,
session data, or command execution.

## Supported versions

The latest release on the default branch is supported. This is a small plugin
with no long-term support branches.
