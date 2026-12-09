<!-- ASCII 字标：保持等宽字体。 -->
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
  <strong>一个轻量、锋利的终端编码 agent。</strong><br>
  Pi 的小内核，Claude Code 的手艺：十二个工具、六种权限模式，<br>
  零运行时依赖，以及一份能用文本编辑器打开的 transcript。
</p>

<p align="center">
  <a href="https://github.com/Dh-atomheart/assay/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Dh-atomheart/assay/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="Node >= 20" src="https://img.shields.io/badge/node-%E2%89%A520-339933?logo=node.js&logoColor=white">
  <img alt="Runtime dependencies: 0" src="https://img.shields.io/badge/runtime_deps-0-success">
  <img alt="Tests: 475 passing" src="https://img.shields.io/badge/tests-475_passing-brightgreen">
</p>

<p align="center">
  <a href="#安装">安装</a> ·
  <a href="#使用">使用</a> ·
  <a href="#提供商">提供商</a> ·
  <a href="#权限">权限</a> ·
  <a href="#结构">架构</a> ·
  <a href="#评测">评测</a>
</p>

Assay 是一个一下午能读完的编码 agent。它保留 pi 的小内核，借鉴 Claude Code
的手艺：一个循环、十二个工具、一棵可恢复的会话树，而且没有需要审计的运行时依赖。
它跑在 Linux、macOS 和 Windows 上（CI 覆盖 Linux 与 Windows）；目前是 pre-1.0，
minor 版本之间接口仍可能变化。

| 设计 | 意味着什么 |
| --- | --- |
| ⚡ **一个循环** | `src/core/loop.ts` 流式读取回复、执行工具、重复。它只知道消息、工具和事件，不知道文件和终端。 |
| 🌳 **会话是树** | JSONL 条目带 parent id，恢复、分叉和无损压缩是同一套机制。 |
| 🧰 **十二个工具，一份契约** | Read、Write、Edit、Bash、Grep、Glob、LS、WebFetch、TodoWrite、Task、Skill、Goal，没有插件仪式。 |
| 🛡️ **可预测的安全** | 六种权限模式、有序 allow/deny 规则、bash 分类器、读后写与过期检测。 |
| 🪝 **边缘上的钩子** | 八个生命周期事件，shell 命令说 JSON，有超时，永不把一次运行弄崩。 |
| 🧠 **能延续的上下文** | 项目记忆、按需技能、拥有独立上下文的子 agent，用结构化压缩代替截断。 |
| 🖥️ **活着的输入框** | 输入框固定在底部，状态写在边框里，运行中打字是插话而不是排队。补全、历史、多行编辑全部零依赖。 |
| 📦 **零运行时依赖** | Node 22.18+ 直接运行 TypeScript；更老的 Node 回落到编译好的 `dist/`。 |

## 快速开始

```bash
git clone https://github.com/Dh-atomheart/assay && cd assay
npm install && npm link
export ANTHROPIC_API_KEY=...
assay "explain src/core/loop.ts"
```

没有导出 key？启动 `assay` 后运行 `/provider`；key 存在
`~/.assay/credentials.json`（权限 0600，明文）。`assay --help` 列出所有子命令
和参数。

## 一次会话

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

## 安装

**环境要求**

- **Node 22.18+**：Assay 直接发布 TypeScript，交给 Node 去类型，无需构建步骤。
  Node 20–22.17 走编译好的 `dist/`。
- **Linux、macOS 或 Windows。** Windows 上 Bash 工具优先用 Git Bash，并跳过
  WSL 的启动器；`ASSAY_GIT_BASH` 可指定具体的 `bash.exe`。
- 交互界面需要 TTY；`-p` 无 TTY 也能用。
- Git 可选。没有 Git 时，环境块只显示 `Git: not a repository`。

```bash
git clone https://github.com/Dh-atomheart/assay && cd assay
npm install          # 只装开发类型；prepare 会构建 dist/
npm link             # 把 `assay` 放进 PATH
```

然后直接运行 `assay`。需要显式构建时用 `npm run build`；不想 link 就用
`node bin/assay.js`。从 GitHub 安装（`npm install github:Dh-atomheart/assay`）
同样会触发 `prepare`，自动构建 `dist/`。

## 首次运行

第一次启动还没有模型。选一个并粘贴 key：

```text
/provider          # 选 provider、模型、key，存进 ~/.assay/credentials.json
/model             # 之后再切换
```

环境变量里有 key 时会优先使用；通过 `/provider` 输入的 key 以仅当前用户可读的
权限保存。其余配置在 `~/.assay/settings.json`，项目可在
`.assay/settings.json` 覆盖。

一份最小配置：

```json
{
  "model": "anthropic:claude-sonnet-4-5",
  "permissions": { "mode": "default" },
  "ui": { "theme": "auto", "showCost": true }
}
```

## 文件与数据位置

| 路径 | 内容 |
| --- | --- |
| `~/.assay/settings.json` | 用户设置 |
| `.assay/settings.json` · `.assay/settings.local.json` | 项目设置；`.local` 优先 |
| `~/.assay/credentials.json` | 提供商 key，明文，权限 0600 |
| `~/.assay/sessions/*.jsonl` | 会话树；可用 `ASSAY_SESSION_DIR` 覆盖 |
| `.assay/ASSAY.md` | 项目记忆 |
| `.assay/skills/` · `.assay/agents/` | 项目技能与子 agent |
| `.assay/tool-output/` | 超出响应上限的 Bash 输出 |

`ASSAY_HOME` 可以整体移动用户级目录（`settings.json`、`sessions/`、
`credentials.json`）。

## 使用

```bash
assay                          # 在当前仓库开交互会话
assay "fix the failing test"   # 一次性执行并打印答案
assay -p "explain src/core"    # 显式 print 模式
assay --json -p "list todos"   # 每行一个 JSON 事件
assay run "..." --mode plan    # 只调查，不写文件
assay sessions                 # 当前目录最近的会话
assay --continue               # 恢复最近一次
assay init                     # 创建 .assay/ASSAY.md
assay doctor                   # 检查 node、shell、git、凭据
assay providers                # 提供商、协议、哪些已有 key
assay models [provider]        # 模型、上下文窗口与价格
assay trust                    # 允许本项目共享的钩子运行
```

`--json` 每行输出一个对象：`agent_start`、`turn_start`、`message_start`、
`message_update`、`message_end`、`tool_start`、`tool_update`、`tool_end`、
`turn_end`、`agent_end`。`agent_end` 携带最终输出、token 用量，以及模型有定价
时的花费。

<details>
<summary>CLI 参数</summary>

| 参数 | 作用 |
| --- | --- |
| `-p, --print` | 打印最终答案后退出 |
| `--json` | 把每个 agent 事件写成一行 JSON |
| `--model <provider:model>` | 本次运行覆盖模型 |
| `--mode <mode>` | 本次运行的权限模式 |
| `-C, --cwd <path>` | 工作目录 |
| `--resume [id]` | 恢复会话（默认当前目录最近一次） |
| `--continue` | 恢复最近一次会话 |
| `--max-turns <n>` | 限制本次运行的 agent 轮数 |
| `-y, --yes` | print 模式下自动批准权限询问 |
| `--debug` | 在 stderr 输出详细诊断 |
| `-h, --help` · `-v, --version` | 帮助与版本 |

</details>

模型写作 `provider:model`；只写模型名时使用 `ASSAY_PROVIDER` 或该提供商的
默认值。

## 提供商

**32 家提供商、4 种协议适配器、81 个模型。** 厂商列表是数据
（`src/provider/catalog.ts`）：新增一家只是一个小对象，不是新适配器。

| 适配器 | 线格式 | 使用者 |
| --- | --- | --- |
| `anthropic-messages` | Anthropic Messages | Anthropic |
| `openai-responses` | OpenAI Responses | OpenAI |
| `openai-completions` | OpenAI Chat Completions | xAI、Mistral、DeepSeek、Moonshot、智谱、MiniMax、DashScope、Ark、SiliconFlow，以及下面的网关 |
| `google-generative-ai` | Gemini | Google |

| 类别 | 提供商 |
| --- | --- |
| 第一方 | Anthropic · OpenAI · Google · xAI · Mistral · DeepSeek · Moonshot · 智谱 · MiniMax · DashScope · Ark · SiliconFlow · StepFun · 混元 · 零一 · OpenCode Go |
| 网关 | OpenRouter · Vercel AI Gateway · Cloudflare AI Gateway · Together · Fireworks · Groq · Cerebras · Baseten · NVIDIA · Hugging Face · Novita · GitHub Models |
| 本地 | Ollama · LM Studio · vLLM · llama.cpp |

```bash
assay providers                          # 谁现在有 key
assay models deepseek                    # 每家提供哪些模型
export DEEPSEEK_API_KEY=...
assay --model deepseek:deepseek-chat
```

凭据从各家的环境变量读取（`ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、
`DEEPSEEK_API_KEY` 等）。完整清单、base URL 与兼容性怪癖见
[docs/providers.md](docs/providers.md)。

## 配置

优先级从高到低：`--model` 参数 → `ASSAY_MODEL` → 项目
`.assay/settings.local.json` → `.assay/settings.json` → `~/.assay/settings.json`。
其他所有设置遵循同一顺序。

```bash
# key 走环境变量，用哪家设哪家
export DEEPSEEK_API_KEY=...

# 默认模型：全局
assay config set model deepseek:deepseek-chat --global

# 或者只对这个项目生效
assay config set model anthropic:claude-sonnet-4-5
assay config set permissions.mode acceptEdits
assay config set permissions.allow "Bash(npm test),Read(./src/**)"
assay config set ui.showThinking true
assay config set ui.color always        # 忽略宿主机的 NO_COLOR=1

assay config get model
assay config path          # 哪些文件在生效
assay config               # 合并后的完整视图
```

可设置项：`model`、`permissions.mode`、`permissions.allow`、
`permissions.deny`、`permissions.ask`、`ui.theme`、`ui.showCost`、
`ui.showThinking`、`ui.color`、`ui.toolDisplay`、`context.compactAt`、
`context.maxTokens`。

在 TUI 里，`/provider` 不离开会话就能做同样的事：选厂商、选模型；没有 key 时
询问并存入 `~/.assay/credentials.json`（权限 0600）。`/provider key <id>` 与
`/provider remove <id>` 直接管理这个存储。

## 环境变量

| 变量 | 用途 |
| --- | --- |
| `ASSAY_MODEL` | 默认模型，`provider:model` |
| `ASSAY_PROVIDER` | 模型未写提供商时的默认值 |
| `ASSAY_MODE` / `ASSAY_PERMISSION_MODE` | 初始化权限模式 |
| `ASSAY_CWD` | 兜底工作目录 |
| `ASSAY_HOME` | 用户级配置根，默认 `~/.assay` |
| `ASSAY_SESSION_DIR` | 会话 JSONL 目录 |
| `ASSAY_BASE_URL` | 覆盖提供商的 base URL |
| `ASSAY_SHELL` | Bash 工具使用的 shell |
| `ASSAY_GIT_BASH` | Windows 上指定 `bash.exe` |
| `ASSAY_PROXY=off` | 让 `WebFetch` 忽略代理变量 |
| `ASSAY_THEME` | `auto` · `dark` · `light` · `none` |
| `ASSAY_COLOR_DEPTH` | `truecolor` · `256` · `16` |
| `ASSAY_NO_SYNC=1` | 在闪烁的终端里关闭同步输出 |
| `ASSAY_DEBUG=1` | 提供商与传输层的详细日志 |

提供商的凭据来自各家自己的环境变量（`ANTHROPIC_API_KEY`、
`OPENAI_API_KEY`、`DEEPSEEK_API_KEY` 等）。

## 权限

六种模式，运行中可用 `/mode` 切换，也可用 `--mode` 单次指定：

| 模式 | 写文件 | 执行命令 | 适用场景 |
| --- | --- | --- | --- |
| `default` | 询问 | 询问 | 日常，谨慎基线 |
| `acceptEdits` | 允许 | 询问 | 信任编辑，不信任命令 |
| `review` | 模型审查 | 模型审查 | 每次都想听第二意见 |
| `auto` | 允许 | 允许 | 信任 agent，只有高风险才问 |
| `plan` | 拒绝 | 只读 | 调查，绝不产生 diff |
| `bypass` | 允许 | 允许 | 一次性容器与 CI |

deny 规则和 plan 模式永远不会被覆盖；审查器失败时只会询问，不会放行。规则写在
`.assay/settings.json`，先匹配者生效：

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

`Bash(git diff:*)` 是前缀规则；`Read(./src/**)` 是路径 glob；
`WebFetch(domain:docs.example.com)` 按域名。都不命中就回落到模式默认值。会话里
批准一次，也会把这条精确规则记到本次会话结束，重复调用不再询问。

这些是护栏，不是沙箱：`auto` 和 `bypass` 给模型的是当前用户自己的权限。不熟悉的
仓库用 `default` 或 `plan`，`bypass` 只留给容器和 CI。

## 钩子

八个事件：`PreToolUse`、`PostToolUse`、`UserPromptSubmit`、`Stop`、
`SessionStart`、`PreCompact`、`SubagentStop`、`Notification`。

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

payload 以 JSON 从 stdin 传入（`hook_event_name`、`session_id`、`cwd`、
`tool_name`、`tool_input` 等）。退出 `0` 继续，退出 `2` 阻止并把 stderr 作为
理由。`PreToolUse` 钩子可以输出 `{"decision":"deny","reason":"..."}` 或
`{"decision":"allow"}`。会阻止的 `Stop` 钩子把理由交回 agent，让它继续干活而
不是结束回合。钩子超时 10 秒，永不把一次运行弄崩。

项目的共享 `.assay/settings.json` 一旦定义钩子，在你运行 `assay trust` 之前都算
**不受信任**；其余情况无提示直接运行。这是克隆来的仓库唯一能在你机器上执行代码
的地方。

## 记忆、技能、子 agent

- **记忆：** `.assay/ASSAY.md`（最近的优先，父目录也会加载）加上
  `~/.assay/ASSAY.md`。`/memory <text>` 追加。
- **技能：** `.assay/skills/<name>/SKILL.md` 或 `~/.assay/skills/…`。只有名字和
  描述进入提示词；正文在模型调用 `Skill` 工具时才加载。
- **子 agent：** `.assay/agents/<name>.md`，frontmatter 包含 `name`、
  `description`、`tools`、`model`。`Task` 工具在隔离上下文里运行一个子 agent
  并返回报告。内置：`general-purpose`、`explore`、`plan`。

## 网络与代理

`WebFetch` 在请求时读取标准代理变量：

| 变量 | 用途 |
| --- | --- |
| `HTTPS_PROXY` / `https_proxy` | `https://` 目标（CONNECT 隧道） |
| `HTTP_PROXY` / `http_proxy` | `http://` 目标（absolute-form 请求） |
| `ALL_PROXY` / `all_proxy` | 两者都适用的兜底 |
| `NO_PROXY` / `no_proxy` | 逗号分隔的 host、`.suffix`、`host:port`、`*` |

`http://user:pass@host:port` 可用（以 `Proxy-Authorization` 发送），重定向会
逐跳重新解析，`ASSAY_PROXY=off` 强制直连。

```bash
export HTTPS_PROXY=http://127.0.0.1:7890
export NO_PROXY=localhost,127.0.0.1
assay
```

这只覆盖 `WebFetch`。provider 请求走自己的传输；想让 Node 的 `fetch` 也用同一组
变量，在 Node 24+ 设置 `NODE_USE_ENV_PROXY=1`。

## 在指定目录工作

```bash
assay -C ../service             # 交互式，根目录在那里
assay -C ../service "fix tests" # 一次性
ASSAY_CWD=~/work/api assay      # 脚本和别名里的等价写法
```

一切都以那个目录为基准：系统提示里的环境块、上下文文件（最近的 `ASSAY.md`
优先）、项目设置、`.assay/` 下的技能与 agent、Bash 工具的 cwd、路径检查、todo
文件，以及 `--continue` / `--resume` 能看到哪些会话。

## 命令

<details>
<summary>斜杠命令与按键</summary>

| 命令 | 作用 |
| --- | --- |
| `/help` | 列出命令 |
| `/plan` | plan 模式：只读调查，然后给出书面计划 |
| `/mode <mode>` | `default` · `acceptEdits` · `review` · `auto` · `plan` · `bypass` |
| `/provider` | 选提供商和模型；需要时存 key |
| `/model [spec]` | 查看或中途切换模型 |
| `/compact [hint]` | 把 transcript 折叠成结构化摘要 |
| `/cost` | token、缓存命中率、上下文用量、花费 |
| `/status` | 会话、模型、模式、上下文 |
| `/init` · `/memory [text]` | 项目记忆 |
| `/skills` · `/agents` | 已安装的技能与 agent |
| `/todos` | 当前 todo 列表 |
| `/details [mode]` | 工具显示：`full` · `summary` · `turn` |
| `/queue [drop n\|clear]` | 排队中的插话消息 |
| `/later <text>` | 把消息压到当前任务结束后再处理 |
| `/color` | 解析出的色彩深度与样例 |
| `/goal [pause\|resume\|done\|clear]` | 持久目标，自动多轮推进 |
| `/new` · `/clear` | 开一个新会话 |
| `/sessions` · `/resume [id]` | 历史会话 |
| `/exit` | 退出 |

</details>

运行过程中：**直接打字 = 插话**（下个 turn 生效），`Esc` / `Ctrl+C` 中断；
`⇧Tab` 切换权限模式，`⇥` 接受补全，`Ctrl+L` 清屏。

## 花费

页脚按目录里的价格逐轮计价：输入、输出、缓存读、缓存写，单位都是每百万 token。
缓存命中的 prompt token 会先从 `prompt_tokens` 里扣掉，不会重复计费。

- 没有公开定价的模型显示 `cost n/a`——未知不等于免费。
- 本地 provider（Ollama、LM Studio、vLLM、llama.cpp）按零计价。
- OpenCode Go 是订阅制：数字对应 Console 的按量价格，是等价成本估算，不是账单。

## 排障

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `Unknown file extension ".ts"` | Node 低于 22.18 直接跑了源码 | 升级 Node，或 `npm run build` 后用启动器 |
| `assay: command not found` | 没有建立链接 | 在仓库里运行 `npm link` |
| Bash 输出里出现 `wsl:` 或行为异常 | 选中了 WSL 的 `bash.exe` | 装 Git Bash，或设置 `ASSAY_GIT_BASH` |
| `402 Insufficient balance` | 提供商余额问题，不是 bug | 充值或换提供商 |
| `cost n/a` | 该模型没有公开定价 | 正常；换一个有定价的模型 |
| 代理后面 `fetch failed` | 没设代理变量 | 导出 `HTTPS_PROXY` / `NO_PROXY` |
| `review` 模式反复询问 | 审查器判定为中风险 | 提示框会给出理由；加一条 allow 规则 |

## 结构

```
  cli.ts / app/          REPL · print · 参数 · 会话
        |
        v
  runtime.ts             唯一知道所有分层的文件
        |
        +----------------+----------------+
        |                |                |
        v                v                v
  core/              tools/           provider/
  一个循环、         十二个工具、      四种适配器、
  消息、             截断、            SSE、重试、
  压缩               路径安全          计费
```

内核不 import 工具、provider 或 app；provider 不 import 工具；工具不 import
app。需要新的依赖方向时，在 [src/core/types.ts](src/core/types.ts) 加接口并注入。

```
src/
  core/        循环、类型、系统提示、压缩
  provider/    anthropic、openai 兼容、mock、SSE、重试、计费
  tools/       十二个工具 + 截断、diff、路径安全、文件跟踪
  permissions/ 模式、规则、bash 分类器
  hooks/       shell 钩子引擎
  session/     JSONL 会话树存储
  memory/      项目与会话记忆
  skills/      发现与渐进披露
  subagents/   定义与提示
  ui/          渲染、markdown、diff、行编辑器
  app/         repl、print、参数
  runtime.ts   把上面这些接起来
```

安装与提供商内容另有渲染好的自包含页面：[英文](docs/index.html) 与
[中文](docs/zh/index.html)，用 `npm run docs` 重建；同一份页面也托管在
<https://dh-atomheart.github.io/assay/>。入口是
[docs/getting-started.md](docs/getting-started.md) 和
[docs/providers.md](docs/providers.md)。更深的设计笔记不随公开仓库发布。

## 评测

`evals/` 有 26 个无头任务和机器检查：工具精度、跨文件推理、调试、范围与格式
纪律、安全、委派、技能、记忆、效率。每个任务在自己的临时目录里运行并自行打分。

```bash
npm run eval -- --model opencode-go:glm-5.3
npm run eval -- --category safety
npm run eval:list
```

报告写入 `evals/.runs/<timestamp>/report.md`。评分标准、手工场景和检查类型见
[evals/README.md](evals/README.md)。

## 开发

```bash
npm run typecheck     # strict，不产出
npm test              # node:test，不联网
npm run build         # 用 tsc 产出 dist/
```

测试注入脚本化的 provider（`src/provider/mock.ts`），所以整个套件离线、零成本。
CI 覆盖 Linux 与 Windows 的 Node 22.18 / 24，另有 Node 20 的编译产物冒烟测试。
没有遥测、统计或回传：唯一的网络流量是你主动要求的部分——provider 请求和
`WebFetch`。

## 贡献

提交 PR 前请读 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题走
[SECURITY.md](SECURITY.md) 里的私有流程，不要开公开 issue。

## License

MIT © DorianYu。见 [LICENSE](LICENSE)。
