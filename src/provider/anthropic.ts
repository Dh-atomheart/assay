/**
 * Anthropic Messages API adapter.
 *
 * Streams `POST /v1/messages` with `stream: true` and normalizes content
 * blocks, tool-use input JSON, cache-aware usage, and stop reasons.
 */

import type {
	AssistantBlock,
	ImageBlock,
	ModelRequest,
	ModelSpec,
	StopReason,
	StreamEvent,
	Usage,
	UserBlock,
} from "../core/types.ts";
import { modelsFor, type ProviderDefinition } from "./definition.ts";
import { httpErrorFromResponse, isAbortError, withRetry } from "./retry.ts";
import { buildTransport } from "./transport.ts";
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

// Pricing is approximate USD per million tokens and is here only to make the
// cost estimate useful; consult Anthropic's pricing page before billing anyone.
export const ANTHROPIC_MODELS: ModelSpec[] = [
	{ id: "claude-sonnet-5-5", provider: "anthropic", name: "Claude Sonnet 5.5", contextWindow: 1_000_000, maxOutput: 128_000, pricing: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }, thinking: "anthropic" },
	{ id: "claude-opus-5-5", provider: "anthropic", name: "Claude Opus 5.5", contextWindow: 1_000_000, maxOutput: 128_000, pricing: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, thinking: "anthropic" },
	{ id: "claude-haiku-5-5", provider: "anthropic", name: "Claude Haiku 5.5", contextWindow: 1_000_000, maxOutput: 64_000, pricing: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }, thinking: "anthropic" },
	{ id: "claude-fable-5-1", provider: "anthropic", name: "Claude Fable 5.1", contextWindow: 1_000_000, maxOutput: 128_000, pricing: { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 }, thinking: "anthropic" },
	{ id: "claude-sonnet-4-6", provider: "anthropic", name: "Claude Sonnet 4.6", contextWindow: 1_000_000, maxOutput: 128_000, pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, thinking: "anthropic" },
	{ id: "claude-haiku-4-5", provider: "anthropic", name: "Claude Haiku 4.5", contextWindow: 200_000, maxOutput: 64_000, pricing: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }, thinking: "anthropic" },
	{ id: "claude-sonnet-4-5", provider: "anthropic", name: "Claude Sonnet 4.5", contextWindow: 200_000, maxOutput: 64_000, pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, thinking: "anthropic" },
];

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
const RETRIES = 3;

interface AnthropicTransport {
	fetchImpl: typeof fetch;
	url: string;
	headers: Record<string, string>;
	missingKey?: string;
}

/** The built-in Anthropic definition, for callers that want a provider directly. */
function legacyDefinition(): ProviderDefinition {
	return {
		id: "anthropic",
		label: "Anthropic",
		api: "anthropic-messages",
		baseUrl: DEFAULT_BASE_URL,
		auth: "x-api-key",
		env: ["ANTHROPIC_API_KEY"],
		baseUrlEnv: "ANTHROPIC_BASE_URL",
		models: ANTHROPIC_MODELS.map((model) => ({
			id: model.id,
			name: model.name,
			contextWindow: model.contextWindow,
			maxOutput: model.maxOutput,
			pricing: model.pricing,
			thinking: model.thinking === "anthropic" ? "anthropic" : "none",
		})),
	};
}

/** Create an Anthropic provider; credentials come from config or `ANTHROPIC_API_KEY`. */
export function createAnthropicProvider(config: ProviderConfig = {}): Provider {
	return createAnthropicAdapter(legacyDefinition(), config);
}

/** Definition-driven adapter: any Anthropic-shaped endpoint (Anthropic, MiniMax, proxies). */
export function createAnthropicAdapter(definition: ProviderDefinition, config: ProviderConfig = {}): Provider {
	const resolved = buildTransport(definition, config);
	// Proxies are configured with the API root, the versioned root, or the full path.
	const url = resolved.baseUrl.endsWith("/messages")
		? resolved.baseUrl
		: resolved.baseUrl.endsWith("/v1")
			? `${resolved.baseUrl}/messages`
			: `${resolved.baseUrl}/v1/messages`;

	const transport: AnthropicTransport = {
		fetchImpl: config.fetch ?? fetch,
		url,
		headers: { ...resolved.headers, "anthropic-version": ANTHROPIC_VERSION },
		// A caller that injects fetch owns the credential problem (tests, proxies).
		missingKey: config.fetch ? undefined : resolved.missingKey,
	};

	return {
		id: definition.id,
		label: definition.label,
		models: modelsFor(definition),
		async stream(request) {
			return { events: runAnthropic(request, transport) };
		},
	};
}

async function* runAnthropic(request: ModelRequest, transport: AnthropicTransport): AsyncGenerator<StreamEvent> {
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
					body: JSON.stringify(buildRequestBody(request)),
					signal: request.signal,
				});
				if (!res.ok) throw await httpErrorFromResponse(res, "Anthropic");
				return res;
			},
			{ retries: RETRIES, signal: request.signal },
		);

		if (!response.body) throw new Error("Anthropic response had no body");
		yield* parseAnthropicStream(response.body, request.signal);
	} catch (error) {
		yield doneEvent(error, request.signal);
	}
}

async function* parseAnthropicStream(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal | undefined,
): AsyncGenerator<StreamEvent> {
	const tools = new Map<number, { id: string; name: string; json: string }>();
	let stopReason: StopReason = "stop";
	let sawTool = false;

	for await (const message of parseSSE(body)) {
		if (signal?.aborted) {
			yield { type: "done", stopReason: "aborted" };
			return;
		}
		const payload = parsePayload(message.data);
		if (!payload) continue;

		switch (readString(payload, "type")) {
			case "message_start": {
				const usage = readRecord(readRecord(payload, "message"), "usage");
				if (usage) yield usageEvent(usage);
				break;
			}
			case "content_block_start": {
				const index = readNumber(payload, "index") ?? 0;
				const block = readRecord(payload, "content_block");
				if (readString(block, "type") === "tool_use") {
					const id = readString(block, "id") ?? `toolu_${index}`;
					const name = readString(block, "name") ?? "";
					// Real streams send `{}` and follow with input_json_delta, but some
					// proxies deliver the whole input up front. Forward it as a delta so
					// the loop's buffer sees the arguments either way.
					const initial = JSON.stringify(readRecord(block, "input") ?? {});
					const seeded = initial === "{}" ? "" : initial;
					tools.set(index, { id, name, json: seeded });
					sawTool = true;
					yield { type: "tool_call_start", id, name };
					if (seeded) yield { type: "tool_call_delta", id, argumentsDelta: seeded };
				}
				break;
			}
			case "content_block_delta": {
				const index = readNumber(payload, "index") ?? 0;
				const delta = readRecord(payload, "delta");
				const deltaType = readString(delta, "type");
				if (deltaType === "text_delta") {
					const text = readString(delta, "text");
					if (text) yield { type: "text_delta", text };
				} else if (deltaType === "thinking_delta") {
					const text = readString(delta, "thinking");
					if (text) yield { type: "thinking_delta", text };
				} else if (deltaType === "input_json_delta") {
					const partial = readString(delta, "partial_json") ?? "";
					const tool = tools.get(index);
					if (tool) {
						tool.json += partial;
						yield { type: "tool_call_delta", id: tool.id, argumentsDelta: partial };
					}
				}
				break;
			}
			case "content_block_stop": {
				const index = readNumber(payload, "index") ?? 0;
				const tool = tools.get(index);
				if (tool) {
					tools.delete(index);
					yield endToolEvent(tool);
				}
				break;
			}
			case "message_delta": {
				const reason = readString(readRecord(payload, "delta"), "stop_reason");
				if (reason) stopReason = mapStopReason(reason);
				const usage = readRecord(payload, "usage");
				if (usage) yield usageEvent(usage);
				break;
			}
			case "message_stop":
				yield { type: "done", stopReason: finalStopReason(stopReason, sawTool) };
				return;
			case "error": {
				const error = readRecord(payload, "error");
				const detail = readString(error, "message") ?? "Anthropic stream error";
				yield { type: "done", stopReason: "error", errorMessage: detail };
				return;
			}
			default:
				break;
		}
	}

	for (const tool of tools.values()) yield endToolEvent(tool);
	yield { type: "done", stopReason: finalStopReason(stopReason, sawTool) };
}

function finalStopReason(stopReason: StopReason, sawTool: boolean): StopReason {
	// Some proxies omit `tool_use`; the presence of tool calls is the stronger signal.
	return stopReason === "stop" && sawTool ? "toolUse" : stopReason;
}

function buildRequestBody(request: ModelRequest): WireRecord {
	const thinking = request.thinking ? thinkingParameter(request.model, request.maxTokens) : undefined;
	const body: WireRecord = {
		model: request.model.id,
		max_tokens: request.maxTokens,
		stream: true,
		messages: toAnthropicMessages(request.messages),
	};

	const system = renderSystem(request.system);
	if (system) body.system = system;
	if (request.tools.length > 0) {
		body.tools = request.tools.map((tool) => ({
			name: tool.name,
			description: tool.description,
			input_schema: tool.parameters,
		}));
	}
	if (thinking) body.thinking = thinking;
	// Adaptive thinking owns sampling; sending temperature alongside it is rejected.
	if (request.temperature !== undefined && !thinking) body.temperature = request.temperature;
	return body;
}

function thinkingParameter(model: ModelSpec, maxTokens: number): WireRecord | undefined {
	if (model.thinking !== "anthropic") return undefined;
	if (/(sonnet|haiku|opus)-4-5/.test(model.id)) {
		if (maxTokens <= 1024) return undefined;
		return { type: "enabled", budget_tokens: Math.min(8192, maxTokens - 1) };
	}
	return { type: "adaptive" };
}

function toAnthropicMessages(messages: ModelRequest["messages"]): WireRecord[] {
	const out: WireRecord[] = [];
	let pendingResults: WireRecord[] = [];

	const flushResults = () => {
		if (pendingResults.length === 0) return;
		out.push({ role: "user", content: pendingResults });
		pendingResults = [];
	};

	for (const message of messages) {
		switch (message.role) {
			case "system":
				continue;
			case "tool":
				pendingResults.push({
					type: "tool_result",
					tool_use_id: message.toolCallId,
					content: toolResultContent(message.content),
					...(message.isError ? { is_error: true } : {}),
				});
				continue;
			default:
				break;
		}

		flushResults();
		if (message.role === "user") {
			const content = message.content.map(toUserBlock);
			if (content.length > 0) out.push({ role: "user", content });
		} else {
			const content = message.content.map(toAssistantBlock);
			if (content.length > 0) out.push({ role: "assistant", content });
		}
	}

	flushResults();
	return out;
}

function toUserBlock(block: UserBlock): WireRecord {
	return block.type === "text"
		? { type: "text", text: block.text }
		: { type: "image", source: imageSource(block) };
}

function toAssistantBlock(block: AssistantBlock): WireRecord {
	if (block.type === "text") return { type: "text", text: block.text };
	if (block.type === "thinking") {
		return {
			type: "thinking",
			thinking: block.thinking,
			...(block.signature ? { signature: block.signature } : {}),
		};
	}
	return { type: "tool_use", id: block.id, name: block.name, input: block.arguments };
}

function toolResultContent(content: Array<{ type: "text"; text: string } | ImageBlock>): string | WireRecord[] {
	if (content.every((block) => block.type === "text")) {
		return content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
	}
	return content.map((block) => (block.type === "text" ? { type: "text", text: block.text } : toUserBlock(block)));
}

function imageSource(block: ImageBlock): WireRecord {
	return { type: "base64", media_type: block.mimeType, data: block.data };
}

function usageEvent(usage: WireRecord): StreamEvent {
	const partial: Partial<Usage> = {};
	const input = readNumber(usage, "input_tokens");
	const output = readNumber(usage, "output_tokens");
	const cacheRead = readNumber(usage, "cache_read_input_tokens");
	const cacheWrite = readNumber(usage, "cache_creation_input_tokens");
	if (input !== undefined) partial.input = input;
	if (output !== undefined) partial.output = output;
	if (cacheRead !== undefined) partial.cacheRead = cacheRead;
	if (cacheWrite !== undefined) partial.cacheWrite = cacheWrite;
	return { type: "usage", usage: partial };
}

function endToolEvent(tool: { id: string; name: string; json: string }): StreamEvent {
	return { type: "tool_call_end", id: tool.id, ...parseToolArguments(tool.json) };
}

function mapStopReason(reason: string): StopReason {
	switch (reason) {
		case "max_tokens":
			return "length";
		case "tool_use":
			return "toolUse";
		default:
			return "stop";
	}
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
