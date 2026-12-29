# @distlang/opencode-plugin

OpenCode plugin for capturing coding sessions and uploading them to Distlang Agent Debugger.

## Install

Add the plugin to your global OpenCode config:

`~/.config/opencode/opencode.json`

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@distlang/opencode-plugin@latest"]
}
```

This version requires OpenCode 2.4.5 or later. OpenCode 1 users should remain
on an earlier plugin release. OpenCode installs npm plugins automatically.

## Local use

The plugin uses `distlang` for authentication, API requests, and the local MCP
server:

- `distlang helpers auth status --json`
- `distlang helpers request ...`
- `distlang mcp`

If `distlang` is not already available, the plugin can install a managed copy automatically.

Managed install location:

```text
~/.cache/distlang/opencode-plugin/bin/distlang
```

Resolution order:

1. `DISTLANG_BIN`
2. `distlang` on `PATH`
3. managed plugin install
4. auto-install into the managed plugin path

## Auth

The plugin does not manage tokens directly.

It relies on Distlang CLI for auth and authenticated requests:

```bash
distlang helpers auth status
distlang helpers login
```

If the plugin installs a managed copy because `distlang` was missing, you can log in with that binary directly:

```bash
~/.cache/distlang/opencode-plugin/bin/distlang helpers login
```

The plugin uses:

- `distlang helpers auth status --json`
- `distlang helpers request POST /agent-debugger/v1/ingest ...`

If you are not logged in, the plugin logs one warning and continues without uploading.

## Distlang commands

The plugin registers these commands:

- `/distlang-start`
- `/distlang-stop`
- `/distlang-status`
- `/distlang-view [session-id]`
- `/distlang-view-local`

The legacy compact command also remains supported:

- `/distlang status`
- `/distlang start`
- `/distlang stop`
- `/distlang login`
- `/distlang logout`

If upgrading from the V1 plugin, remove or move the old `distlang*.md` command
files from `~/.config/opencode/commands/` (and any project command directories).
Those files override the plugin's command executors in OpenCode 2.

Command results are written to the server log, and to the debug log file when
enabled. This version does not show TUI toast notifications.

If `/distlang-start` finds that Distlang auth is missing, the plugin starts `distlang helpers login`, which opens the browser login flow.

### Command usage

Run these inside the OpenCode TUI:

```text
/distlang-start
/distlang-status
```

Commands:

- `/distlang-status`: show whether uploads are enabled, whether auth is available, and whether recent Agent Debugger sessions are visible
- `/distlang-start`: sign in if needed and enable Agent Debugger uploads
- `/distlang-stop`: disable Agent Debugger uploads without signing out
- `/distlang-view [session-id]`: open the latest uploaded OpenCode Agent Debugger session, the provided session id, or the Agent Debugger overview when no session is available yet
- `/distlang-view-local`: start/open the local Agent Debugger without requiring Distlang login

Legacy aliases remain available: `/distlang status`, `/distlang start`, `/distlang stop`, `/distlang login`, `/distlang logout`, and `/distlang view-local`.

Capture is off by default for new installations; existing explicit settings are
preserved. `/distlang-start` checks login before enabling capture and registers
the local, read-only MCP server when the resolved CLI supports `distlang mcp`.
An older CLI continues to work for capture but cannot provide MCP; update the
CLI or set `DISTLANG_BIN` to a compatible binary. A user-configured MCP server
named `distlang` is never overwritten. `/distlang-stop` does not disconnect an
already connected MCP server; use OpenCode's `/mcps` controls for that.

If Distlang cloud login is unavailable, the plugin attempts to save session snapshots to the local Agent Debugger instead of dropping them. The local fallback expects `distlang-agent-debugger` to be installed and available on `PATH`, or configured with `DISTLANG_AGENT_DEBUGGER_BIN`.

## Declared model identity

Optionally set `DISTLANG_MODEL_IDENTITIES` in the OpenCode server's environment
to a JSON array. Each entry matches the exact OpenCode provider and model IDs;
only matching LLM calls carry the declaration:

```bash
export DISTLANG_MODEL_IDENTITIES='[{"provider":"modal","model":"YOUR_ENDPOINT_MODEL_ID","repository":"zai-org/GLM-5.4","revision":"e123c583d8cea643b7fec941d9b4b925a4ca4c2b","adapter":null}]'
```

Use `"adapter":{"sha256":"<64 lowercase hex characters>"}` for an adapter
artifact, or `null` to declare that there is none. The revision must be a full
40-character lowercase Hugging Face commit SHA. Multiple entries may identify
different models; duplicate provider/model pairs or invalid entries disable the
entire configuration. Do not put credentials in this setting. Changes require a
new plugin instance; for an isolated run, use `opencode run --standalone`.

The identity is stored under each LLM step's `payload_json.model_identity` with
`confidence: "declared"`. It is supplied by the user and **does not verify**
the server's loaded weights or adapter. Omit the setting when the identity is
unknown. Agent Debugger's dashboard may not yet display these fields.

## Debugging

```bash
DISTLANG_OPENCODE_DEBUG=1 opencode
```

Useful overrides:

```bash
DISTLANG_BIN=/path/to/distlang opencode
DISTLANG_STORE_BASE_URL=https://api-staging.distlang.com opencode
DISTLANG_AUTH_BASE_URL=https://auth-staging.distlang.com opencode
DISTLANG_AGENT_DEBUGGER_BASE_URL=http://127.0.0.1:4817 opencode
DISTLANG_AGENT_DEBUGGER_BIN=/path/to/distlang-agent-debugger opencode
DISTLANG_OPENCODE_NO_INSTALL=1 opencode
DISTLANG_OPENCODE_INSTALL_DIR=/tmp/distlang-plugin-bin opencode
DISTLANG_OPENCODE_STATE_FILE=/tmp/distlang-plugin-state.json opencode
DISTLANG_OPENCODE_LOG_FILE=/tmp/distlang-opencode.log opencode
```

To inspect whether uploads are visible after a run:

```bash
distlang helpers request GET /agent-debugger/v1/sessions --json
```

## Captured Model

The plugin builds a session-batch payload for Distlang Agent Debugger:

- `session`
- `interaction`
- `step`

Step kinds currently emitted when observable:

- `llm_call`
- `tool_call`
- `file_edit`

## Development

```bash
npm test
npm run pack:check
```

### Local OpenCode integration test

The repository includes a live local integration harness. It is not included in the published npm package.

The harness uses your existing local OpenCode auth to run the requested model. It does not read, copy, or print OpenCode credential files. It writes only a temporary OpenCode config that loads this local plugin source.

```bash
npm run test:opencode -- --model <provider/model>
```

If `--model` and `OPENCODE_MODEL` are omitted, the harness defaults to `openai/gpt-5.5`. Use a model available in your installation, as shown by `opencode models`.

Useful flags:

- `--require-upload` fails unless Distlang auth is available and the uploaded Agent Debugger session validates.
- `--keep-session` keeps the uploaded Agent Debugger session for dashboard inspection.
- `--keep-temp` keeps temporary logs and fixtures for debugging. Do not commit those files.
- `--verbose` prints redacted command output.

The default test validates local plugin capture from the plugin debug log. If `distlang` is authenticated, it also validates the uploaded session and deletes it unless `--keep-session` is set.

For upload validation, the harness resolves Distlang from `DISTLANG_BIN`, `distlang` on `PATH`, or the plugin-managed binary at `~/.cache/distlang/opencode-plugin/bin/distlang`.

## Release

This repo uses a manual release flow.

1. Verify the package locally:

```bash
npm run release
```

2. Push the release commit:

```bash
git push origin main
```

3. Publish to npm:

```bash
npm run publish:public
```

4. Create and push the release tag:

```bash
git tag -a v0.1.0 -m "v0.1.0"
git push origin v0.1.0
```

5. Optional GitHub release:

```bash
gh release create v0.1.0 --title "v0.1.0"
```
