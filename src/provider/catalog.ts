/**
 * Built-in provider catalog.
 *
 * This is data, not logic: one object per vendor, one line per model. The
 * adapter is selected by `api`, so adding a vendor here is the whole change.
 *
 * Prices are USD per million tokens and are APPROXIMATE. Context windows and
 * output caps are approximate too. Vendors rename models and move prices
 * without notice; treat this file as a starting point and let the user
 * override with `provider:model` when a newer id ships.
 */

import type { ProviderDefinition } from "./definition.ts";

export const PROVIDER_DEFINITIONS: ProviderDefinition[] = [
	// -----------------------------------------------------------------------
	// First party
	// -----------------------------------------------------------------------

	{
		id: "anthropic",
		label: "Anthropic",
		api: "anthropic-messages",
		baseUrl: "https://api.anthropic.com/v1",
		auth: "x-api-key",
		env: ["ANTHROPIC_API_KEY"],
		docs: "https://console.anthropic.com/settings/keys",
		models: [
			// Hidden: ids from assay's earlier built-in catalog. Configs written
			// against it must keep resolving; they stay out of `assay models`.
			{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5 (legacy id)", contextWindow: 1_000_000, maxOutput: 128_000, pricing: { input: 2, output: 10 }, thinking: "anthropic", hidden: true },
			{ id: "claude-opus-5-5", name: "Claude Opus 5.5 (legacy id)", contextWindow: 1_000_000, maxOutput: 128_000, pricing: { input: 4, output: 20 }, thinking: "anthropic", hidden: true },
			{ id: "claude-haiku-5-5", name: "Claude Haiku 5.5 (legacy id)", contextWindow: 1_000_000, maxOutput: 64_000, pricing: { input: 0.1, output: 0.5 }, thinking: "anthropic", hidden: true },
			{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (legacy id)", contextWindow: 1_000_000, maxOutput: 128_000, pricing: { input: 3, output: 15 }, thinking: "anthropic", hidden: true },
			{ id: "claude-fable-5-1", name: "Claude Fable 5.1 (legacy id)", contextWindow: 1_000_000, maxOutput: 128_000, pricing: { input: 10, output: 50 }, thinking: "anthropic", hidden: true },
			{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", contextWindow: 200_000, maxOutput: 64_000, pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, thinking: "anthropic" },
			{ id: "claude-opus-4-1", name: "Claude Opus 4.1", contextWindow: 200_000, maxOutput: 32_000, pricing: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 }, thinking: "anthropic" },
			{ id: "claude-haiku-4-5", name: "Claude Haiku 4.5", contextWindow: 200_000, maxOutput: 64_000, pricing: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }, thinking: "anthropic" },
		],
	},
	{
		id: "openai",
		label: "OpenAI",
		api: "openai-responses",
		baseUrl: "https://api.openai.com/v1",
		auth: "bearer",
		env: ["OPENAI_API_KEY"],
		docs: "https://platform.openai.com/api-keys",
		models: [
			{ id: "gpt-5", name: "GPT-5", api: "openai-responses", contextWindow: 400_000, maxOutput: 128_000, pricing: { input: 1.25, output: 10, cacheRead: 0.125 }, thinking: "openai" },
			{ id: "gpt-5-mini", name: "GPT-5 mini", api: "openai-responses", contextWindow: 400_000, maxOutput: 128_000, pricing: { input: 0.25, output: 2, cacheRead: 0.025 }, thinking: "openai" },
			{ id: "o4-mini", name: "o4-mini", api: "openai-responses", contextWindow: 200_000, maxOutput: 100_000, pricing: { input: 1.1, output: 4.4, cacheRead: 0.275 }, thinking: "openai" },
			{ id: "gpt-4.1", name: "GPT-4.1", api: "openai-completions", contextWindow: 1_047_576, maxOutput: 32_768, pricing: { input: 2, output: 8, cacheRead: 0.5 } },
			{ id: "gpt-4o", name: "GPT-4o", api: "openai-completions", contextWindow: 128_000, maxOutput: 16_384, pricing: { input: 2.5, output: 10, cacheRead: 1.25 } },
		],
	},
	{
		id: "google",
		label: "Google",
		api: "google-generative-ai",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		auth: "x-api-key",
		env: ["GOOGLE_API_KEY", "GEMINI_API_KEY"],
		docs: "https://aistudio.google.com/apikey",
		models: [
			{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", contextWindow: 1_048_576, maxOutput: 65_536, pricing: { input: 1.25, output: 10, cacheRead: 0.31 } },
			{ id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", contextWindow: 1_048_576, maxOutput: 65_536, pricing: { input: 0.3, output: 2.5, cacheRead: 0.075 } },
		],
	},
	{
		id: "xai",
		label: "xAI",
		api: "openai-completions",
		baseUrl: "https://api.x.ai/v1",
		auth: "bearer",
		env: ["XAI_API_KEY"],
		docs: "https://console.x.ai",
		models: [
			{ id: "grok-4", name: "Grok 4", contextWindow: 256_000, maxOutput: 64_000, pricing: { input: 3, output: 15 }, thinking: "openai" },
			{ id: "grok-3-mini", name: "Grok 3 mini", contextWindow: 131_072, maxOutput: 32_768, pricing: { input: 0.3, output: 0.5 } },
		],
	},
	{
		id: "mistral",
		label: "Mistral",
		api: "openai-completions",
		baseUrl: "https://api.mistral.ai/v1",
		auth: "bearer",
		env: ["MISTRAL_API_KEY"],
		docs: "https://console.mistral.ai/api-keys",
		models: [
			{ id: "mistral-large-latest", name: "Mistral Large", contextWindow: 131_072, maxOutput: 16_384, pricing: { input: 2, output: 6 } },
			{ id: "codestral-latest", name: "Codestral", contextWindow: 256_000, maxOutput: 32_768, pricing: { input: 0.3, output: 0.9 } },
			{ id: "mistral-small-latest", name: "Mistral Small", contextWindow: 131_072, maxOutput: 16_384, pricing: { input: 0.1, output: 0.3 } },
		],
	},
	{
		id: "deepseek",
		label: "DeepSeek",
		api: "openai-completions",
		baseUrl: "https://api.deepseek.com",
		auth: "bearer",
		env: ["DEEPSEEK_API_KEY"],
		docs: "https://platform.deepseek.com/api_keys",
		compat: { store: false, developerRole: false },
		models: [
			{ id: "deepseek-chat", name: "DeepSeek Chat", contextWindow: 128_000, maxOutput: 8_192, pricing: { input: 0.27, output: 1.1, cacheRead: 0.07 } },
			{ id: "deepseek-reasoner", name: "DeepSeek Reasoner", contextWindow: 128_000, maxOutput: 65_536, pricing: { input: 0.55, output: 2.19, cacheRead: 0.14 }, thinking: "openai" },
		],
	},
	{
		id: "moonshot",
		label: "Moonshot",
		api: "openai-completions",
		baseUrl: "https://api.moonshot.cn/v1",
		auth: "bearer",
		env: ["MOONSHOT_API_KEY"],
		docs: "https://platform.moonshot.cn/console/api-keys",
		compat: { store: false, developerRole: false },
		models: [
			{ id: "kimi-k2-0905-preview", name: "Kimi K2 0905", contextWindow: 256_000, maxOutput: 16_384, pricing: { input: 0.6, output: 2.5 } },
			{ id: "moonshot-v1-128k", name: "Moonshot v1 128k", contextWindow: 128_000, maxOutput: 8_192, pricing: { input: 2, output: 2 } },
		],
	},
	{
		id: "zhipu",
		label: "Zhipu",
		api: "openai-completions",
		baseUrl: "https://open.bigmodel.cn/api/paas/v4",
		auth: "bearer",
		env: ["ZHIPU_API_KEY"],
		docs: "https://open.bigmodel.cn/usercenter/apikeys",
		compat: { store: false, developerRole: false },
		models: [
			{ id: "glm-4.6", name: "GLM-4.6", contextWindow: 200_000, maxOutput: 128_000, pricing: { input: 0.6, output: 2.2 }, thinking: "openai" },
			{ id: "glm-4.5-air", name: "GLM-4.5 Air", contextWindow: 128_000, maxOutput: 96_000, pricing: { input: 0.2, output: 1.1 } },
		],
	},
	{
		id: "minimax",
		label: "MiniMax",
		api: "openai-completions",
		baseUrl: "https://api.minimax.io/v1",
		auth: "bearer",
		env: ["MINIMAX_API_KEY"],
		docs: "https://platform.minimax.io",
		note: "Also serves an Anthropic-compatible endpoint at https://api.minimax.io/anthropic.",
		models: [
			{ id: "MiniMax-M2", name: "MiniMax M2", contextWindow: 204_800, maxOutput: 128_000, pricing: { input: 0.3, output: 1.2 }, thinking: "openai" },
		],
	},
	{
		id: "dashscope",
		label: "Alibaba DashScope",
		api: "openai-completions",
		baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
		auth: "bearer",
		env: ["DASHSCOPE_API_KEY"],
		docs: "https://bailian.console.aliyun.com/",
		models: [
			{ id: "qwen3-coder-plus", name: "Qwen3 Coder Plus", contextWindow: 1_000_000, maxOutput: 65_536, pricing: { input: 1, output: 5 } },
			{ id: "qwen-max", name: "Qwen Max", contextWindow: 131_072, maxOutput: 8_192, pricing: { input: 1.6, output: 6.4 } },
			{ id: "qwen-plus", name: "Qwen Plus", contextWindow: 131_072, maxOutput: 8_192, pricing: { input: 0.4, output: 1.2 } },
		],
	},
	{
		id: "ark",
		label: "Volcengine Ark",
		api: "openai-completions",
		baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
		auth: "bearer",
		env: ["ARK_API_KEY"],
		docs: "https://console.volcengine.com/ark",
		note: "Model ids are Volcengine endpoint ids (ep-...), not model names; create an endpoint in the console first.",
		models: [
			{ id: "doubao-seed-1-6-250615", name: "Doubao Seed 1.6", contextWindow: 256_000, maxOutput: 32_768, pricing: { input: 0.11, output: 1.1 } },
		],
	},
	{
		id: "siliconflow",
		label: "SiliconFlow",
		api: "openai-completions",
		baseUrl: "https://api.siliconflow.cn/v1",
		auth: "bearer",
		env: ["SILICONFLOW_API_KEY"],
		docs: "https://cloud.siliconflow.cn/account/ak",
		models: [
			{ id: "Qwen/Qwen3-235B-A22B-Instruct-2507", name: "Qwen3 235B A22B Instruct", contextWindow: 262_144, maxOutput: 32_768, pricing: { input: 0.2, output: 0.6 } },
			{ id: "deepseek-ai/DeepSeek-V3.2-Exp", name: "DeepSeek V3.2 Exp", contextWindow: 163_840, maxOutput: 32_768, pricing: { input: 0.28, output: 0.42 }, thinking: "openai" },
		],
	},
	{
		id: "stepfun",
		label: "StepFun",
		api: "openai-completions",
		baseUrl: "https://api.stepfun.com/v1",
		auth: "bearer",
		env: ["STEPFUN_API_KEY"],
		docs: "https://platform.stepfun.com/interface-key",
		models: [
			{ id: "step-2-16k", name: "Step-2 16k", contextWindow: 16_000, maxOutput: 4_096, pricing: { input: 0.5, output: 1.5 } },
		],
	},
	{
		id: "hunyuan",
		label: "Tencent Hunyuan",
		api: "openai-completions",
		baseUrl: "https://api.hunyuan.cloud.tencent.com/v1",
		auth: "bearer",
		env: ["HUNYUAN_API_KEY"],
		docs: "https://console.cloud.tencent.com/hunyuan/api-key",
		models: [
			{ id: "hunyuan-turbos-latest", name: "Hunyuan TurboS", contextWindow: 32_000, maxOutput: 8_192, pricing: { input: 0.11, output: 0.28 } },
		],
	},
	{
		id: "yi",
		label: "01.AI Yi",
		api: "openai-completions",
		baseUrl: "https://api.lingyiwanwu.com/v1",
		auth: "bearer",
		env: ["YI_API_KEY"],
		docs: "https://platform.lingyiwanwu.com/apikeys",
		models: [
			{ id: "yi-lightning", name: "Yi Lightning", contextWindow: 16_384, maxOutput: 4_096, pricing: { input: 0.14, output: 0.14 } },
			{ id: "yi-large", name: "Yi Large", contextWindow: 32_768, maxOutput: 4_096, pricing: { input: 3, output: 3 } },
		],
	},
	{
		id: "opencode-go",
		label: "OpenCode Go",
		// Subscription router. One vendor, two protocols, two base URLs; the
		// registry routes per model, so both live in one definition.
		// /inference is the pay-as-you-go Zen endpoint and bills separately —
		// Go requests must go to /zen/go.
		api: "openai-completions",
		baseUrl: "https://opencode.ai/zen/go/v1",
		auth: "bearer",
		env: ["OPENCODE_API_KEY"],
		docs: "https://opencode.ai/auth",
		// The subscription's model list changes often; ids outside the catalog
		// still work, so a new model needs no code change.
		passthrough: true,
		sessionHeader: "x-opencode-session",
		compat: { store: false, developerRole: false },
		note: "Included in an OpenCode Go subscription; Claude and MiniMax are served on /zen/go, the rest on /zen/go/v1. Prices mirror the OpenCode Console pay-as-you-go list, so the footer is an estimate rather than a bill.",
		models: [
			{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", contextWindow: 1_000_000, maxOutput: 384_000, pricing: { input: 0.3, output: 1.2, cacheRead: 0.006 }, thinking: "openai" },
			{ id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", contextWindow: 1_000_000, maxOutput: 384_000, pricing: { input: 1.74, output: 3.48, cacheRead: 0.145 }, thinking: "openai" },
			{ id: "glm-5.3", name: "GLM-5.3", contextWindow: 200_000, maxOutput: 128_000, pricing: { input: 1.4, output: 4.4, cacheRead: 0.26 }, thinking: "openai" },
			{ id: "glm-5.3-flash", name: "GLM-5.3 Flash", contextWindow: 200_000, maxOutput: 64_000, pricing: { input: 0.15, output: 0.5, cacheRead: 0.03 } },
			{ id: "grok-4.7", name: "Grok 4.7", contextWindow: 256_000, maxOutput: 64_000, pricing: { input: 2, output: 6, cacheRead: 0.5 }, thinking: "openai" },
			{ id: "gpt-6-luna", name: "GPT-6 Luna", contextWindow: 400_000, maxOutput: 128_000, pricing: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }, thinking: "openai" },
			{ id: "kimi-k3", name: "Kimi K3", contextWindow: 256_000, maxOutput: 64_000, pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 }, thinking: "openai" },
			{ id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", contextWindow: 256_000, maxOutput: 64_000, thinking: "openai" },
			{ id: "qwen3.8-max", name: "Qwen3.8 Max", contextWindow: 1_000_000, maxOutput: 64_000, pricing: { input: 2, output: 6, cacheRead: 0.25, cacheWrite: 2.5 } },
			{ id: "qwen3.8-flash", name: "Qwen3.8 Flash", contextWindow: 1_000_000, maxOutput: 64_000, pricing: { input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0.2 } },
			{
				id: "claude-haiku-5-5",
				name: "Claude Haiku 5.5",
				api: "anthropic-messages",
				baseUrl: "https://opencode.ai/zen/go",
				auth: "x-api-key",
				contextWindow: 1_000_000,
				maxOutput: 64_000,
				pricing: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
				thinking: "anthropic",
			},
			{
				id: "minimax-m3",
				name: "MiniMax M3",
				api: "anthropic-messages",
				baseUrl: "https://opencode.ai/zen/go",
				auth: "x-api-key",
				contextWindow: 204_800,
				maxOutput: 131_072,
				pricing: { input: 0.3, output: 1.2, cacheRead: 0.06 },
				thinking: "anthropic",
			},
			{
				id: "minimax-m3.1-flash",
				name: "MiniMax M3.1 Flash",
				api: "anthropic-messages",
				baseUrl: "https://opencode.ai/zen/go",
				auth: "x-api-key",
				contextWindow: 204_800,
				maxOutput: 131_072,
			},
		],
	},

	// -----------------------------------------------------------------------
	// Gateways / routers
	// -----------------------------------------------------------------------

	{
		id: "openrouter",
		label: "OpenRouter",
		api: "openai-completions",
		baseUrl: "https://openrouter.ai/api/v1",
		auth: "bearer",
		env: ["OPENROUTER_API_KEY"],
		docs: "https://openrouter.ai/keys",
		passthrough: true,
		models: [
			{ id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet 4.5", contextWindow: 200_000, maxOutput: 64_000, pricing: { input: 3, output: 15 }, thinking: "anthropic" },
			{ id: "openai/gpt-5", name: "GPT-5", contextWindow: 400_000, maxOutput: 128_000, pricing: { input: 1.25, output: 10 }, thinking: "openai" },
			{ id: "deepseek/deepseek-chat", name: "DeepSeek Chat", contextWindow: 128_000, maxOutput: 8_192, pricing: { input: 0.27, output: 1.1 } },
		],
	},
	{
		id: "vercel",
		label: "Vercel AI Gateway",
		api: "openai-completions",
		baseUrl: "https://ai-gateway.vercel.sh/v1",
		auth: "bearer",
		env: ["AI_GATEWAY_API_KEY"],
		docs: "https://vercel.com/docs/ai-gateway",
		passthrough: true,
		models: [
			{ id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet 4.5", contextWindow: 200_000, maxOutput: 64_000, pricing: { input: 3, output: 15 }, thinking: "anthropic" },
			{ id: "openai/gpt-5", name: "GPT-5", contextWindow: 400_000, maxOutput: 128_000, pricing: { input: 1.25, output: 10 }, thinking: "openai" },
		],
	},
	{
		id: "cloudflare-gateway",
		label: "Cloudflare AI Gateway",
		api: "openai-completions",
		baseUrl: "https://gateway.ai.cloudflare.com/v1",
		auth: "bearer",
		env: ["CLOUDFLARE_API_TOKEN"],
		docs: "https://dash.cloudflare.com/profile/api-tokens",
		passthrough: true,
		note: "Account id and gateway id are path segments: /v1/{account_id}/{gateway_id}/{provider}.",
		models: [
			{ id: "openai/gpt-4o", name: "GPT-4o", contextWindow: 128_000, maxOutput: 16_384, pricing: { input: 2.5, output: 10 } },
			{ id: "anthropic/claude-sonnet-4", name: "Claude Sonnet 4", contextWindow: 200_000, maxOutput: 64_000, pricing: { input: 3, output: 15 }, thinking: "anthropic" },
		],
	},
	{
		id: "together",
		label: "Together AI",
		api: "openai-completions",
		baseUrl: "https://api.together.xyz/v1",
		auth: "bearer",
		env: ["TOGETHER_API_KEY"],
		docs: "https://api.together.ai/settings/api-keys",
		models: [
			{ id: "meta-llama/Llama-3.3-70B-Instruct-Turbo", name: "Llama 3.3 70B Turbo", contextWindow: 131_072, maxOutput: 8_192, pricing: { input: 0.88, output: 0.88 } },
			{ id: "Qwen/Qwen2.5-Coder-32B-Instruct", name: "Qwen2.5 Coder 32B", contextWindow: 32_768, maxOutput: 8_192, pricing: { input: 0.8, output: 0.8 } },
		],
	},
	{
		id: "fireworks",
		label: "Fireworks AI",
		api: "openai-completions",
		baseUrl: "https://api.fireworks.ai/inference/v1",
		auth: "bearer",
		env: ["FIREWORKS_API_KEY"],
		docs: "https://fireworks.ai/account/api-keys",
		models: [
			{ id: "accounts/fireworks/models/llama-v3p3-70b-instruct", name: "Llama 3.3 70B", contextWindow: 131_072, maxOutput: 16_384, pricing: { input: 0.9, output: 0.9 } },
			{ id: "accounts/fireworks/models/deepseek-v3", name: "DeepSeek V3", contextWindow: 131_072, maxOutput: 16_384, pricing: { input: 0.9, output: 0.9 } },
		],
	},
	{
		id: "groq",
		label: "Groq",
		api: "openai-completions",
		baseUrl: "https://api.groq.com/openai/v1",
		auth: "bearer",
		env: ["GROQ_API_KEY"],
		docs: "https://console.groq.com/keys",
		models: [
			{ id: "llama-3.3-70b-versatile", name: "Llama 3.3 70B Versatile", contextWindow: 131_072, maxOutput: 32_768, pricing: { input: 0.59, output: 0.79 } },
			{ id: "qwen-2.5-coder-32b", name: "Qwen2.5 Coder 32B", contextWindow: 32_768, maxOutput: 8_192, pricing: { input: 0.29, output: 0.39 } },
		],
	},
	{
		id: "cerebras",
		label: "Cerebras",
		api: "openai-completions",
		baseUrl: "https://api.cerebras.ai/v1",
		auth: "bearer",
		env: ["CEREBRAS_API_KEY"],
		docs: "https://cloud.cerebras.ai/",
		models: [
			{ id: "llama3.1-70b", name: "Llama 3.1 70B", contextWindow: 131_072, maxOutput: 8_192, pricing: { input: 0.6, output: 0.6 } },
			{ id: "llama3.1-8b", name: "Llama 3.1 8B", contextWindow: 131_072, maxOutput: 8_192, pricing: { input: 0.1, output: 0.1 } },
		],
	},
	{
		id: "baseten",
		label: "Baseten",
		api: "openai-completions",
		baseUrl: "https://inference.baseten.co/v1",
		auth: "bearer",
		env: ["BASETEN_API_KEY"],
		docs: "https://app.baseten.co/settings/api_keys",
		models: [
			{ id: "deepseek-ai/DeepSeek-V3-0324", name: "DeepSeek V3 0324", contextWindow: 163_840, maxOutput: 16_384, pricing: { input: 0.6, output: 2.2 } },
			{ id: "moonshotai/Kimi-K2-Instruct", name: "Kimi K2 Instruct", contextWindow: 131_072, maxOutput: 16_384, pricing: { input: 0.6, output: 2.5 } },
		],
	},
	{
		id: "nvidia",
		label: "NVIDIA NIM",
		api: "openai-completions",
		baseUrl: "https://integrate.api.nvidia.com/v1",
		auth: "bearer",
		env: ["NVIDIA_API_KEY"],
		docs: "https://build.nvidia.com/",
		models: [
			{ id: "meta/llama-3.3-70b-instruct", name: "Llama 3.3 70B Instruct", contextWindow: 131_072, maxOutput: 8_192, pricing: { input: 0.9, output: 0.9 } },
			{ id: "qwen/qwen2.5-coder-32b-instruct", name: "Qwen2.5 Coder 32B", contextWindow: 32_768, maxOutput: 8_192, pricing: { input: 0.9, output: 0.9 } },
		],
	},
	{
		id: "huggingface",
		label: "Hugging Face Router",
		api: "openai-completions",
		baseUrl: "https://router.huggingface.co/v1",
		auth: "bearer",
		env: ["HF_TOKEN"],
		docs: "https://huggingface.co/settings/tokens",
		passthrough: true,
		models: [
			{ id: "openai/gpt-oss-120b", name: "GPT-OSS 120B", contextWindow: 131_072, maxOutput: 32_768, pricing: { input: 0.15, output: 0.6 }, thinking: "openai" },
			{ id: "deepseek-ai/DeepSeek-V3.1", name: "DeepSeek V3.1", contextWindow: 131_072, maxOutput: 16_384, pricing: { input: 0.3, output: 1.2 }, thinking: "openai" },
		],
	},
	{
		id: "novita",
		label: "Novita AI",
		api: "openai-completions",
		baseUrl: "https://api.novita.ai/v3/openai",
		auth: "bearer",
		env: ["NOVITA_API_KEY"],
		docs: "https://novita.ai/settings/key-management",
		models: [
			{ id: "deepseek/deepseek-v3", name: "DeepSeek V3", contextWindow: 131_072, maxOutput: 16_384, pricing: { input: 0.27, output: 1.1 } },
			{ id: "meta-llama/llama-3.3-70b-instruct", name: "Llama 3.3 70B Instruct", contextWindow: 131_072, maxOutput: 8_192, pricing: { input: 0.39, output: 0.39 } },
		],
	},
	{
		id: "github-models",
		label: "GitHub Models",
		api: "openai-completions",
		baseUrl: "https://models.github.ai/inference",
		auth: "bearer",
		env: ["GITHUB_TOKEN"],
		docs: "https://github.com/settings/tokens",
		note: "Free with per-model rate limits for GitHub accounts; usage is billed to GitHub, not to you.",
		models: [
			{ id: "openai/gpt-4.1", name: "GPT-4.1", contextWindow: 1_047_576, maxOutput: 32_768, pricing: { input: 0, output: 0 } },
			{ id: "deepseek/DeepSeek-V3-0324", name: "DeepSeek V3 0324", contextWindow: 131_072, maxOutput: 8_192, pricing: { input: 0, output: 0 } },
		],
	},

	// -----------------------------------------------------------------------
	// Local servers (no credentials)
	// -----------------------------------------------------------------------

	{
		id: "ollama",
		label: "Ollama",
		api: "openai-completions",
		baseUrl: "http://localhost:11434/v1",
		auth: "none",
		baseUrlEnv: "OLLAMA_HOST",
		models: [
			{ id: "llama3.1", name: "Llama 3.1", contextWindow: 131_072, maxOutput: 8_192, pricing: { input: 0, output: 0 } },
			{ id: "qwen2.5-coder:7b", name: "Qwen2.5 Coder 7B", contextWindow: 32_768, maxOutput: 8_192, pricing: { input: 0, output: 0 } },
		],
	},
	{
		id: "lmstudio",
		label: "LM Studio",
		api: "openai-completions",
		baseUrl: "http://localhost:1234/v1",
		auth: "none",
		baseUrlEnv: "LMSTUDIO_BASE_URL",
		models: [
			{ id: "qwen2.5-coder-7b-instruct", name: "Qwen2.5 Coder 7B", contextWindow: 32_768, maxOutput: 8_192, pricing: { input: 0, output: 0 } },
		],
	},
	{
		id: "vllm",
		label: "vLLM",
		api: "openai-completions",
		baseUrl: "http://localhost:8000/v1",
		auth: "none",
		baseUrlEnv: "VLLM_BASE_URL",
		passthrough: true,
		models: [
			{ id: "meta-llama/Llama-3.3-70B-Instruct", name: "Llama 3.3 70B", contextWindow: 131_072, maxOutput: 8_192, pricing: { input: 0, output: 0 } },
			{ id: "Qwen/Qwen3-Coder-30B-A3B-Instruct", name: "Qwen3 Coder 30B", contextWindow: 262_144, maxOutput: 32_768, pricing: { input: 0, output: 0 } },
		],
	},
	{
		id: "llama-cpp",
		label: "llama.cpp",
		api: "openai-completions",
		baseUrl: "http://localhost:8080/v1",
		auth: "none",
		baseUrlEnv: "LLAMACPP_BASE_URL",
		passthrough: true,
		models: [
			{ id: "local-model", name: "Local model", contextWindow: 32_768, maxOutput: 8_192, pricing: { input: 0, output: 0 } },
		],
	},
];
