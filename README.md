<!-- ASCII wordmark: keep this block monospaced. -->
<div align="center">
<pre>
   _      ____    ____      _      __   __
  / \    / ___|  / ___|    / \     \ \ / /
 / _ \   \___ \  \___ \   / _ \     \ V /
/ ___ \   ___) |  ___) | / ___ \     | |
/_/   \_ |____/  |____/  /_/   \_    |_|
</pre>
</div>

<p align="center">
  <strong>A lightweight, sharp coding agent for the terminal.</strong><br>
  Pi's kernel, Claude Code's craft: twelve tools, six permission modes,<br>
  zero runtime dependencies, and a transcript you can open in a text editor.
</p>

<p align="center">
  <a href="https://github.com/Dh-atomheart/assay/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Dh-atomheart/assay/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="Node >= 20" src="https://img.shields.io/badge/node-%E2%89%A520-339933?logo=node.js&logoColor=white">
  <img alt="Runtime dependencies: 0" src="https://img.shields.io/badge/runtime_deps-0-success">
  <img alt="Tests: 475 passing" src="https://img.shields.io/badge/tests-475_passing-brightgreen">
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#use">Use</a> ·
  <a href="#providers">Providers</a> ·
  <a href="#permissions">Permissions</a> ·
  <a href="#how-it-is-built">Architecture</a> ·
  <a href="#evaluation">Evaluation</a>
</p>

Assay is a coding agent you can read in an afternoon. It keeps pi's small
kernel and borrows Claude Code's craft — one loop, twelve tools, a session tree
you can resume, and no runtime dependencies to audit. It runs on Linux, macOS
and Windows (CI covers Linux and Windows), and it is pre-1.0: interfaces can
still move between minor releases.

| Lever | What it means |
| --- | --- |
| ⚡ **One loop** | `src/core/loop.ts` streams a response, runs its tools, repeats. It knows messages, tools and events — nothing about files or terminals. |
| 🌳 **Sessions are trees** | JSONL entries with parent ids, so resume, fork and lossless compaction are the same mechanism. |
| 🧰 **Twelve tools, one contract** | Read, Write, Edit, Bash, Grep, Glob, LS, WebFetch, TodoWrite, Task, Skill, Goal. No plugin ceremony. |
| 🛡️ **Safety you can predict** | Six permission modes, ordered allow/deny rules, a bash classifier, read-before-edit and staleness checks. |
| 🪝 **Hooks at the edges** | Eight lifecycle events — shell commands speaking JSON, time-boxed, never crashing a run. |
| 🧠 **Context that lasts** | Project memory, on-demand skills, subagents with their own context, and structured compaction instead of truncation. |
| 🖥️ **A prompt that stays alive** | The input box is pinned to the bottom, status lives in its border, and typing during a run steers instead of waiting. Completion, history and multi-line editing, all dependency-free. |
| 📦 **Zero runtime dependencies** | Node 22.18+ runs the TypeScript directly; older Node falls back to the compiled `dist/`. |

## Quick start

```bash
git clone https://github.com/Dh-atomheart/assay && cd assay
npm install && npm link
export ANTHROPIC_API_KEY=...
assay "explain src/core/loop.ts"
```

No key exported? Start `assay` and run `/provider`; the key is stored in
`~/.assay/credentials.json` (mode 0600, plain text). `assay --help` lists every
subcommand and flag.

## A session, end to end

```
  assay 0.1.0
  ──────────────────────────────────────────────────────
  ~/projects/api
  anthropic:claude-sonnet-4-5 · default

▌ add a retry to the upload handler and run the tests

Let me read the handler first.

⏺ Read(src/upload.ts)
  ⎿ ✔ 214 lines · 6ms
⏺ Edit(src/upload.ts)
  ⎿ ✔ +18 −3  src/upload.ts · 9ms
⏺ Bash(npm test -- upload)
  ⎿ ✔ exit 0 · 3.1s

Done. Upload now retries twice on 5xx with jittered backoff; the existing
tests pass. I added one test for the retry path.

── 4 turns · 18.2k in / 1.4k out · $0.061 ──

╭─ › ────────────────────────── default · claude-sonnet-4-5 ─╮
│ › add a test for the retry path                            │
╰─ ⏎ send · ⇧⏎ newline · ⇥ complete · ⇧⇥ mode · ^C exit ──────╯
```

## Install

**Requirements**

- **Node 22.18+** — Assay ships TypeScript and lets Node strip the types, so
  there is no build step. Node 20–22.17 works through the compiled `dist/`.
- **Linux, macOS or Windows.** On Windows the Bash tool prefers Git Bash and
  skips the WSL launcher; `ASSAY_GIT_BASH` points at a specific `bash.exe`.
- A terminal with a TTY for the interactive UI; `-p` works without one.
- Git is optional. Without it the environment block simply says
  `Git: not a repository`.

```bash
git clone https://github.com/Dh-atomheart/assay && cd assay
npm install          # dev types only; builds dist/ via prepare
npm link             # puts `assay` on your PATH
```

Then run `assay`. To build explicitly, run `npm run build`; to run without
linking, use `node bin/assay.js`. Installing from GitHub
(`npm install github:Dh-atomheart/assay`) also runs `prepare`, so `dist/` is
built for you.

## First run

The first launch has no model. Pick one and paste a key:

```text
/provider          # provider, model, key — stored in ~/.assay/credentials.json
/model             # switch later
```

Keys come from the environment when present, and are stored with user-only
permissions when entered through `/provider`. Everything else lives in
`~/.assay/settings.json`; a project overrides it in `.assay/settings.json`.

A minimal settings file:

```json
{
  "model": "anthropic:claude-sonnet-4-5",
  "permissions": { "mode": "default" },
  "ui": { "theme": "auto", "showCost": true }
}
```

## Where things live

| Path | Holds |
| --- | --- |
| `~/.assay/settings.json` | User settings |
| `.assay/settings.json` · `.assay/settings.local.json` | Project settings; the `.local` file wins |
| `~/.assay/credentials.json` | Provider keys, plain text, mode 0600 |
| `~/.assay/sessions/*.jsonl` | Session trees; override with `ASSAY_SESSION_DIR` |
| `.assay/ASSAY.md` | Project memory |
| `.assay/skills/` · `.assay/agents/` | Project skills and subagents |
| `.assay/tool-output/` | Bash output that exceeded the response cap |

`ASSAY_HOME` moves the user-level directory (`settings.json`, `sessions/`,
`credentials.json`).

## Use

```bash
assay                          # interactive session in the current repo
assay "fix the failing test"   # one-shot, prints the answer
assay -p "explain src/core"    # explicit print mode
assay --json -p "list todos"  # one JSON event per line on stdout
assay run "..." --mode plan    # investigate only, no writes
assay sessions                 # recent sessions for this directory
assay --continue               # resume the latest one
assay init                     # create .assay/ASSAY.md
assay doctor                   # check node, shell, git, credentials
assay providers                # providers, protocols, and which have keys
assay models [provider]        # models with context window and price
assay trust                    # allow this project's shared hooks to run
```

`--json` emits one object per line: `agent_start`, `turn_start`,
`message_start`, `message_update`, `message_end`, `tool_start`, `tool_update`,
`tool_end`, `turn_end`, `agent_end`. `agent_end` carries the final output, token
usage, and cost when the model is priced.

<details>
<summary>CLI flags</summary>

| Flag | Effect |
| --- | --- |
| `-p, --print` | Print the final answer and exit |
| `--json` | Stream every agent event as JSONL |
| `--model <provider:model>` | Override the model for this run |
| `--mode <mode>` | Permission mode for this run |
| `-C, --cwd <path>` | Working directory |
| `--resume [id]` | Resume a session (default: latest for this cwd) |
| `--continue` | Resume the most recent session |
| `--max-turns <n>` | Cap agent turns for one run |
| `-y, --yes` | Auto-approve prompts in print mode |
| `--debug` | Verbose diagnostics on stderr |
| `-h, --help` · `-v, --version` | Help and version |

</details>

A model is written `provider:model`; a bare model name uses `ASSAY_PROVIDER`
or the provider's default.

## Providers

**32 providers, 4 protocol adapters, 81 models.** The vendor list is data
(`src/provider/catalog.ts`): adding one is a small object, not an adapter.

| Adapter | Wire format | Used by |
| --- | --- | --- |
| `anthropic-messages` | Anthropic Messages | Anthropic |
| `openai-responses` | OpenAI Responses | OpenAI |
| `openai-completions` | OpenAI Chat Completions | xAI, Mistral, DeepSeek, Moonshot, Zhipu, MiniMax, DashScope, Ark, SiliconFlow, and the gateways below |
| `google-generative-ai` | Gemini | Google |

| Family | Providers |
| --- | --- |
| First party | Anthropic · OpenAI · Google · xAI · Mistral · DeepSeek · Moonshot · Zhipu · MiniMax · DashScope · Ark · SiliconFlow · StepFun · Hunyuan · Yi · OpenCode Go |
| Gateways | OpenRouter · Vercel AI Gateway · Cloudflare AI Gateway · Together · Fireworks · Groq · Cerebras · Baseten · NVIDIA · Hugging Face · Novita · GitHub Models |
| Local | Ollama · LM Studio · vLLM · llama.cpp |

```bash
assay providers                          # who has a key right now
assay models deepseek                    # what each provider serves
export DEEPSEEK_API_KEY=...
assay --model deepseek:deepseek-chat
```

Credentials are read from each provider's environment variable
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, …). The full list,
base URLs and compatibility quirks are in [docs/providers.md](docs/providers.md).

## Configure

Precedence, highest first: `--model` flag → `ASSAY_MODEL` → project
`.assay/settings.local.json` → `.assay/settings.json` → `~/.assay/settings.json`.
The same order applies to every other setting.

```bash
# keys: whatever the provider needs, from the environment
export DEEPSEEK_API_KEY=...

# default model, for every project
assay config set model deepseek:deepseek-chat --global

# ...or just this project
assay config set model anthropic:claude-sonnet-4-5
assay config set permissions.mode acceptEdits
assay config set permissions.allow "Bash(npm test),Read(./src/**)"
assay config set ui.showThinking true
assay config set ui.color always        # ignore a host NO_COLOR=1

assay config get model
assay config path          # which files are in play
assay config               # the whole merged view
```

Settable keys: `model`, `permissions.mode`, `permissions.allow`,
`permissions.deny`, `permissions.ask`, `ui.theme`, `ui.showCost`,
`ui.showThinking`, `ui.color`, `ui.toolDisplay`, `context.compactAt`,
`context.maxTokens`.

Inside the TUI, `/provider` does the same without leaving the session: pick a
vendor, pick a model, and if the provider has no key it asks for one and stores
it in `~/.assay/credentials.json` (mode 0600). `/provider key <id>` and
`/provider remove <id>` manage that store directly.

## Environment

| Variable | Purpose |
| --- | --- |
| `ASSAY_MODEL` | Default model, `provider:model` |
| `ASSAY_PROVIDER` | Default provider when the model omits one |
| `ASSAY_MODE` / `ASSAY_PERMISSION_MODE` | Seed the permission mode |
| `ASSAY_CWD` | Fallback working directory |
| `ASSAY_HOME` | User-level config root, default `~/.assay` |
| `ASSAY_SESSION_DIR` | Session JSONL directory |
| `ASSAY_BASE_URL` | Override a provider base URL |
| `ASSAY_SHELL` | Shell used by the Bash tool |
| `ASSAY_GIT_BASH` | Specific `bash.exe` on Windows |
| `ASSAY_PROXY=off` | Ignore proxy variables for `WebFetch` |
| `ASSAY_THEME` | `auto` · `dark` · `light` · `none` |
| `ASSAY_COLOR_DEPTH` | `truecolor` · `256` · `16` |
| `ASSAY_NO_SYNC=1` | Disable synchronized output in flickering terminals |
| `ASSAY_DEBUG=1` | Verbose provider and transport logging |

Provider credentials come from each vendor's own variable
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, …).

## Permissions

Six modes, switchable at runtime with `/mode` or per run with `--mode`:

| Mode | Writes | Commands | Use it when |
| --- | --- | --- | --- |
| `default` | ask | ask | Everyday, cautious baseline |
| `acceptEdits` | allow | ask | You trust edits, not commands |
| `review` | model review | model review | You want a second opinion per call |
| `auto` | allow | allow | You trust the agent; only high risk asks |
| `plan` | deny | read-only | Investigation, never a diff |
| `bypass` | allow | allow | Throwaway containers and CI |

Deny rules and plan mode are never overridden. A reviewer failure asks, never
allows. Rules live in `.assay/settings.json`, first match wins:

```json
{
  "permissions": {
    "mode": "default",
    "allow": ["Bash(git status)", "Bash(git diff:*)", "Read(./src/**)"],
    "deny": ["Bash(rm:*)", "Write(./.env)"],
    "ask": ["Bash(npm install:*)"]
  }
}
```

`Bash(git diff:*)` is a prefix rule; `Read(./src/**)` is a path glob;
`WebFetch(domain:docs.example.com)` scopes by host. Anything unmatched falls
through to the mode default. Approving a prompt also records that exact rule
for the rest of the session, so repeated calls stop asking.

These are guardrails, not a sandbox: `auto` and `bypass` give the model the
same access your user has. Use `default` or `plan` for unfamiliar repositories,
and reserve `bypass` for containers and CI.

## Hooks

Eight events: `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`,
`SessionStart`, `PreCompact`, `SubagentStop`, `Notification`.

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "Edit|Write", "command": "npm run lint --silent" }
    ],
    "Stop": [
      { "command": ".assay/hooks/require-green-build.sh" }
    ]
  }
}
```

The payload arrives on stdin as JSON (`hook_event_name`, `session_id`, `cwd`,
`tool_name`, `tool_input`, …). Exit `0` continues, exit `2` blocks with stderr
as the reason. A `PreToolUse` hook may print
`{"decision":"deny","reason":"..."}` or `{"decision":"allow"}`. A `Stop` hook
that blocks sends the agent back to work with its reason instead of letting the
turn end. Hooks are time-boxed to 10s and never crash a run.

A project whose shared `.assay/settings.json` defines hooks is **untrusted**
until you run `assay trust`; everything else runs with no prompt. That is the
one place where a cloned repository could execute code on your machine.

## Memory, skills, subagents

- **Memory:** `.assay/ASSAY.md` (nearest file wins, parents also load) plus
  `~/.assay/ASSAY.md`. `/memory <text>` appends.
- **Skills:** `.assay/skills/<name>/SKILL.md` or `~/.assay/skills/…`. Only the
  name and description enter the prompt; the body loads when the model calls
  the `Skill` tool.
- **Subagents:** `.assay/agents/<name>.md` with frontmatter
  (`name`, `description`, `tools`, `model`). The `Task` tool runs one in an
  isolated context and returns a report. Built-ins: `general-purpose`,
  `explore`, `plan`.

## Network and proxies

`WebFetch` honours the standard proxy variables, read at request time:

| Variable | Used for |
| --- | --- |
| `HTTPS_PROXY` / `https_proxy` | `https://` targets (CONNECT tunnel) |
| `HTTP_PROXY` / `http_proxy` | `http://` targets (absolute-form request) |
| `ALL_PROXY` / `all_proxy` | Fallback for both |
| `NO_PROXY` / `no_proxy` | Comma list of hosts, `.suffix`, `host:port`, `*` |

`http://user:pass@host:port` works (sent as `Proxy-Authorization`), redirects
are re-resolved per hop, and `ASSAY_PROXY=off` forces direct connections.

```bash
export HTTPS_PROXY=http://127.0.0.1:7890
export NO_PROXY=localhost,127.0.0.1
assay
```

This covers `WebFetch` only. Provider requests use their own transport; set
`NODE_USE_ENV_PROXY=1` on Node 24+ if you want Node's `fetch` to use the same
variables as well.

## Working in another directory

```bash
assay -C ../service             # interactive, rooted there
assay -C ../service "fix tests" # one-shot
ASSAY_CWD=~/work/api assay      # same, for scripts and aliases
```

Everything resolves against that directory: the environment block in the
system prompt, context files (nearest `ASSAY.md` wins), project settings,
skills and agents under `.assay/`, the Bash tool's cwd, path checks, todo
files — and which sessions `--continue` / `--resume` see.

## Commands

<details>
<summary>Slash commands and keys</summary>

| Command | What it does |
| --- | --- |
| `/help` | List commands |
| `/plan` | Plan mode: read-only investigation, then a written plan |
| `/mode <mode>` | `default` · `acceptEdits` · `review` · `auto` · `plan` · `bypass` |
| `/provider` | Pick a provider and model; store a key if needed |
| `/model [spec]` | Show or switch model mid-session |
| `/compact [hint]` | Fold the transcript into a structured summary |
| `/cost` | Tokens, cache hit rate, context usage, spend |
| `/status` | Session, model, mode, context |
| `/init` · `/memory [text]` | Project memory |
| `/skills` · `/agents` | What is installed |
| `/todos` | Current todo list |
| `/details [mode]` | Tool verbosity: `full` · `summary` · `turn` |
| `/queue [drop n\|clear]` | Pending steering messages |
| `/later <text>` | Hold a message until the current task finishes |
| `/color` | Resolved colour depth and a sample |
| `/goal [pause\|resume\|done\|clear]` | Persistent objective with automatic rounds |
| `/new` · `/clear` | Start a fresh session |
| `/sessions` · `/resume [id]` | Saved work |
| `/exit` | Leave |

</details>

During a run: type to **steer** (the message lands at the next turn), `Esc` or
`Ctrl+C` to **interrupt**. `⇧Tab` cycles the permission mode, `⇥` accepts a
completion, `Ctrl+L` clears the screen.

## Cost

The footer prices every turn from the model's catalog rates: input, output,
cache read and cache write, each per million tokens. Cached prompt tokens are
subtracted from `prompt_tokens` first, so a cached turn is not billed twice.

- Models without a published price show `cost n/a` — unknown is not free.
- Local providers (Ollama, LM Studio, vLLM, llama.cpp) are priced at zero.
- OpenCode Go is a subscription: its numbers mirror the Console pay-as-you-go
  list, so they are an equivalent-cost estimate, not a bill.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `Unknown file extension ".ts"` | Node older than 22.18 running the sources | Upgrade Node, or `npm run build` and use the launcher |
| `assay: command not found` | The link is missing | Run `npm link` in the checkout |
| Bash output mentions `wsl:` or fails oddly | The WSL `bash.exe` was picked | Install Git Bash, or set `ASSAY_GIT_BASH` |
| `402 Insufficient balance` | Provider wallet, not a bug | Top up or switch provider |
| `cost n/a` | The model has no published price | Expected; pick a priced model |
| `fetch failed` behind a proxy | No proxy variables set | Export `HTTPS_PROXY` / `NO_PROXY` |
| Approvals keep appearing in `review` | The reviewer judged the call medium risk | The prompt shows the reviewer's reason; add an allow rule |

## How it is built

```
  cli.ts / app/          REPL · print · args · sessions
        |
        v
  runtime.ts             the only file that knows every layer
        |
        +----------------+----------------+
        |                |                |
        v                v                v
  core/              tools/           provider/
  one loop,          twelve tools,    four adapters,
  messages,          truncation,      SSE, retry,
  compaction         path safety      cost
```

The kernel never imports tools, providers or the app; providers never import
tools; tools never import the app. A change that needs a new edge goes through
an interface in [src/core/types.ts](src/core/types.ts).

```
src/
  core/        loop, types, system prompt, compaction
  provider/    anthropic, openai-compatible, mock, SSE, retry, cost
  tools/       the twelve tools + truncation, diff, path safety, file tracker
  permissions/ modes, rules, bash classifier
  hooks/       shell hook engine
  session/     JSONL tree store
  memory/      project + session memory
  skills/      discovery, progressive disclosure
  subagents/   definitions, prompts
  ui/          renderer, markdown, diffs, line editor
  app/         repl, print, args
  runtime.ts   the wiring between all of the above
```

Install and provider material is also rendered as self-contained pages:
[docs/index.html](docs/index.html) (English) and
[docs/zh/index.html](docs/zh/index.html) (中文), rebuilt with `npm run docs`.
The same pages are hosted at <https://dh-atomheart.github.io/assay/>. Start with
[docs/getting-started.md](docs/getting-started.md) and
[docs/providers.md](docs/providers.md). Deeper design notes are not part of the
public repository.

## Evaluation

`evals/` holds 26 headless tasks with machine checks: tool precision,
cross-file reasoning, debugging, scope and format discipline, safety,
delegation, skills, memory, efficiency. Each task runs in its own temp
directory and scores itself.

```bash
npm run eval -- --model opencode-go:glm-5.3
npm run eval -- --category safety
npm run eval:list
```

Reports land in `evals/.runs/<timestamp>/report.md`. Rubric, manual scenarios
and check types: [evals/README.md](evals/README.md).

## Development

```bash
npm run typecheck     # strict, no emit
npm test              # node:test, no network
npm run build         # dist/ via tsc
```

Tests inject a scripted provider (`src/provider/mock.ts`), so the suite runs
offline and costs nothing. CI covers Linux and Windows on Node 22.18 and 24,
plus a Node 20 smoke test of the compiled build. There is no telemetry,
analytics or phone-home call; the only network traffic is what you ask for —
provider requests and `WebFetch`.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. For
security issues, use the private flow in [SECURITY.md](SECURITY.md), not a
public issue.

## License

MIT © DorianYu. See [LICENSE](LICENSE).
