# deepseek-modulator

Runtime guards for DeepSeek models in Hermes sessions — a port of
[@pathguided/pi-modulator](https://github.com/PathGuided/pi-modulator) to Hermes agent plugins.
The repository is `hermes-pi-modulator`; the plugin itself is called `deepseek-modulator`.

The upstream engine, its JSON rule profiles and schemas are vendored under `engine/` unchanged
(Apache-2.0, see `NOTICE`). This repository adds the Hermes adapter only: hooks that feed Hermes
tool calls into the engine and append the engine's short notes to tool results, plus a long-lived
Node bridge so one session keeps one engine state.

## What it does

When the active model matches a profile (`deepseek/deepseek-flash` for the bundled
`deepseek-official-v2`), the plugin watches tool calls and results and appends a short note to the
tool result when a known DeepSeek failure pattern shows up:

- source files patched through the shell (`cat > file.mjs <<EOF`, `sed -i`, `python -c ... write`)
  → switch to `patch` / `write_file`;
- a failed `patch` anchor → hint to copy the exact old text and read the target range;
- a truncated file write, a missing path (ENOENT) → nearby checkout files;
- serial single-file lookups and one-tool-call turns → batching hint;
- post-commit hygiene and regressions from a passing green checkpoint.

It also adds a compact environment fact sheet on the first turn (host, node version, repo markers,
git head) and refuses a recursive traversal of `$HOME` (or its ancestor) before the command runs.

Silent turns inject zero bytes: the hook returns `None`, nothing is added to the context.

## Requirements

- Hermes Agent `>= 1.0.0`;
- Node.js `>= 22.19` on `PATH` (the engine is ESM and runs on plain `node`; Bun is not needed).

## Install

From this repository (once it is published):

```sh
hermes plugins install https://github.com/dimanimda/hermes-pi-modulator
hermes plugins enable deepseek-modulator
```

The plugin loads on the next session start; no restart of the agent process is required for hooks
after `enable` (the gateway hot-reloads hooks).

## Settings

`config.yaml` → `plugins.entries.deepseek-modulator.settings`:

| Key | Default | Meaning |
| --- | --- | --- |
| `role` | `ambient` | `ambient` (notes to tool results) or `off`. `build`/`review` are not enabled in this port. |
| `shadow` | `false` | Only record what *would have fired* in `plugin-data/deepseek-modulator/events.jsonl`. Env: `MODULATOR_SHADOW=1`. |
| `profile` | `deepseek-official-v2` | Bundled profile id, local JSON path or https URL. |
| `profile_sha` | empty | Expected SHA-256 of the profile; when set, a mismatching profile is refused. |
| `engine_path` | empty | Override the bundled `engine/` with another checkout of PathGuided/pi-modulator. Env: `MODULATOR_ENGINE`. |
| `provider` | empty | Provider name for profile activation; empty reads `model.provider` from `config.yaml`. |

Kill switch: `MODULATOR_OFF=1` disables all hooks.

In-session command: `/modulator status`, `/modulator off`, `/modulator ambient`,
`/modulator load <id|path|url> [sha256]`, `/modulator spec <path>`.

## Ported and not ported

Ported (ambient role, 9 of the 18 rules of the bundled profile): tool-result nudges, the turn-1
environment fact sheet, the broad-traversal block.

Not ported yet:

- `build` and `review` roles: they need the upstream meta-tools `modulator_artifact`,
  `modulator_complete_build`, `modulator_complete_review` and a task specification; Hermes caches
  a plugin tool's `check_fn` verdict, so those tools must be registered at load time — deferred.
- the profile's `assistant_prefill` and `native_tool_contract` pathways (Pi-specific); those rules
  fall back to the engine's `tool_result_nudge` pathway.
- a per-session thinking-level ceiling; Hermes sets the reasoning level in config, not per session.

Known rough edges: the traversal guard compares targets against the *session* cwd and does not
follow `cd` inside the command, so with a session cwd equal to `$HOME` a plain `find .` is refused;
`du` is misread as a recursive traversal for the same reason.

## How it works

`bridge.mjs` is a Node child process per session; `__init__.py` starts it on `on_session_start` and
talks line-delimited JSON over stdio:

| Hermes hook | Engine call |
| --- | --- |
| `pre_llm_call` | `startTurn`, `turn1` (fact sheet as `{"context": ...}` on the first turn) |
| `pre_tool_call` | `toolCall` (block → `{"action":"block","message":...}`, argument fix → `modify`) |
| `transform_tool_result` | `toolResult` (notes appended to the result string) |
| `pre_verify` | `beforeSettle` (completion gate for build/review roles) |
| `post_llm_call` | `endTurn` (single-call streak tracking) |
| `on_session_end` | bridge process stopped |

Tool names are translated for the engine: `terminal→bash`, `patch→edit`, `read_file→read`,
`write_file→write`, `search_files→grep`. Everything fails open: a dead or slow bridge makes the
plugin silent.

## Diagnostics

- `hermes plugins validate <repo>` — manifest, registration and security checks.
- `hermes plugins doctor deepseek-modulator` — runtime discovery and hooks.
- `plugin-data/deepseek-modulator/events.jsonl` — every fired rule (session, rule, action);
  `would_have_fired` lines in shadow mode.
- `plugin-data/deepseek-modulator/bridge.stderr.log` — Node bridge errors.

## Disclosure

- Spawns one `node` process per session (about 50 MB) that stays alive until `on_session_end` or
  process exit; it reads files under the session cwd only when the engine inspects an edit anchor.
- Makes no network calls unless a profile is configured as an `https://` URL (`profile` setting).
- Appends text to tool results and may block one class of command (recursive traversal of `$HOME`
  or its ancestor); nothing is sent anywhere else.
- No credentials, no telemetry.

## Attribution

The engine, rule profiles (`engine/src`, `engine/profiles`, `engine/schema`) are
[@pathguided/pi-modulator](https://github.com/PathGuided/pi-modulator) by PathGuided,
Apache-2.0 — see `engine/LICENSE` and `engine/NOTICE`. This port keeps the upstream files
unmodified; pin updates come from the upstream repository. The bundled profile is
`deepseek-official-v2` (profile schema `pathguided-modulator-profile/v1`).
