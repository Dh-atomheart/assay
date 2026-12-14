# assay

```
.##. .### .### .##. #..#
#..# #... #... #..# #..#
#### .##. .##. #### .##.
#..# ...# ...# #..# .#..
#..# ###. ###. #..# .#..
```

一个跑在终端里的编码 agent：Pi 的小内核，Claude Code 的手艺。十二个工具、六种权限模式、零运行时依赖，transcript 可以直接用文本编辑器打开。

[English](README.en.md) · MIT · Node ≥ 20

## 简介

Assay 是一个一下午能读完的编码 agent。一个循环负责流式回复、调用工具、继续下一轮；会话是一棵可恢复的 JSONL 树；权限、钩子、记忆、技能和子 agent 都在边缘，内核保持很小。

```
▌ add a retry to the upload handler and run the tests
⏺ Read(src/upload.ts)    ✔ 214 lines
⏺ Edit(src/upload.ts)    ✔ +18 −3
⏺ Bash(npm test)         ✔ exit 0
```

## 特性

- **一个循环**：`src/core/loop.ts` 只认识消息、工具和事件，不知道文件和终端。
- **会话是树**：JSONL 带 parent id，恢复、分叉和无损压缩共用一套机制。
- **十二个工具**：Read、Write、Edit、Bash、Grep、Glob、LS、WebFetch、TodoWrite、Task、Skill、Goal。
- **六种权限模式**：default、acceptEdits、review、auto、plan、bypass。
- **边缘能力**：钩子、项目记忆、按需技能、独立上下文的子 agent。
- **零运行时依赖**：Node 22.18+ 直接运行 TypeScript；更老的 Node 用 `dist/`。

## 快速开始

```bash
git clone https://github.com/Dh-atomheart/assay && cd assay
npm install && npm link
export ANTHROPIC_API_KEY=...
assay "explain src/core/loop.ts"
```

没有 key？启动 `assay` 后运行 `/provider`，选择提供商并保存到 `~/.assay/credentials.json`（权限 0600，明文）。

要求：Node 22.18+（Node 20–22.17 走 `dist/`）；Linux、macOS、Windows（Windows 优先 Git Bash）。

## 常用命令

```bash
assay                          # 交互式会话
assay "fix the failing test"   # 一次性执行
assay -p "explain src/core"    # print 模式
assay --json -p "list todos"   # 每行一个 JSON 事件
assay run "..." --mode plan    # 只读调查
assay sessions                 # 当前目录的会话
assay --continue               # 恢复最近一次
assay doctor                   # 检查 node、shell、git、凭据
assay providers                # 提供商与 key 状态
assay config                   # 合并后的配置
```

完整参数见 `assay --help`。

## 提供商

32 家提供商、4 种协议适配器、81 个模型。第一方包括 Anthropic、OpenAI、Google、xAI、Mistral、DeepSeek、Moonshot、智谱、MiniMax、DashScope、Ark、SiliconFlow；网关包括 OpenRouter、Vercel、Cloudflare、Together、Groq 等；本地支持 Ollama、LM Studio、vLLM、llama.cpp。完整清单与兼容性见 [docs/providers.md](docs/providers.md)。

```bash
export DEEPSEEK_API_KEY=...
assay --model deepseek:deepseek-chat
```

## 权限

| 模式 | 写文件 | 执行命令 | 适用 |
| --- | --- | --- | --- |
| `default` | 询问 | 询问 | 日常 |
| `acceptEdits` | 允许 | 询问 | 信任编辑 |
| `review` | 模型审查 | 模型审查 | 想听第二意见 |
| `auto` | 允许 | 允许 | 信任 agent |
| `plan` | 拒绝 | 只读 | 只调查 |
| `bypass` | 允许 | 允许 | 容器 / CI |

规则写在 `.assay/settings.json`，先匹配者生效：

```json
{
  "permissions": {
    "mode": "default",
    "allow": ["Bash(git status)", "Read(./src/**)"],
    "deny": ["Bash(rm:*)", "Write(./.env)"]
  }
}
```

这些是护栏，不是沙箱：`auto` 和 `bypass` 给模型的是当前用户自己的权限。

## 配置与文件位置

优先级：`--model` → `ASSAY_MODEL` → `.assay/settings.local.json` → `.assay/settings.json` → `~/.assay/settings.json`。

| 路径 | 内容 |
| --- | --- |
| `~/.assay/settings.json` | 用户设置 |
| `.assay/settings.json` · `.assay/settings.local.json` | 项目设置，`.local` 优先 |
| `~/.assay/credentials.json` | 提供商 key，明文，权限 0600 |
| `~/.assay/sessions/*.jsonl` | 会话树 |
| `.assay/ASSAY.md` | 项目记忆 |
| `.assay/tool-output/` | 超出上限的 Bash 输出 |

环境变量、斜杠命令和排障见 [docs/getting-started.md](docs/getting-started.md)。

## 文档与架构

文档站：[中文](https://dh-atomheart.github.io/assay/zh/) · [English](https://dh-atomheart.github.io/assay/)；源码里的入门与提供商说明分别是 [docs/getting-started.md](docs/getting-started.md) 和 [docs/providers.md](docs/providers.md)。

```
src/core       循环、消息、提示词、压缩
src/tools      12 个工具
src/provider   4 种协议适配器
src/app        REPL、print、参数
src/runtime.ts 唯一知道所有分层的文件
```

## 开发与评测

```bash
npm run typecheck
npm test          # 475 个测试，离线
npm run build
npm run eval -- --model opencode-go:glm-5.3
```

CI 覆盖 Linux 与 Windows 的 Node 22.18 / 24，另有 Node 20 的 `dist/` 冒烟测试。没有遥测、统计或回传：唯一的网络流量是 provider 请求和 `WebFetch`。

## 贡献与安全

提交 PR 前读 [CONTRIBUTING.md](CONTRIBUTING.md)。安全漏洞走 [SECURITY.md](SECURITY.md) 的私有流程，不要开公开 issue。

## 许可证

MIT © DorianYu。见 [LICENSE](LICENSE)。
