/**
 * Provider definitions.
 *
 * A provider is data: an id, a wire API, a base URL, an environment variable,
 * and a model list. The adapter that speaks the wire format is chosen by `api`,
 * which is why twenty providers cost one adapter instead of twenty.
 *
 * This is the layer pi gets right and most agents get wrong: the vendor list
 * changes weekly, the protocols change yearly. Keep the volatile part in data.
 */

import type { ModelSpec } from "../core/types.ts";

/** Wire protocols assay can speak. One adapter per value. */
export type ApiKind = "anthropic-messages" | "openai-completions" | "openai-responses" | "google-generative-ai";

/** How the credential travels. */
export type AuthScheme = "bearer" | "x-api-key" | "api-key" | "none";

export interface ModelPricing {
	/** USD per million input tokens. */
	input: number;
	/** USD per million output tokens. */
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
}

export interface ProviderModel {
	id: string;
	/** Per-model protocol override; defaults to the provider's `api`. */
	api?: ApiKind;
	/** Per-model base URL override; defaults to the provider's `baseUrl`. */
	baseUrl?: string;
	/** Per-model credential header, for gateways that mix protocols. */
	auth?: AuthScheme;
	name?: string;
	contextWindow: number;
	maxOutput: number;
	pricing?: ModelPricing;
	thinking?: "anthropic" | "openai" | "none";
	/** Hide from `assay models` unless `--all`; still callable by id. */
	hidden?: boolean;
}

/**
 * Quirks of one OpenAI-shaped endpoint. Everything defaults to the modern
 * OpenAI behaviour; older or stricter proxies override what they reject.
 */
export interface Compat {
	/** Send `store: false`. OpenAI accepts it; several proxies reject unknown fields. */
	store?: boolean;
	/** Use `developer` instead of `system` (o-series and newer). */
	developerRole?: boolean;
	/** Field that carries the output cap. */
	maxTokensField?: "max_tokens" | "max_completion_tokens";
	/** Ask for usage on the final stream chunk (`stream_options`). */
	streamUsage?: boolean;
	/** Send `parallel_tool_calls`. */
	parallelToolCalls?: boolean;
	/** Send `reasoning_effort` for thinking models. */
	reasoningEffort?: boolean;
	/** Send `temperature`. Some reasoning endpoints reject it. */
	temperature?: boolean;
}

export interface ProviderDefinition {
	id: string;
	label: string;
	api: ApiKind;
	baseUrl: string;
	auth: AuthScheme;
	/** Environment variables checked in order; the first non-empty wins. */
	env?: string[];
	/** Environment variable that overrides `baseUrl` (e.g. OPENAI_BASE_URL). */
	baseUrlEnv?: string;
	/** Extra headers every request needs. */
	headers?: Record<string, string>;
	models: ProviderModel[];
	compat?: Compat;
	/** Gateways serve arbitrary model ids; unknown ids still work. */
	passthrough?: boolean;
	/** Where to get a key, shown by `assay providers`. */
	docs?: string;
	/** Shown in `assay providers` when the provider needs something unusual. */
	note?: string;
	/** Header that must carry a per-conversation id (OpenCode routers). */
	sessionHeader?: string;
}

/** Default OpenAI-shaped compat. Providers override only what differs. */
export const DEFAULT_COMPAT: Required<Compat> = {
	store: true,
	developerRole: false,
	maxTokensField: "max_tokens",
	streamUsage: true,
	parallelToolCalls: true,
	reasoningEffort: true,
	temperature: true,
};

export function compatOf(definition: ProviderDefinition): Required<Compat> {
	return { ...DEFAULT_COMPAT, ...definition.compat };
}

/** The protocol a specific model is served on. */
export function apiForModel(definition: ProviderDefinition, model: ProviderModel): ApiKind {
	return model.api ?? definition.api;
}

/** The base URL a specific model is served at. */
export function baseUrlForModel(definition: ProviderDefinition, model: ProviderModel): string {
	return model.baseUrl ?? definition.baseUrl;
}

/** Turn a definition's models into the runtime shape, filling `provider`. */
export function modelsFor(definition: ProviderDefinition): ModelSpec[] {
	return definition.models.map((model) => ({
		id: model.id,
		provider: definition.id,
		name: model.name ?? model.id,
		contextWindow: model.contextWindow,
		maxOutput: model.maxOutput,
		pricing: model.pricing,
		thinking: model.thinking ?? "none",
	}));
}
