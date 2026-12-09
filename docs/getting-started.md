# Getting started

## Requirements

- **Node 22.18+** — Assay ships TypeScript and lets Node strip the types, so
  there is no build step to run it. On Node 20–22.17 the launcher falls back to
  `dist/`, which must be built first (`npm run build`).
- A terminal with a TTY for the interactive UI. `--print` works without one.
- Git is optional; without it the environment block simply says
  `Git: not a repository`.

```bash
node -v          # v22.18.0 or newer
git clone https://github.com/Dh-atomheart/assay && cd assay
npm install      # no runtime dependencies; this only links dev types
npm run build    # optional on Node 22.18+, required on older Node
npm link         # puts `assay` on PATH
```

## First run

```bash
assay
```

The first launch has no model. Two ways to fix that:

```text
/provider          # pick a provider, a model, and paste the key
/model             # switch model later
```

Keys are stored in `~/.assay/credentials.json` with user-only permissions, not
in the settings file. Everything else lives in `~/.assay/settings.json`, and a
project can override it in `<cwd>/.assay/settings.json`.

A minimal settings file:

```json
{
  "model": "opencode-go:deepseek-v4.1-flash",
  "permissions": { "mode": "default" },
  "ui": { "theme": "auto", "showCost": true }
}
```

`assay config set <key> <value>` writes the same file (`--global` for the user
level). Settable keys: `model`, `permissions.mode`, `permissions.allow`,
`permissions.deny`, `permissions.ask`, `ui.theme`, `ui.showCost`,
`ui.showThinking`, `ui.color`, `ui.toolDisplay`, `context.compactAt`.

## Modes

Six permission modes, switchable at runtime with `/mode` or per run with
`--mode`:

| Mode | Writes | Commands | Notes |
| --- | --- | --- | --- |
| `default` | ask | ask | the cautious baseline |
| `acceptEdits` | allow | ask | file edits without prompts |
| `review` | model review | model review | per-call review; medium still asks |
| `auto` | allow | allow | trusts the agent; only high risk asks |
| `plan` | denied | read-only only | produces a plan, never a diff |
| `bypass` | allow | allow | only for throwaway containers |

`--yes` is shorthand for `bypass` in headless runs. `ASSAY_MODE` (or
`ASSAY_PERMISSION_MODE`) seeds the mode when no flag is given.

## Working in another directory

```bash
assay -C /path/to/project        # start there
assay -C ../other --continue     # resume that project's latest session
```

The directory is validated at startup; a missing path exits with code 2 before
anything is written.

## Headless use

```bash
assay -p "add a test for parseArgs"            # prints the final answer
assay -p "..." --json                          # newline-delimited events
assay -p "..." --mode bypass --max-turns 8   # default: 256
```

`--json` emits one JSON object per line: `agent_start`, `turn_start`,
`tool_start`, `tool_end`, `message_end`, `agent_end`. `agent_end` carries the
final `output` string, token usage, and cost when the model is priced.

## Slash commands

| Command | Effect |
| --- | --- |
| `/help` | commands and keys |
| `/plan` | enter read-only plan mode |
| `/mode [name]` | show or switch the permission mode |
| `/provider` | pick provider/model, store a key |
| `/model [spec]` | show or switch model |
| `/compact [note]` | fold the transcript into a summary |
| `/cost` | tokens, cache hit rate, context usage, spend |
| `/status` | session, model, mode, context |
| `/memory [text]` | show or append project memory |
| `/init` | create `.assay/ASSAY.md` |
| `/skills`, `/agents`, `/todos` | inspect the session |
| `/sessions`, `/resume` | list or replay a session |
| `/queue [drop n|clear]` | queued messages; remove one or all |
| `/goal [objective]` | persistent objective; rounds continue until complete/blocked |
| `/details [mode]` | tool verbosity: `full`, `summary`, `turn` |
| `/color` | resolved colour depth, environment, sample |
| `/new`, `/clear` | start a fresh session |
| `/exit` | leave |

Keys: `⏎` send (queues as steering while a run is active), `Esc` interrupt,
`Ctrl+C` twice to exit, `↑`/`↓` history, `Tab` completion, `Shift+Tab` mode
cycle.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `ASSAY_MODEL` | default model, e.g. `opencode-go:deepseek-v4.1-flash` |
| `ASSAY_PROVIDER` | default provider when the model omits one |
| `ASSAY_MODE` / `ASSAY_PERMISSION_MODE` | seed the permission mode |
| `ASSAY_CWD` | fallback working directory |
| `ASSAY_HOME` | config root, default `~/.assay` |
| `ASSAY_SESSION_DIR` | where session JSONL lives |
| `ASSAY_BASE_URL` | override the provider base URL (self-hosted gateways) |
| `ASSAY_SHELL` | force a shell for the Bash tool |
| `ASSAY_GIT_BASH` | point at a specific `bash.exe` |
| `ASSAY_PROXY=off` | ignore `HTTP(S)_PROXY` for `WebFetch` |
| `ASSAY_NO_SYNC=1` | disable synchronized output in terminals that flicker |
| `ASSAY_COLOR_DEPTH` | force `truecolor`, `256` or `16` colour output |
| `ASSAY_DEBUG=1` | verbose provider/transport logging |

`HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` are read from the environment;
`ASSAY_PROXY=off` ignores them for `WebFetch`.

## Typical loop

```text
▌ add a --dry-run flag to the export command
⏺ Read(src/cli/export.ts)
  ⎿ ✔ 214 lines · 6ms
⏺ Edit(src/cli/export.ts)
  ⎿ ✔ +18 −2 · 11ms
⏺ Bash(npm test -- export)
  ⎿ ✔ 42 passed · 8.2s
```

While a run is active the bottom line keeps ticking (`Thinking`, `Running
Bash`), Enter queues a steering message for the next turn, `Esc` interrupts.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Unknown file extension ".ts"` | Node older than 22.18 running `src/` | upgrade Node, or `npm run build` |
| Bash output looks like `wsl: …` garbage | WSL's bash was picked up | Assay now prefers Git Bash; set `ASSAY_GIT_BASH` if needed |
| `402 Insufficient balance` | provider wallet, not a bug | top up or switch provider |
| `cost n/a` | the model has no published price | expected; see [providers](providers.md) |
| Approvals keep appearing in `review` | reviewer judged medium risk, or the last user message was too terse | the prompt now prints the reviewer's reason |
| `fetch failed` behind a proxy | no proxy variables set | set `HTTPS_PROXY` (see the table above) |

More: [providers](providers.md). The deeper design notes are not part of the
public repository.
