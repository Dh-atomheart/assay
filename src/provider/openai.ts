/**
 * OpenAI Chat Completions adapter.
 *
 * The same wire shape covers OpenAI, DeepSeek, Moonshot, Groq, Ollama, and
 * most proxies. Tool calls are tracked by their `index` because arguments
 * arrive as JSON fragments, and usage is requested explicitly so endpoints
 * that only report it on a final chunk still produce a token count.
 */

import type {
	AssistantMessage,
	ModelRequest,
	ModelSpec,
	StopReason,
	StreamEvent,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "../core/types.ts";
import { compatOf, modelsFor, type Compat, type ProviderDefinition } from "./definition.ts";
import { httpErrorFromResponse, isAbortError, withRetry } from "./retry.ts";
import { buildTransport, joinUrl } from "./transport.ts";
import { supportsVision } from "./vision.ts";
import { parseSSE } from "./sse.ts";
import {
	isRecord,
	mergeHeaders,
	parseToolArguments,
	readNumber,
	readRecord,
	readString,
	renderSystem,
	type Provider,
	type ProviderConfig,
	type WireRecord,
} from "./types.ts";

// Pricing is approximate USD per million tokens for the public endpoints;
// self-hosted and regional pricing differs. Verify before relying on cost output.
export const OPENAI_MODELS: ModelSpec[] = [
	{ id: "gpt-4o", provider: "openai", name: "GPT-4o", contextWindow: 128_000, maxOutput: 16_384, pricing: { input: 2.5, output: 10, cacheRead: 1.25 }, thinking: "none" },
	{ id: "gpt-4o-mini", provider: "openai", name: "GPT-4o mini", contextWindow: 128_000, maxOutput: 16_384, pricing: { input: 0.15, output: 0.6, cacheRead: 0.075 }, thinking: "none" },
	{ id: "gpt-4.1", provider: "openai", name: "GPT-4.1", contextWindow: 1_047_576, maxOutput: 32_768, pricing: { input: 2, output: 8, cacheRead: 0.5 }, thinking: "none" },
	{ id: "o3", provider: "openai", name: "o3", contextWindow: 200_000, maxOutput: 100_000, pricing: { input: 2, output: 8, cacheRead: 0.5 }, thinking: "openai" },
	{ id: "deepseek-chat", provider: "openai", name: "DeepSeek Chat", contextWindow: 131_072, maxOutput: 8_192, pricing: { input: 0.27, output: 1.1, cacheRead: 0.07 }, thinking: "none" },
	{ id: "deepseek-reasoner", provider: "openai", name: "DeepSeek Reasoner", contextWindow: 131_072, maxOutput: 65_536, pricing: { input: 0.55, output: 2.19, cacheRead: 0.14 }, thinking: "none" },
	{ id: "llama-3.3-70b-versatile", provider: "openai", name: "Llama 3.3 70B (Groq)", contextWindow: 131_072, maxOutput: 32_768, pricing: { input: 0.59, output: 0.79 }, thinking: "none" },
	{ id: "llama3.1", provider: "openai", name: "Llama 3.1 (Ollama)", contextWindow: 131_072, maxOutput: 8_192, pricing: { input: 0, output: 0 }, thinking: "none" },
];

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const RETRIES = 3;

interface OpenAITransport {
	fetchImpl: typeof fetch;
	url: string;
	headers: Record<string, string>;
	missingKey?: string;
}

interface ToolCallState {
	id: string;
	name: string;
	json: string;
	ended: boolean;
}

/**
 * The built-in OpenAI definition, kept so `createOpenAIProvider()` still works
 * for callers that just want "an OpenAI provider" without a catalog entry.
 */
function legacyDefinition(): ProviderDefinition {
	return {
		id: "openai",
		label: "OpenAI",
		api: "openai-completions",
		baseUrl: DEFAULT_BASE_URL,
		auth: "bearer",
		env: ["OPENAI_API_KEY"],
		baseUrlEnv: "OPENAI_BASE_URL",
		models: OPENAI_MODELS.map((model) => ({
			id: model.id,
			name: model.name,
			contextWindow: model.contextWindow,
			maxOutput: model.maxOutput,
			pricing: model.pricing,
			thinking: model.thinking === "openai" ? "openai" : "none",
		})),
	};
}

/** Create an OpenAI-compatible provider; credentials come from config or `OPENAI_API_KEY`. */
export function createOpenAIProvider(config: ProviderConfig = {}): Provider {
	return createOpenAIAdapter(legacyDefinition(), config);
}

/**
 * Definition-driven adapter: base URL, credential and quirks all come from the
 * catalog entry, so twenty OpenAI-shaped vendors share this one file.
 */
export function createOpenAIAdapter(definition: ProviderDefinition, config: ProviderConfig = {}): Provider {
	const resolved = buildTransport(definition, config);
	const compat = compatOf(definition);
	const transport: OpenAITransport = {
		fetchImpl: config.fetch ?? fetch,
		url: resolved.baseUrl.endsWith("/chat/completions")
			? resolved.baseUrl
			: joinUrl(resolved.baseUrl, "chat/completions"),
		headers: resolved.headers,
		// A caller that injects fetch owns the credential problem (tests, proxies).
		missingKey: config.fetch ? undefined : resolved.missingKey,
	};

	return {
		id: definition.id,
		label: definition.label,
		models: modelsFor(definition),
		async stream(request) {
			return { events: runOpenAI(request, transport, compat) };
		},
	};
}

async function* runOpenAI(
	request: ModelRequest,
	transport: OpenAITransport,
	compat: Required<Compat>,
): AsyncGenerator<StreamEvent> {
	yield { type: "start" };
	if (transport.missingKey) {
		yield { type: "done", stopReason: "error", errorMessage: `No API key for this provider: set ${transport.missingKey}.` };
		return;
	}
	try {
		const response = await withRetry(
			async () => {
				const res = await transport.fetchImpl(transport.url, {
					method: "POST",
					headers: transport.headers,
					body: JSON.stringify(buildRequestBody(request, compat)),
					signal: request.signal,
				});
				if (!res.ok) throw await httpErrorFromResponse(res, "OpenAI-compatible");
				return res;
			},
			{ retries: RETRIES, signal: request.signal },
		);

		if (!response.body) throw new Error("OpenAI-compatible response had no body");
		yield* parseOpenAIStream(response.body, request.signal);
	} catch (error) {
		yield doneEvent(error, request.signal);
	}
}

async function* parseOpenAIStream(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal | undefined,
): AsyncGenerator<StreamEvent> {
	const calls = new Map<number, ToolCallState>();
	let active: number | undefined;
	let finishReason: string | undefined;
	let sawTool = false;

	for await (const message of parseSSE(body)) {
		if (signal?.aborted) {
			yield { type: "done", stopReason: "aborted" };
			return;
		}
		if (message.data === "[DONE]") break;

		const payload = parsePayload(message.data);
		if (!payload) continue;
		const streamError = readRecord(payload, "error");
		if (streamError) {
			yield {
				type: "done",
				stopReason: "error",
				errorMessage: readString(streamError, "message") ?? "OpenAI-compatible stream error",
			};
			return;
		}

		const choice = firstChoice(payload);
		const delta = readRecord(choice, "delta");
		if (delta) {
			const content = readString(delta, "content");
			if (content) yield { type: "text_delta", text: content };

			// DeepSeek uses `reasoning_content`; other compatible endpoints use `reasoning`.
			const reasoning = readString(delta, "reasoning_content") ?? readString(delta, "reasoning");
			if (reasoning) yield { type: "thinking_delta", text: reasoning };

			const toolCalls = delta.tool_calls;
			if (Array.isArray(toolCalls)) {
				for (const raw of toolCalls) {
					if (!isRecord(raw)) continue;
					const index = readNumber(raw, "index") ?? 0;
					const fn = readRecord(raw, "function");
					const argsDelta = readString(fn, "arguments") ?? "";
					let call = calls.get(index);

					if (!call) {
						if (active !== undefined) {
							const previous = calls.get(active);
							if (previous && !previous.ended) {
								previous.ended = true;
								yield { type: "tool_call_end", id: previous.id, ...parseToolArguments(previous.json) };
							}
						}
						call = {
							id: readString(raw, "id") ?? `call_${index}`,
							name: readString(fn, "name") ?? "",
							json: "",
							ended: false,
						};
						calls.set(index, call);
						active = index;
						sawTool = true;
						yield { type: "tool_call_start", id: call.id, name: call.name };
					}

					if (!call.ended && argsDelta) {
						call.json += argsDelta;
						yield { type: "tool_call_delta", id: call.id, argumentsDelta: argsDelta };
					}
				}
			}
		}

		const reason = readString(choice, "finish_reason");
		if (reason) finishReason = reason;
		const usage = readRecord(payload, "usage");
		if (usage) yield usageEvent(usage);
	}

	for (const call of calls.values()) {
		if (call.ended) continue;
		call.ended = true;
		yield { type: "tool_call_end", id: call.id, ...parseToolArguments(call.json) };
	}
	yield { type: "done", stopReason: mapStopReason(finishReason, sawTool) };
}

function buildRequestBody(request: ModelRequest, compat: Required<Compat>): WireRecord {
	// Reasoning models reject `max_tokens` and non-default sampling parameters on
	// OpenAI, but most compatible endpoints only understand the plain fields —
	// hence the compat switch instead of a model-name heuristic.
	const reasoningModel = request.model.thinking === "openai";
	const body: WireRecord = {
		model: request.model.id,
		messages: toOpenAIMessages(request, compat),
		stream: true,
		[compat.maxTokensField === "max_completion_tokens" || reasoningModel ? "max_completion_tokens" : "max_tokens"]:
			request.maxTokens,
	};

	if (compat.streamUsage) body.stream_options = { include_usage: true };
	if (compat.store) body.store = false;
	if (request.temperature !== undefined && compat.temperature && !reasoningModel) body.temperature = request.temperature;
	if (request.thinking && reasoningModel && compat.reasoningEffort) body.reasoning_effort = "medium";
	if (request.tools.length > 0) {
		body.tools = request.tools.map((tool) => ({
			type: "function",
			function: { name: tool.name, description: tool.description, parameters: tool.parameters },
		}));
		body.tool_choice = "auto";
		if (compat.parallelToolCalls) body.parallel_tool_calls = true;
	}
	return body;
}

function toOpenAIMessages(request: ModelRequest, compat: Required<Compat>): WireRecord[] {
	const messages: WireRecord[] = [];
	const vision = supportsVision(request.model);
	const system = renderSystem(request.system);
	// Newer OpenAI reasoning models want `developer`; every other compatible
	// endpoint still expects `system` and may reject the newer role.
	if (system) messages.push({ role: compat.developerRole ? "developer" : "system", content: system });

	for (const message of request.messages) {
		switch (message.role) {
			case "system":
				// The request's system slot already carries the rendered sections.
				break;
			case "user": {
				const content = userContent(message, vision);
				// An empty turn (for example a cancelled stream) is not valid wire input.
				if (content.length > 0) messages.push({ role: "user", content });
				break;
			}
			case "assistant": {
				const content = assistantMessage(message);
				if (content) messages.push(content);
				break;
			}
			case "tool": {
				messages.push({ role: "tool", tool_call_id: message.toolCallId, content: toolContent(message) });
				// Chat Completions tool messages are text-only. Vision models
				// can still see the bytes when they arrive as a user turn.
				const images = message.content.filter((block) => block.type === "image");
				if (images.length > 0 && vision) {
					messages.push({
						role: "user",
						content: [
							{ type: "text", text: `Images returned by ${message.toolName}:` },
							...images.map((block) => ({
								type: "image_url",
								image_url: { url: `data:${block.mimeType};base64,${block.data}` },
							})),
						],
					});
				}
				break;
			}
		}
	}
	return messages;
}

function userContent(message: UserMessage, vision: boolean): string | WireRecord[] {
	if (!vision) {
		return message.content
			.map((block) => (block.type === "text" ? block.text : `[image omitted: ${block.mimeType}]`))
			.join("\n");
	}
	if (message.content.every((block) => block.type === "text")) {
		return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
	}
	return message.content.map((block) =>
		block.type === "text"
			? { type: "text", text: block.text }
			: { type: "image_url", image_url: { url: `data:${block.mimeType};base64,${block.data}` } },
	);
}

function assistantMessage(message: AssistantMessage): WireRecord | undefined {
	const text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
	const toolCalls = message.content
		.filter((block) => block.type === "toolCall")
		.map((call) => ({
			id: call.id,
			type: "function",
			function: { name: call.name, arguments: JSON.stringify(call.arguments) },
		}));
	if (text.length === 0 && toolCalls.length === 0) return undefined;
	return {
		role: "assistant",
		content: text.length > 0 ? text : null,
		...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
	};
}

function toolContent(message: ToolResultMessage): string {
	return message.content
		.map((block) => (block.type === "text" ? block.text : `[image omitted: ${block.mimeType}]`))
		.join("\n");
}

function usageEvent(usage: WireRecord): StreamEvent {
	const partial: Partial<Usage> = {};
	const input = readNumber(usage, "prompt_tokens");
	const output = readNumber(usage, "completion_tokens");
	const details = readRecord(usage, "prompt_tokens_details");
	const cacheRead =
		readNumber(details, "cached_tokens") ?? readNumber(usage, "prompt_cache_hit_tokens");

	// OpenAI counts cached prompt tokens inside prompt_tokens. Store the
	// uncached remainder so cost = input*rate + cacheRead*cacheRate does not
	// bill the same token twice.
	if (input !== undefined) partial.input = cacheRead === undefined ? input : Math.max(0, input - cacheRead);
	if (output !== undefined) partial.output = output;
	if (cacheRead !== undefined) partial.cacheRead = cacheRead;
	return { type: "usage", usage: partial };
}

function mapStopReason(reason: string | undefined, sawTool: boolean): StopReason {
	switch (reason) {
		case "length":
			return "length";
		case "tool_calls":
		case "function_call":
			return "toolUse";
		default:
			return sawTool ? "toolUse" : "stop";
	}
}

function firstChoice(payload: WireRecord): WireRecord | undefined {
	const choices = payload.choices;
	if (!Array.isArray(choices)) return undefined;
	const first = choices[0];
	return isRecord(first) ? first : undefined;
}

function parsePayload(data: string): WireRecord | undefined {
	if (!data || data === "[DONE]") return undefined;
	try {
		const parsed: unknown = JSON.parse(data);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function doneEvent(error: unknown, signal: AbortSignal | undefined): StreamEvent {
	if (signal?.aborted || isAbortError(error)) return { type: "done", stopReason: "aborted" };
	return {
		type: "done",
		stopReason: "error",
		errorMessage: error instanceof Error ? error.message : String(error),
	};
}
