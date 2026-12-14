# assay

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="assets/logo-black.png">
  <img alt="assay" src="assets/logo-black.png" width="400">
</picture>

A coding agent for the terminal with 12 tools, 6 permission modes, and no runtime dependencies. Sessions are stored as JSONL and can be opened in a text editor.

[中文](README.md) · MIT · Node ≥ 20

## What it is

assay is built around a single loop: stream a model response, run its tool calls, repeat. Sessions are JSONL trees with parent ids, so resume, fork and compaction share one data model. Permissions, hooks, memory, skills and subagents attach at the edges; the core loop does not depend on tools or the terminal.

```
▌ add a retry to the upload handler and run the tests
⏺ Read(src/upload.ts)    ✔ 214 lines
⏺ Edit(src/upload.ts)    ✔ +18 −3
⏺ Bash(npm test)         ✔ exit 0
```

The project is 0.1.0; interfaces may still change.

## Features

- **One loop**: `src/core/loop.ts` handles messages, tool calls and events only — not files or terminals.
- **Sessions are trees**: JSONL entries with parent ids; resume, fork and lossless compaction share one mechanism.
- **Twelve tools**: Read, Write, Edit, Bash, Grep, Glob, LS, WebFetch, TodoWrite, Task, Skill, Goal.
- **Six permission modes**: default, acceptEdits, review, auto, plan, bypass.
- **Peripheral modules**: hooks, project memory, on-demand skills, and subagents with their own context.
- **No runtime dependencies**: Node 22.18+ runs the TypeScript sources; Node 20–22.17 uses the compiled `dist/`.

## Quick start

```bash
git clone https://github.com/Dh-atomheart/assay && cd assay
npm install
npm link
export ANTHROPIC_API_KEY=...
assay "explain src/core/loop.ts"
```

If no key is configured, start `assay` and run `/provider`; the key is stored in `~/.assay/credentials.json` (mode 0600, plain text).

Runtime: Node 22.18+ (Node 20–22.17 uses `dist/`); Linux, macOS or Windows. On Windows the Bash tool prefers Git Bash.

![assay terminal](assets/assay-screenshot.png)

## Common commands

```bash
assay                          # interactive session
assay "fix the failing test"   # one-shot
assay -p "explain src/core"    # print mode
assay --json -p "list todos"   # one JSON event per line
assay run "..." --mode plan    # read-only investigation
assay sessions                 # sessions for this directory
assay --continue               # resume the latest
assay doctor                   # check Node, shell, Git and credentials
assay providers                # providers and key status
assay config                   # merged settings
```

Full flags: `assay --help`.

## Providers

It ships with 32 providers and 4 protocol adapters. Providers include Anthropic, OpenAI, Google, xAI, Mistral, DeepSeek, Moonshot, Zhipu, MiniMax, DashScope, Ark and SiliconFlow; gateways include OpenRouter, Vercel, Cloudflare, Together and Groq; local providers include Ollama, LM Studio, vLLM and llama.cpp. Full list and quirks: [docs/providers.md](docs/providers.md).

```bash
export DEEPSEEK_API_KEY=...
assay --model deepseek:deepseek-chat
```

## Permissions

| Mode | Writes | Commands | Use it when |
| --- | --- | --- | --- |
| `default` | ask | ask | Everyday use |
| `acceptEdits` | allow | ask | You trust edits |
| `review` | model review | model review | You want per-call review |
| `auto` | allow | allow | You trust the agent |
| `plan` | deny | read-only | Investigation only |
| `bypass` | allow | allow | Containers and CI |

Rules live in `.assay/settings.json`, first match wins:

```json
{
  "permissions": {
    "mode": "default",
    "allow": ["Bash(git status)", "Read(./src/**)"],
    "deny": ["Bash(rm:*)", "Write(./.env)"]
  }
}
```

These are guardrails, not a sandbox: `auto` and `bypass` give the model the same access as the current user.

## Configuration and files

Precedence: `--model` → `ASSAY_MODEL` → `.assay/settings.local.json` → `.assay/settings.json` → `~/.assay/settings.json`.

| Path | Holds |
| --- | --- |
| `~/.assay/settings.json` | User settings |
| `.assay/settings.json` · `.assay/settings.local.json` | Project settings; `.local` wins |
| `~/.assay/credentials.json` | Provider keys, plain text, mode 0600 |
| `~/.assay/sessions/*.jsonl` | Session trees |
| `.assay/ASSAY.md` | Project memory |
| `.assay/tool-output/` | Bash output over the response cap |

Environment variables, slash commands and troubleshooting: [docs/getting-started.md](docs/getting-started.md).

## Docs and architecture

Docs: [中文](https://dh-atomheart.github.io/assay/zh/) · [English](https://dh-atomheart.github.io/assay/); getting-started and provider documentation: [docs/getting-started.md](docs/getting-started.md) and [docs/providers.md](docs/providers.md).

```
src/core       loop, messages, prompt, compaction
src/tools      twelve tools
src/provider   four protocol adapters
src/app        REPL, print, args
src/runtime.ts the only file that knows every layer
```

## Development and evaluation

```bash
npm run typecheck
npm test          # 475 tests, offline, no network
npm run build
npm run eval -- --model opencode-go:glm-5.3
```

CI runs on Linux and Windows with Node 22.18 and 24, plus a Node 20 smoke test of `dist/`. There is no telemetry, analytics or phone-home data; the only network requests come from providers and your `WebFetch` calls.

## Contributing and security

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. For security issues, use the private flow in [SECURITY.md](SECURITY.md), not a public issue.

## License

MIT © DorianYu. See [LICENSE](LICENSE).
