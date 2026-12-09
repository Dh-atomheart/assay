/**
 * Provider registry.
 *
 * Three layers, in order:
 *   1. the catalog (`catalog.ts`) — one entry per vendor, pure data;
 *   2. an adapter per wire API — four files cover every vendor;
 *   3. this file — resolves ids and aliases, and dispatches each request to the
 *      adapter that speaks that model's protocol.
 *
 * Nothing here reads credentials for a provider the user is not using: a
 * provider is constructed on demand, from its definition.
 */

import { randomUUID } from "node:crypto";
import type { ModelSpec } from "../core/types.ts";
import { apiForModel, baseUrlForModel, modelsFor, type ApiKind, type ProviderDefinition } from "./definition.ts";
import { PROVIDER_DEFINITIONS } from "./catalog.ts";
import { createAnthropicAdapter } from "./anthropic.ts";
import { createGoogleProvider } from "./google.ts";
import { createOpenAIAdapter } from "./openai.ts";
import { createResponsesProvider } from "./openai-responses.ts";
import type { Provider, ProviderConfig } from "./types.ts";
import { resolveApiKey } from "./transport.ts";

// ---------------------------------------------------------------------------
// Catalog lookup
// ---------------------------------------------------------------------------

const byId = new Map<string, ProviderDefinition>();
for (const definition of PROVIDER_DEFINITIONS) {
	if (byId.has(definition.id)) throw new Error(`Duplicate provider id in catalog: ${definition.id}`);
	byId.set(definition.id, definition);
}

/** Short names users type instead of the full provider id. */
const PROVIDER_ALIASES: Record<string, string> = {
	claude: "anthropic",
	gpt: "openai",
	gemini: "google",
	googleai: "google",
	grok: "xai",
	moonshotai: "moonshot",
	kimi: "moonshot",
	glm: "zhipu",
	qwen: "dashscope",
	doubao: "ark",
	volces: "ark",
	openai_compatible: "openai",
	"openai-compatible": "openai",
	ocg: "opencode-go",
	"opencode": "opencode-go",
	local: "ollama",
};

/** Model nicknames. Resolved after provider aliases, so both can be short. */
const MODEL_ALIASES: Record<string, string> = {
	sonnet: "claude-sonnet-4-5",
	opus: "claude-opus-4-1",
	haiku: "claude-haiku-4-5",
	"sonnet-4-5": "claude-sonnet-4-5",
	gpt4o: "gpt-4o",
	"gpt4o-mini": "gpt-4o-mini",
	deepseek: "deepseek-chat",
	gemini: "gemini-2.5-pro",
	"gemini-flash": "gemini-2.5-flash",
};

const registered = new Map<string, Provider>();

export function listProviderDefinitions(): ProviderDefinition[] {
	return [...byId.values()];
}

export function findDefinition(id: string): ProviderDefinition | undefined {
	return byId.get(id) ?? byId.get(PROVIDER_ALIASES[id] ?? "");
}

/** Model ids are only unique inside a provider; keep the first definition. */
function findModelDefinition(modelId: string): { definition: ProviderDefinition; model: ModelSpec } | undefined {
	for (const definition of byId.values()) {
		const model = modelsFor(definition).find((candidate) => candidate.id === modelId);
		if (model) return { definition, model };
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

type AdapterFactory = (definition: ProviderDefinition, config: ProviderConfig) => Provider;

const ADAPTERS: Record<ApiKind, AdapterFactory> = {
	"anthropic-messages": createAnthropicAdapter,
	"openai-completions": createOpenAIAdapter,
	"openai-responses": createResponsesProvider,
	"google-generative-ai": createGoogleProvider,
};

/**
 * One Provider per vendor, fanning out to the adapter that speaks each model's
 * protocol. This is what lets `openai` serve both `gpt-4.1` (chat completions)
 * and `gpt-5` (responses) without two provider entries.
 */
function createFromDefinition(definition: ProviderDefinition, config: ProviderConfig = {}): Provider {
	const models = modelsFor(definition);
	// A provider can span protocols *and* base URLs: OpenCode Go serves Claude on
	// /anthropic and everything else on /openai/v1. Route per model, cache per pair.
	const routes = new Map(
		definition.models.map(
			(model) =>
				[
					model.id,
					{
						api: apiForModel(definition, model),
						baseUrl: baseUrlForModel(definition, model),
						auth: model.auth ?? definition.auth,
					},
				] as const,
		),
	);
	const adapters = new Map<string, Provider>();
	const adapterConfig: ProviderConfig = { ...config, sessionId: config?.sessionId ?? randomUUID() };

	const adapterFor = (api: ApiKind, baseUrl: string, auth: ProviderDefinition["auth"]): Provider => {
		const key = `${api}|${baseUrl}|${auth}`;
		let adapter = adapters.get(key);
		if (!adapter) {
			adapter = ADAPTERS[api]({ ...definition, baseUrl, auth }, { ...adapterConfig, auth });
			adapters.set(key, adapter);
		}
		return adapter;
	};

	return {
		id: definition.id,
		label: definition.label,
		models,
		stream(request) {
			const route = routes.get(request.model.id);
			return adapterFor(
				route?.api ?? definition.api,
				route?.baseUrl ?? definition.baseUrl,
				route?.auth ?? definition.auth,
			).stream(request);
		},
	};
}

function definhitionsModelApis(definition: ProviderDefinition): Array<[string, ApiKind]> {
	return definition.models.map((model) => [model.id, apiForModel(definition, model)]);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Register a hand-built provider so it participates in lookup and listing. */
export function registerProvider(provider: Provider): void {
	registered.set(provider.id, provider);
}

export function createProvider(id: string, config?: ProviderConfig): Provider {
	const direct = registered.get(id);
	if (direct) return direct;

	const definition = findDefinition(id);
	if (!definition) {
		throw new Error(`Unknown provider "${id}". Available: ${[...byId.keys()].join(", ")}`);
	}
	const existing = registered.get(definition.id);
	if (existing) return existing;
	return createFromDefinition(definition, config);
}

/** Built-in providers plus anything registered, without duplicates. */
export function listProviders(): Provider[] {
	const result = new Map<string, Provider>();
	for (const [id, provider] of registered) result.set(id, provider);
	for (const definition of byId.values()) {
		if (!result.has(definition.id)) result.set(definition.id, createFromDefinition(definition));
	}
	return [...result.values()];
}

export interface ListModelsOptions {
	/** Include models marked hidden in the catalog. */
	all?: boolean;
}

export function listModels(providerId?: string, options: ListModelsOptions = {}): ModelSpec[] {
	const definitions = providerId
		? [findDefinition(providerId)].filter((definition): definition is ProviderDefinition => definition !== undefined)
		: [...byId.values()];

	const catalogModels = definitions.flatMap((definition) =>
		definition.models
			.filter((model) => options.all || !model.hidden)
			.map((model) => ({
				id: model.id,
				provider: definition.id,
				name: model.name ?? model.id,
				contextWindow: model.contextWindow,
				maxOutput: model.maxOutput,
				pricing: model.pricing,
				thinking: model.thinking ?? "none" as const,
			})),
	);

	// Hand-registered providers are first-class: they appear in listings too.
	const extra = [...registered.values()]
		.filter((provider) => !byId.has(provider.id))
		.filter((provider) => !providerId || provider.id === providerId)
		.flatMap((provider) => provider.models);
	return [...catalogModels, ...extra];
}

/** The first provider that actually has a key, in catalog order. */
function defaultProviderId(): string {
	for (const definition of byId.values()) {
		if (resolveApiKey(definition, {}).apiKey) return definition.id;
	}
	return byId.keys().next().value ?? "anthropic";
}

/**
 * Resolve a model reference.
 *
 * Accepts `provider:model`, a bare model id, a nickname (`sonnet`), an empty
 * value (then `ASSAY_MODEL`, then the first configured provider), and any model
 * inside a gateway (`openrouter:vendor/model`), which the catalog cannot list.
 */
export function resolveModel(spec?: string): { provider: Provider; model: ModelSpec } {
	const requested = (spec ?? process.env.ASSAY_MODEL ?? "").trim();
	const envProvider = process.env.ASSAY_PROVIDER?.trim();

	if (!requested) {
		const id = envProvider ? (findDefinition(envProvider)?.id ?? envProvider) : defaultProviderId();
		const provider = createProvider(id);
		const model = listModels(id)[0];
		if (!model) throw new Error(`Provider "${id}" has no models`);
		return { provider, model };
	}

	const colon = requested.indexOf(":");
	if (colon > 0) {
		const providerId = requested.slice(0, colon).trim();
		const modelId = requested.slice(colon + 1).trim();
		const provider = createProvider(providerId);
		const definition = findDefinition(providerId);
		const known = provider.models.find((model) => model.id === modelId);
		if (known) return { provider, model: known };
		// Gateways serve ids the catalog cannot know. Synthesize sensible limits.
		if (definition?.passthrough || !definition) {
			return { provider, model: syntheticModel(provider, modelId) };
		}
		throw new Error(`Unknown model "${modelId}" for provider "${providerId}". Run "assay models ${providerId}".`);
	}

	const modelId = MODEL_ALIASES[requested] ?? requested;
	const found = envProvider
		? (() => {
				const provider = createProvider(envProvider);
				const model = provider.models.find((candidate) => candidate.id === modelId);
				return model ? { provider, model } : undefined;
			})()
		: undefined;

	if (found) return found;

	const match = findModelDefinition(modelId);
	if (match) return { provider: createProvider(match.definition.id), model: match.model };

	throw new Error(`Unknown model "${requested}". Run "assay models" to see what is available.`);
}

function syntheticModel(provider: Provider, id: string): ModelSpec {
	return {
		id,
		provider: provider.id,
		name: id,
		contextWindow: 128_000,
		maxOutput: 16_384,
		thinking: "none",
	};
}

export interface ProviderStatus {
	id: string;
	label: string;
	api: ApiKind;
	configured: boolean;
	keySource?: string;
	missingKey?: string;
	models: number;
	docs?: string;
	note?: string;
}

/** What `assay providers` prints: who is usable right now, and why. */
export function providerStatus(): ProviderStatus[] {
	return [...byId.values()].map((definition) => {
		const key = resolveApiKey(definition, {});
		return {
			id: definition.id,
			label: definition.label,
			api: definition.api,
			configured: key.apiKey !== undefined || definition.auth === "none",
			keySource: key.keySource,
			missingKey: key.missingKey,
			models: definition.models.filter((model) => !model.hidden).length,
			docs: definition.docs,
			note: definition.note,
		};
	});
}

export { PROVIDER_ALIASES, MODEL_ALIASES };
