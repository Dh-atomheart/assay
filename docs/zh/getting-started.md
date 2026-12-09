# 快速开始

## 环境要求

- **Node 22.18+**：Assay 直接以 TypeScript 运行，靠 Node 擦除类型，没有构建步骤。Node 20–22.17 会回退到 `dist/`，需要先 `npm run build`。
- 交互界面需要 TTY；`--print` 不需要。
- Git 可选，没有时环境块会写 `Git: not a repository`。

```bash
node -v          # 需要 v22.18.0 或更新
git clone https://github.com/Dh-atomheart/assay && cd assay
npm install      # 没有运行时依赖，只是链接开发类型
npm run build    # Node 22.18+ 可选，旧版本必需
npm link         # 把 assay 放进 PATH
```

## 首次运行

```bash
assay
```

首次没有模型，两条路：

```text
/provider          # 选提供商、选模型、粘贴 key
/model             # 之后切换模型
```

密钥存在 `~/.assay/credentials.json`（仅当前用户可读），不写进设置文件。其余配置在 `~/.assay/settings.json`，项目可在 `<cwd>/.assay/settings.json` 覆盖。

最小配置：

```json
{
  "model": "opencode-go:deepseek-v4.1-flash",
  "permissions": { "mode": "default" },
  "ui": { "theme": "auto", "showCost": true }
}
```

`assay config set <key> <value>` 写同一个文件（加 `--global` 写用户级）。可设置项：`model`、`permissions.mode`、`permissions.allow`、`permissions.deny`、`permissions.ask`、`ui.theme`、`ui.showCost`、`ui.showThinking`、`ui.color`、`ui.toolDisplay`、`context.compactAt`。

## 六种模式

| 模式 | 写文件 | 跑命令 | 适用场景 |
| --- | --- | --- | --- |
| `default` | 询问 | 询问 | 日常 |
| `acceptEdits` | 允许 | 询问 | 信任编辑、不信任 shell |
| `review` | 模型审查 | 模型审查 | 每个受控调用都要二次确认，medium 仍会问 |
| `auto` | 允许 | 允许 | 信任 agent，只有超高风险才问 |
| `plan` | 拒绝 | 只读 | 只要方案，不要 diff |
| `bypass` | 允许 | 允许 | 容器、一次性克隆 |

`--yes` 在无头模式下等价于 `bypass`；`--mode` / `ASSAY_MODE` 指定启动模式；`/mode` 可在会话中随时切换。

## 在别的目录工作

```bash
assay -C /path/to/project        # 直接在该目录启动
assay -C ../other --continue     # 恢复该项目的最近会话
```

目录在启动时校验，不存在会以退出码 2 结束，不会写任何文件。

## 无头模式

```bash
assay -p "给 parseArgs 补一个测试"              # 只打印最终回答
assay -p "..." --json                          # 逐行 JSON 事件
assay -p "..." --mode bypass --max-turns 8   # 默认 256
```

`--json` 每行一个事件：`agent_start`、`turn_start`、`tool_start`、`tool_end`、`message_end`、`agent_end`。`agent_end` 带最终 `output`、token 用量，以及模型有定价时的成本。

## 斜杠命令

| 命令 | 作用 |
| --- | --- |
| `/help` | 命令与快捷键 |
| `/plan` | 进入只读计划模式 |
| `/mode [name]` | 查看/切换权限模式 |
| `/provider` | 选提供商/模型、保存密钥 |
| `/model [spec]` | 查看/切换模型 |
| `/compact [说明]` | 把历史折叠成摘要 |
| `/cost` | token、缓存命中率、上下文占用、花费 |
| `/status` | 会话、模型、模式、上下文 |
| `/memory [文本]` | 查看或追加项目记忆 |
| `/init` | 创建 `.assay/ASSAY.md` |
| `/skills`、`/agents`、`/todos` | 查看当前会话资源 |
| `/sessions`、`/resume` | 列出/重放会话 |
| `/queue [drop n|clear]` | 排队消息；删除单条或全部 |
| `/goal [目标]` | 持久目标，自动推进到完成或阻塞 |
| `/details [mode]` | 工具显示：`full`、`summary`、`turn` |
| `/color` | 颜色深度、环境变量与样例 |
| `/new`、`/clear` | 开新会话 |
| `/exit` | 退出 |

快捷键：`⏎` 发送（运行中则排队为 steering），`Esc` 中断，`Ctrl+C` 连按两次退出，`↑`/`↓` 历史，`Tab` 补全，`Shift+Tab` 循环模式。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `ASSAY_MODEL` | 默认模型，如 `opencode-go:deepseek-v4.1-flash` |
| `ASSAY_PROVIDER` | 模型未写提供商时的默认值 |
| `ASSAY_MODE` / `ASSAY_PERMISSION_MODE` | 启动模式 |
| `ASSAY_CWD` | 默认工作目录 |
| `ASSAY_HOME` | 配置根目录，默认 `~/.assay` |
| `ASSAY_SESSION_DIR` | 会话 JSONL 目录 |
| `ASSAY_BASE_URL` | 覆盖提供商 base URL（自建网关） |
| `ASSAY_SHELL` | 强制 Bash 工具使用的 shell |
| `ASSAY_GIT_BASH` | 指定 `bash.exe` |
| `ASSAY_PROXY=off` | `WebFetch` 忽略 `HTTP(S)_PROXY` |
| `ASSAY_NO_SYNC=1` | 关闭同步输出（终端闪烁时用） |
| `ASSAY_COLOR_DEPTH` | 强制 `truecolor`、`256` 或 `16` 色输出 |
| `ASSAY_DEBUG=1` | 打开 provider/传输层日志 |

`HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` 从环境读取；`ASSAY_PROXY=off` 让
`WebFetch` 忽略它们。

## 一次典型对话

```text
▌ 给 export 命令加一个 --dry-run
⏺ Read(src/cli/export.ts)
  ⎿ ✔ 214 lines · 6ms
⏺ Edit(src/cli/export.ts)
  ⎿ ✔ +18 −2 · 11ms
⏺ Bash(npm test -- export)
  ⎿ ✔ 42 passed · 8.2s
```

运行时底部状态栏持续跳动（`Thinking`、`Running Bash`），Enter 把消息排到下一轮，`Esc` 直接中断。

## 排错

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `Unknown file extension ".ts"` | Node 低于 22.18 却跑了 `src/` | 升级 Node，或先 `npm run build` |
| Bash 输出是 `wsl: …` 乱码 | 误用了 WSL 的 bash | 现在会优先 Git Bash；必要时设 `ASSAY_GIT_BASH` |
| `402 Insufficient balance` | 提供商余额 | 充值或换提供商 |
| `cost n/a` | 模型没有公开定价 | 正常，见[提供商](providers.md) |
| `review` 模式还在弹审批 | 模型判了 medium，或最后一条用户消息太短 | 审批框现在会打印审查理由 |
| 代理后面 `fetch failed` | 没设代理变量 | 设置 `HTTPS_PROXY`（见上表） |

更多：[提供商](providers.md)。深度设计笔记随源码保留。
