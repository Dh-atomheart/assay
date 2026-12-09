# Providers

Assay separates **what a vendor is** from **how its API is shaped**:

- **Definitions** (`src/provider/catalog.ts`) are data: id, label, base URL, environment
  variable, model list, and any protocol quirks.
- **Adapters** (four files) speak the wire formats. There is one per protocol, not one per
  vendor: `anthropic-messages`, `openai-completions`, `openai-responses`,
  `google-generative-ai`.
- **Registry** (`registry.ts`) resolves ids and aliases and routes each request to the
  adapter that speaks that model's protocol.

32 providers ship out of the box. Adding the 33rd is usually a 12-line object.

```
$ assay providers
PROVIDER     API                   MODELS  STATUS
anthropic    anthropic-messages         3  ANTHROPIC_API_KEY
openai       openai-responses           5  missing OPENAI_API_KEY
google       google-generative-ai       2  missing GOOGLE_API_KEY / GEMINI_API_KEY
…
32 providers · 4 configured
```

## The list

| id | vendor | protocol | credential |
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
| `dashscope` | Alibaba DashScope | `openai-completions` | DASHSCOPE_API_KEY |
| `ark` | Volcengine Ark | `openai-completions` | ARK_API_KEY |
| `siliconflow` | SiliconFlow | `openai-completions` | SILICONFLOW_API_KEY |
| `stepfun` | StepFun | `openai-completions` | STEPFUN_API_KEY |
| `hunyuan` | Tencent Hunyuan | `openai-completions` | HUNYUAN_API_KEY |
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
| `ollama` | Ollama | `openai-completions` | — (local) |
| `lmstudio` | LM Studio | `openai-completions` | — (local) |
| `vllm` | vLLM | `openai-completions` | — (local) |
| `llama-cpp` | llama.cpp | `openai-completions` | — (local) |

`opencode-go` is the exception that proves the data model: one subscription,
Claude and MiniMax served on `/zen/go` with `x-api-key`, everything else on
`/zen/go/v1` with a bearer token. That is expressed as per-model `api`,
`baseUrl` and `auth` overrides in one catalog object, plus a `sessionHeader`
that carries a conversation id on every request.

Gateways (`openrouter`, `vercel`, `cloudflare-gateway`, `huggingface`, `vllm`,
`llama-cpp`) are **passthrough**: any model id they serve works, even one the catalog
does not list.

## Choosing a model

```bash
assay models                    # everything, grouped by provider
assay models deepseek           # one provider
assay --model deepseek:deepseek-chat
ASSAY_MODEL=anthropic:claude-sonnet-4-5 assay
```

Short forms work too:

- provider aliases: `claude:` → `anthropic:`, `gpt:` → `openai:`, `gemini:` → `google:`,
  `kimi:` → `moonshot:`, `glm:` → `zhipu:`, `qwen:` → `dashscope:`, `grok:` → `xai:`
- model nicknames: `sonnet`, `opus`, `haiku`, `gpt4o`, `deepseek`, `gemini`

With no model configured, assay picks the first provider that actually has a credential,
falling back to Anthropic.

## Local servers

```bash
ollama pull qwen2.5-coder:7b
assay --model ollama:qwen2.5-coder:7b      # yes, two colons: provider:model
OLLAMA_HOST=http://192.168.1.9:11434 assay --model ollama:llama3.1
```

`lmstudio`, `vllm` and `llama-cpp` behave the same way, with `LMSTUDIO_BASE_URL`,
`VLLM_BASE_URL` and `LLAMACPP_BASE_URL`.

Any provider can be pointed at a proxy or gateway with the global
`ASSAY_BASE_URL` (the provider-specific variable wins when both are set):

```bash
ASSAY_BASE_URL=https://llm-proxy.internal/v1 assay --model openai:gpt-5
```

## Quirks (`compat`)

Every OpenAI-shaped endpoint has opinions. The catalog records them instead of scattering
`if (provider === …)` through the adapter:

```ts
compat: { store: false, developerRole: false, maxTokensField: "max_tokens" }
```

| flag | effect | who needs it |
| --- | --- | --- |
| `store` | send `store: false` | OpenAI; most proxies reject unknown fields |
| `developerRole` | use `developer` instead of `system` | newer OpenAI reasoning models |
| `maxTokensField` | `max_tokens` vs `max_completion_tokens` | o-series wants the latter |
| `streamUsage` | send `stream_options.include_usage` | OpenAI; some proxies 400 on it |
| `parallelToolCalls` | send `parallel_tool_calls` | OpenAI; DeepSeek ignores it |
| `reasoningEffort` | send `reasoning_effort` | OpenAI reasoning models |
| `temperature` | send `temperature` | reasoning endpoints reject non-default sampling |

## Adding a provider

Most vendors are one object in `catalog.ts`:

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
    // pricing is USD per million tokens; cacheRead/cacheWrite are optional.
    // A model without pricing shows "cost n/a" rather than $0.000.
  ],
  compat: { store: false },
}
```

That is the whole change: `assay --model example:example-large` now works, `assay models
example` lists it, `assay providers` shows whether the key is set. A new **protocol**
(not vendor) needs a new adapter file plus one line in the `ADAPTERS` map.

A per-model `api` override exists for vendors that span protocols — OpenAI serves
`gpt-5` on the Responses API and `gpt-4.1` on Chat Completions, and one definition covers
both.

## Images

`Read` returns an image block for `png`, `jpg`, `gif`, and `webp` files.

- Anthropic carries the image inside the native `tool_result` block.
- OpenAI Chat Completions, the Responses API, and Gemini treat tool output as
  text. Their adapters replay the bytes as a synthetic user turn (`image_url`,
  `input_image`, or `inline_data`) right after the tool result.
- `supportsVision` is deliberately conservative: Claude, Gemini, GPT-4o/4.1/5,
  o3/o4, `-vl`, and `glm-4*v` pass; unknown and text-only models (DeepSeek, GLM
  without a V suffix) get `[image omitted: …]` instead of an API error.

The model itself must be multimodal. A vision-capable pipeline cannot make a
text-only model see pixels; switch the session model with `/model`.

## Caveats

- **Prices and context windows are approximate.** They are good enough for the footer and
  useless for accounting. Vendors change both without notice.
- **Model ids go stale.** Every provider accepts `provider:model` for an id the catalog
  does not know when it is a gateway; for first-party providers an unknown id is an error
  with a pointer to `assay models`.
- **No OAuth providers.** GitHub Copilot and ChatGPT-subscription auth are not wired up:
  they need a login flow and token refresh. Bearer tokens from the environment work
  everywhere else.
