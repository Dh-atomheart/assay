# assay

```
.##. .### .### .##. #..#
#..# #... #... #..# #..#
#### .##. .##. #### .##.
#..# ...# ...# #..# .#..
#..# ###. ###. #..# .#..
```

A lightweight, sharp coding agent for the terminal: Pi's small kernel, Claude Code's craft. Twelve tools, six permission modes, zero runtime dependencies, and a transcript you can open in a text editor.

[中文](README.md) · MIT · Node ≥ 20

## What it is

Assay is a coding agent you can read in an afternoon. One loop streams a response, runs its tools, repeats. A session is a resumable JSONL tree. Permissions, hooks, memory, skills and subagents live at the edges, so the kernel stays small.

```
▌ add a retry to the upload handler and run the tests
⏺ Read(src/upload.ts)    ✔ 214 lines
⏺ Edit(src/upload.ts)    ✔ +18 −3
⏺ Bash(npm test)         ✔ exit 0
```

## Features

- **One loop**: `src/core/loop.ts` knows messages, tools and events — nothing about files or terminals.
- **Sessions are trees**: JSONL entries with parent ids; resume, fork and lossless compaction share one mechanism.
- **Twelve tools**: Read, Write, Edit, Bash, Grep, Glob, LS, WebFetch, TodoWrite, Task, Skill, Goal.
- **Six permission modes**: default, acceptEdits, review, auto, plan, bypass.
- **Edge capabilities**: hooks, project memory, on-demand skills, subagents with their own context.
- **Zero runtime dependencies**: Node 22.18+ runs the TypeScript sources; older Node uses `dist/`.

## Quick start

```bash
git clone https://github.com/Dh-atomheart/assay && cd assay
npm install && npm link
export ANTHROPIC_API_KEY=...
assay "explain src/core/loop.ts"
```

No key? Start `assay` and run `/provider`; the key is stored in `~/.assay/credentials.json` (mode 0600, plain text).

Requires Node 22.18+ (Node 20–22.17 uses `dist/`); Linux, macOS or Windows (Git Bash preferred on Windows).

## Common commands

```bash
assay                          # interactive session
assay "fix the failing test"   # one-shot
assay -p "explain src/core"    # print mode
assay --json -p "list todos"   # one JSON event per line
assay run "..." --mode plan    # read-only investigation
assay sessions                 # sessions for this directory
assay --continue               # resume the latest
assay doctor                   # check node, shell, git, credentials
assay providers                # providers and key status
assay config                   # merged settings
```

Full flags: `assay --help`.

## Providers

32 providers, 4 protocol adapters, 81 models. First party: Anthropic, OpenAI, Google, xAI, Mistral, DeepSeek, Moonshot, Zhipu, MiniMax, DashScope, Ark, SiliconFlow. Gateways: OpenRouter, Vercel, Cloudflare, Together, Groq and more. Local: Ollama, LM Studio, vLLM, llama.cpp. Full list and quirks: [docs/providers.md](docs/providers.md).

```bash
export DEEPSEEK_API_KEY=...
assay --model deepseek:deepseek-chat
```

## Permissions

| Mode | Writes | Commands | Use it when |
| --- | --- | --- | --- |
| `default` | ask | ask | Everyday |
| `acceptEdits` | allow | ask | You trust edits |
| `review` | model review | model review | You want a second opinion |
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

These are guardrails, not a sandbox: `auto` and `bypass` give the model the same access your user has.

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

Docs: [English](https://dh-atomheart.github.io/assay/) · [中文](https://dh-atomheart.github.io/assay/zh/); sources in [docs/getting-started.md](docs/getting-started.md) and [docs/providers.md](docs/providers.md).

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
npm test          # 475 tests, offline
npm run build
npm run eval -- --model opencode-go:glm-5.3
```

CI covers Linux and Windows on Node 22.18 and 24, plus a Node 20 smoke test of the compiled build. There is no telemetry, analytics or phone-home call; the only network traffic is provider requests and `WebFetch`.

## Contributing and security

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. For security issues, use the private flow in [SECURITY.md](SECURITY.md), not a public issue.

## License

MIT © DorianYu. See [LICENSE](LICENSE).
