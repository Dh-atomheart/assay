# 模型提供商

Assay 把**厂商是什么**和**它的 API 长什么样**分开：

- **定义**（`src/provider/catalog.ts`）是数据：id、label、base URL、环境变量、模型列表、协议怪癖。
- **适配器**（四个文件）说线上协议。一个协议一个文件，不是一个厂商一个文件：`anthropic-messages`、`openai-completions`、`openai-responses`、`google-generative-ai`。
- **Registry**（`registry.ts`）解析 id 和别名，把每个请求路由到会说该模型协议的适配器。

开箱 **32 个提供商**。加第 33 个通常就是一个 12 行对象。

```
$ assay providers
PROVIDER     API                   MODELS  STATUS
anthropic    anthropic-messages         3  ANTHROPIC_API_KEY
openai       openai-responses           5  missing OPENAI_API_KEY
google       google-generative-ai       2  missing GOOGLE_API_KEY / GEMINI_API_KEY
…
32 providers · 4 configured
```

## 列表

| id | 厂商 | 协议 | 凭据 |
| --- | --- | --- | --- |
| `anthropic` | Anthropic | `anthropic-messages` | ANTHROPIC_API_KEY |
| `openai` | OpenAI | `openai-responses` | OPENAI_API_KEY |
| `google` | Google | `google-generative-ai` | GOOGLE_API_KEY / GEMINI_API_KEY |
| `xai` | xAI | `openai-completions` | XAI_API_KEY |
| `mistral` | Mistral | `openai-completions` | MISTRAL_API_KEY |
| `deepseek` | DeepSeek | `openai-completions` | DEEPSEEK_API_KEY |
| `moonshot` | Moonshot | `openai-completions` | MOONSHOT_API_KEY |
| `zhipu` | Zhipu | `openai-completions` | ZHIPU_API_KEY |
| `minimax` | MiniMax | `openai-completions` | MINIMAX_API_KEY |
| `dashscope` | 阿里 DashScope | `openai-completions` | DASHSCOPE_API_KEY |
| `ark` | 火山 Ark | `openai-completions` | ARK_API_KEY |
| `siliconflow` | SiliconFlow | `openai-completions` | SILICONFLOW_API_KEY |
| `stepfun` | StepFun | `openai-completions` | STEPFUN_API_KEY |
| `hunyuan` | 腾讯混元 | `openai-completions` | HUNYUAN_API_KEY |
| `yi` | 01.AI Yi | `openai-completions` | YI_API_KEY |
| `opencode-go` | OpenCode Go | `openai-completions` + `anthropic-messages` | OPENCODE_API_KEY |
| `openrouter` | OpenRouter | `openai-completions` | OPENROUTER_API_KEY |
| `vercel` | Vercel AI Gateway | `openai-completions` | AI_GATEWAY_API_KEY |
| `cloudflare-gateway` | Cloudflare AI Gateway | `openai-completions` | CLOUDFLARE_API_TOKEN |
| `together` | Together AI | `openai-completions` | TOGETHER_API_KEY |
| `fireworks` | Fireworks AI | `openai-completions` | FIREWORKS_API_KEY |
| `groq` | Groq | `openai-completions` | GROQ_API_KEY |
| `cerebras` | Cerebras | `openai-completions` | CEREBRAS_API_KEY |
| `baseten` | Baseten | `openai-completions` | BASETEN_API_KEY |
| `nvidia` | NVIDIA NIM | `openai-completions` | NVIDIA_API_KEY |
| `huggingface` | Hugging Face Router | `openai-completions` | HF_TOKEN |
| `novita` | Novita AI | `openai-completions` | NOVITA_API_KEY |
| `github-models` | GitHub Models | `openai-completions` | GITHUB_TOKEN |
| `ollama` | Ollama | `openai-completions` | —（本地） |
| `lmstudio` | LM Studio | `openai-completions` | —（本地） |
| `vllm` | vLLM | `openai-completions` | —（本地） |
| `llama-cpp` | llama.cpp | `openai-completions` | —（本地） |

`opencode-go` 是验证这套数据模型的例外：一个订阅里，Claude 和 MiniMax 走 `/zen/go` 配 `x-api-key`，其余走 `/zen/go/v1` 配 bearer token。这被表达为同一个 catalog 对象里的 per-model `api`、`baseUrl`、`auth` 覆盖，外加一个每次请求都带会话 id 的 `sessionHeader`。

网关（`openrouter`、`vercel`、`cloudflare-gateway`、`huggingface`、`vllm`、`llama-cpp`）是 **passthrough**：它们服务的任何模型 id 都能用，即使 catalog 里没有列。

## 选择模型

```bash
assay models                    # 全部，按提供商分组
assay models deepseek           # 单个提供商
assay --model deepseek:deepseek-chat
ASSAY_MODEL=anthropic:claude-sonnet-4-5 assay
```

短写也认：

- 提供商别名：`claude:` → `anthropic:`，`gpt:` → `openai:`，`gemini:` → `google:`，`kimi:` → `moonshot:`，`glm:` → `zhipu:`，`qwen:` → `dashscope:`，`grok:` → `xai:`
- 模型昵称：`sonnet`、`opus`、`haiku`、`gpt4o`、`deepseek`、`gemini`

没有配置模型时，assay 选第一个真正有凭据的提供商，兜底 Anthropic。

## 本地服务器

```bash
ollama pull qwen2.5-coder:7b
assay --model ollama:qwen2.5-coder:7b      # 两个冒号：provider:model
OLLAMA_HOST=http://192.168.1.9:11434 assay --model ollama:llama3.1
```

`lmstudio`、`vllm`、`llama-cpp` 同理，对应 `LMSTUDIO_BASE_URL`、`VLLM_BASE_URL`、`LLAMACPP_BASE_URL`。

任何提供商都可以被全局 `ASSAY_BASE_URL` 指到代理或网关（两者都存在时，提供商专属变量优先）：

```bash
ASSAY_BASE_URL=https://llm-proxy.internal/v1 assay --model openai:gpt-5
```

## 怪癖（`compat`）

每个 OpenAI 形状的端点都有自己的脾气。Catalog 把它们记成数据，而不是把 `if (provider === …)` 撒进适配器：

```ts
compat: { store: false, developerRole: false, maxTokensField: "max_tokens" }
```

| flag | 作用 | 谁需要 |
| --- | --- | --- |
| `store` | 发送 `store: false` | OpenAI；多数代理拒绝未知字段 |
| `developerRole` | 用 `developer` 代替 `system` | 较新的 OpenAI 推理模型 |
| `maxTokensField` | `max_tokens` vs `max_completion_tokens` | o 系列要后者 |
| `streamUsage` | 发送 `stream_options.include_usage` | OpenAI；部分代理会 400 |
| `parallelToolCalls` | 发送 `parallel_tool_calls` | OpenAI；DeepSeek 忽略它 |
| `reasoningEffort` | 发送 `reasoning_effort` | OpenAI 推理模型 |
| `temperature` | 发送 `temperature` | 推理端点拒绝非默认采样 |

## 添加提供商

多数厂商只是 `catalog.ts` 里的一个对象：

```ts
{
  id: "example",
  label: "Example AI",
  api: "openai-completions",
  baseUrl: "https://api.example.com/v1",
  auth: "bearer",
  env: ["EXAMPLE_API_KEY"],
  docs: "https://example.com/keys",
  models: [
    { id: "example-large", contextWindow: 200_000, maxOutput: 32_000, pricing: { input: 1, output: 3 } },
    // pricing 单位是 USD / 百万 token；cacheRead、cacheWrite 可选。
    // 没有定价的模型显示 "cost n/a"，而不是 $0.000。
  ],
  compat: { store: false },
}
```

改动就这些：`assay --model example:example-large` 立刻可用，`assay models example` 会列出它，`assay providers` 显示 key 是否配置。新的**协议**（不是厂商）才需要新适配器文件加 `ADAPTERS` 里一行。

per-model `api` 覆盖是给横跨协议的厂商准备的：OpenAI 的 `gpt-5` 走 Responses，`gpt-4.1` 走 Chat Completions，一个定义覆盖两者。

## 图片

`Read` 读到 `png`、`jpg`、`gif`、`webp` 时返回 image block。

- Anthropic 把图片放在原生 `tool_result` 块里；
- OpenAI Chat Completions、Responses API、Gemini 的工具输出是纯文本，适配器会在工具结果之后追加一个合成的 user turn（`image_url`、`input_image` 或 `inline_data`）把图片塞进去；
- `supportsVision` 故意保守：Claude、Gemini、GPT-4o/4.1/5、o3/o4、`-vl`、`glm-4*v` 放行；未知模型和纯文本模型（DeepSeek、不带 V 的 GLM）得到 `[image omitted: …]`，而不是 API 400。

模型本身必须是多模态的。管道支持图片并不能让纯文本模型看见像素；用 `/model` 切到视觉模型。

## 注意

- **价格和上下文窗口是近似值。** 给页脚看够用，用来记账不够；厂商改价改窗口从不通知。
- **模型 id 会过期。** 网关类提供商接受 catalog 不知道的 `provider:model`；第一方提供商遇到未知 id 会报错并提示 `assay models`。
- **没有 OAuth 提供商。** GitHub Copilot 和 ChatGPT 订阅登录没有接：它们需要登录流程和 token 刷新。环境变量里的 bearer token 在其他地方都能用。
