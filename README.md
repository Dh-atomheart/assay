# assay

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.png">
  <img alt="assay" src="assets/logo-light.png" width="400">
</picture>

assay 是一个在终端里运行的编码 agent，支持 12 个工具和 6 种权限模式，零运行时依赖；会话记录以 JSONL 保存，可以直接用文本编辑器查看。

[English](README.en.md) · MIT · Node ≥ 20

## 简介

assay 的核心是一个单循环：读取模型的流式回复，执行工具调用，然后进入下一轮。会话保存为带父节点 id 的 JSONL 树，恢复、分叉和压缩共用同一套数据。权限、钩子、记忆、技能和子 agent 作为外围模块接入，核心循环不依赖具体工具或终端。

```
▌ add a retry to the upload handler and run the tests
⏺ Read(src/upload.ts)    ✔ 214 lines
⏺ Edit(src/upload.ts)    ✔ +18 −3
⏺ Bash(npm test)         ✔ exit 0
```

项目当前为 0.1.0，接口仍可能变化。

## 特性

- **单循环**：`src/core/loop.ts` 只处理消息、工具调用和事件，不涉及文件或终端。
- **会话树**：JSONL 条目带父节点 id，恢复、分叉和无损压缩共用一套机制。
- **12 个工具**：Read、Write、Edit、Bash、Grep、Glob、LS、WebFetch、TodoWrite、Task、Skill、Goal。
- **6 种权限模式**：default、acceptEdits、review、auto、plan、bypass。
- **外围模块**：钩子、项目记忆、按需加载的技能，以及拥有独立上下文的子 agent。
- **零运行时依赖**：Node 22.18+ 可直接运行 TypeScript；Node 20–22.17 使用编译后的 `dist/`。

## 快速开始

```bash
git clone https://github.com/Dh-atomheart/assay && cd assay
npm install
npm link
export ANTHROPIC_API_KEY=...
assay "explain src/core/loop.ts"
```

尚未配置密钥时，可启动 `assay` 并运行 `/provider`；密钥保存在 `~/.assay/credentials.json`（权限 0600，明文）。

运行环境：Node 22.18+（Node 20–22.17 使用 `dist/`）；Linux、macOS、Windows。Windows 上 Bash 工具优先使用 Git Bash。

![assay 终端界面](assets/assay-screenshot.png)

## 常用命令

```bash
assay                          # 交互式会话
assay "fix the failing test"   # 一次性执行
assay -p "explain src/core"    # print 模式
assay --json -p "list todos"   # 每行一个 JSON 事件
assay run "..." --mode plan    # 只读调查
assay sessions                 # 当前目录的会话
assay --continue               # 恢复最近一次
assay doctor                   # 检查 Node、shell、Git 与凭据
assay providers                # 提供商与密钥状态
assay config                   # 合并后的配置
```

完整参数见 `assay --help`。

## 提供商

内置 32 家提供商、4 种协议适配器。提供商包括 Anthropic、OpenAI、Google、xAI、Mistral、DeepSeek、Moonshot、智谱、MiniMax、DashScope、Ark 和 SiliconFlow；网关包括 OpenRouter、Vercel、Cloudflare、Together、Groq 等；本地支持 Ollama、LM Studio、vLLM 和 llama.cpp。完整清单与兼容性见 [docs/providers.md](docs/providers.md)。

```bash
export DEEPSEEK_API_KEY=...
assay --model deepseek:deepseek-chat
```

## 权限

| 模式 | 写文件 | 执行命令 | 适用 |
| --- | --- | --- | --- |
| `default` | 询问 | 询问 | 日常使用 |
| `acceptEdits` | 允许 | 询问 | 信任编辑 |
| `review` | 模型审查 | 模型审查 | 需要逐次复核 |
| `auto` | 允许 | 允许 | 信任 agent |
| `plan` | 拒绝 | 只读 | 只做调查 |
| `bypass` | 允许 | 允许 | 容器与 CI |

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

这些是护栏，不是沙箱：`auto` 和 `bypass` 下，模型拥有与当前用户相同的权限。

## 配置与文件位置

优先级：`--model` → `ASSAY_MODEL` → `.assay/settings.local.json` → `.assay/settings.json` → `~/.assay/settings.json`。

| 路径 | 内容 |
| --- | --- |
| `~/.assay/settings.json` | 用户设置 |
| `.assay/settings.json` · `.assay/settings.local.json` | 项目设置，`.local` 优先 |
| `~/.assay/credentials.json` | 提供商密钥，明文，权限 0600 |
| `~/.assay/sessions/*.jsonl` | 会话树 |
| `.assay/ASSAY.md` | 项目记忆 |
| `.assay/tool-output/` | 超出响应上限的 Bash 输出 |

环境变量、斜杠命令和排障见 [docs/getting-started.md](docs/getting-started.md)。

## 文档与架构

文档站：[中文](https://dh-atomheart.github.io/assay/zh/) · [English](https://dh-atomheart.github.io/assay/)；入门与提供商文档分别是 [docs/getting-started.md](docs/getting-started.md) 和 [docs/providers.md](docs/providers.md)。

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
npm test          # 475 个测试，离线运行，不访问网络
npm run build
npm run eval -- --model opencode-go:glm-5.3
```

CI 在 Linux 与 Windows 上覆盖 Node 22.18 和 24，另有 Node 20 的 `dist/` 冒烟测试。没有遥测、分析或回传数据；唯一的网络请求来自 provider 和你发起的 `WebFetch`。

## 贡献与安全

提交 PR 前请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。安全漏洞请通过 [SECURITY.md](SECURITY.md) 的私有流程报告，不要创建公开 issue。

## 许可证

MIT © DorianYu。见 [LICENSE](LICENSE)。
