/**
 * OpenAI Responses API adapter.
 *
 * Responses differs from Chat Completions in more than field names: the
 * transcript is a flat list of items (`function_call` / `function_call_output`
 * instead of `tool_calls` / `tool`), the system prompt is a top-level
 * `instructions` string, and streamed events are named rather than indexed.
 * Tool calls are tracked by the item id that argument deltas reference, while
 * the runtime sees the `call_id` it must echo back on the result item.
 */

import type {
	AssistantMessage,
	ModelRequest,
	StreamEvent,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "../core/types.ts";
import { compatOf, modelsFor, type Compat, type ProviderDefinition } from "./definition.ts";
import { httpErrorFromResponse, isAbortError, withRetry } from "./retry.ts";
import { supportsVision } from "./vision.ts";
import { parseSSE } from "./sse.ts";
import { buildTransport } from "./transport.ts";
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

const RETRIES = 3;
const LABEL = "OpenAI Responses";

interface ResponsesTransport {
	fetchImpl: typeof fetch;
	url: string;
	headers: Record<string, string>;
	/** Set when the provider needs a key and none was found. */
	missingKey?: string;
}

interface ToolCallState {
	/** The id the runtime must send back: `item.call_id`. */
	id: string;
	name: string;
	json: string;
	ended: boolean;
}

/** Create a Responses API provider from a definition; the definition owns the defaults. */
export function createResponsesProvider(definition: ProviderDefinition, config: ProviderConfig = {}): Provider {
	const resolved = buildTransport(definition, config);
	const transport: ResponsesTransport = {
		fetchImpl: config.fetch ?? fetch,
		url: resolved.baseUrl.endsWith("/responses") ? resolved.baseUrl : `${resolved.baseUrl}/responses`,
		headers: resolved.headers,
		// An injected fetch owns its own credentials (tests, local proxies).
		missingKey: config.fetch ? undefined : resolved.missingKey,
	};
	const compat = compatOf(definition);

	return {
		id: definition.id,
		label: definition.label,
		models: modelsFor(definition),
		async stream(request) {
			return { events: runResponses(request, transport, compat) };
		},
	};
}

async function* runResponses(
	request: ModelRequest,
	transport: ResponsesTransport,
	compat: Required<Compat>,
): AsyncGenerator<StreamEvent> {
	yield { type: "start" };
	try {
		const response = await withRetry(
			async () => {
				const res = await transport.fetchImpl(transport.url, {
					method: "POST",
					headers: transport.headers,
					body: JSON.stringify(buildRequestBody(request, compat)),
					signal: request.signal,
				});
				if (!res.ok) throw await httpErrorFromResponse(res, LABEL);
				return res;
			},
			{ retries: RETRIES, signal: request.signal },
		);

		if (!response.body) throw new Error(`${LABEL} response had no body`);
		yield* parseResponsesStream(response.body, request.signal);
	} catch (error) {
		yield doneEvent(error, request.signal);
	}
}

/**
 * Responses stream events are *named*, and a tool call is addressed by the item
 * id on deltas but by `call_id` on the result item. The map keeps one entry per
 * item id and remembers the call id the runtime must echo.
 */
async function* parseResponsesStream(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal | undefined,
): AsyncGenerator<StreamEvent> {
	const calls = new Map<string, ToolCallState>();
	let sawTool = false;
	let terminal: "stop" | "length" | "error" | undefined;
	let errorMessage: string | undefined;

	for await (const message of parseSSE(body)) {
		if (signal?.aborted) {
			yield { type: "done", stopReason: "aborted" };
			return;
		}
		if (message.data === "[DONE]") break;

		const payload = parsePayload(message.data);
		if (!payload) continue;
		const type = readString(payload, "type") ?? message.event ?? "";

		switch (type) {
			case "response.output_item.added": {
				const item = readRecord(payload, "item");
				if (!item || readString(item, "type") !== "function_call") break;
				const itemId = readString(item, "id") ?? `item_${calls.size}`;
				const callId = readString(item, "call_id") ?? itemId;
				const state: ToolCallState = {
					id: callId,
					name: readString(item, "name") ?? "",
					json: readString(item, "arguments") ?? "",
					ended: false,
				};
				calls.set(itemId, state);
				sawTool = true;
				yield { type: "tool_call_start", id: callId, name: state.name };
				break;
			}

			case "response.function_call_arguments.delta": {
				const call = findCall(calls, payload);
				const delta = readString(payload, "delta") ?? "";
				if (!call || call.ended || delta.length === 0) break;
				call.json += delta;
				yield { type: "tool_call_delta", id: call.id, argumentsDelta: delta };
				break;
			}

			case "response.function_call_arguments.done": {
				const call = findCall(calls, payload);
				if (!call || call.ended) break;
				call.ended = true;
				const raw = call.json.length > 0 ? call.json : (readString(payload, "arguments") ?? "");
				yield { type: "tool_call_end", id: call.id, ...parseToolArguments(raw) };
				break;
			}

			case "response.output_item.done": {
				const item = readRecord(payload, "item");
				if (!item || readString(item, "type") !== "function_call") break;
				const call = findItemCall(calls, item);
				if (!call || call.ended) break;
				call.ended = true;
				const raw = call.json.length > 0 ? call.json : (readString(item, "arguments") ?? "");
				yield { type: "tool_call_end", id: call.id, ...parseToolArguments(raw) };
				break;
			}

			case "response.output_text.delta":
			case "response.refusal.delta": {
				const delta = readString(payload, "delta");
				if (delta) yield { type: "text_delta", text: delta };
				break;
			}

			case "response.completed": {
				const usage = readRecord(readRecord(payload, "response"), "usage");
				if (usage) yield usageEvent(usage);
				terminal = sawTool ? "stop" : "stop";
				break;
			}

			case "response.incomplete": {
				const details = readRecord(readRecord(payload, "response"), "incomplete_details");
				terminal = readString(details, "reason") === "max_output_tokens" ? "length" : "stop";
				break;
			}

			case "response.failed": {
				const error = readRecord(readRecord(payload, "response"), "error");
				terminal = "error";
				errorMessage = readString(error, "message") ?? "OpenAI Responses reported a failure";
				break;
			}

			case "error": {
				terminal = "error";
				errorMessage = readString(payload, "message") ?? "OpenAI Responses stream error";
				break;
			}

			default:
				break;
		}

		if (terminal) break;
	}

	// A call whose terminal event never arrived must still be answered once.
	for (const call of calls.values()) {
		if (call.ended) continue;
		call.ended = true;
		yield { type: "tool_call_end", id: call.id, ...parseToolArguments(call.json) };
	}

	if (terminal === "error") {
		yield { type: "done", stopReason: "error", errorMessage };
		return;
	}
	yield { type: "done", stopReason: terminal === "length" ? "length" : sawTool ? "toolUse" : "stop" };
}

function findCall(calls: Map<string, ToolCallState>, payload: WireRecord): ToolCallState | undefined {
	const itemId = readString(payload, "item_id");
	if (itemId) {
		const call = calls.get(itemId);
		if (call) return call;
	}
	const callId = readString(payload, "call_id");
	return callId ? calls.get(callId) : undefined;
}

function findItemCall(calls: Map<string, ToolCallState>, item: WireRecord): ToolCallState | undefined {
	const itemId = readString(item, "id");
	if (itemId) {
		const call = calls.get(itemId);
		if (call) return call;
	}
	const callId = readString(item, "call_id");
	return callId ? calls.get(callId) : undefined;
}

function buildRequestBody(request: ModelRequest, compat: Required<Compat>): WireRecord {
	const instructions = renderSystem(request.system);
	const body: WireRecord = {
		model: request.model.id,
		input: toInputItems(request),
		stream: true,
		max_output_tokens: request.maxTokens,
	};

	if (instructions.length > 0) body.instructions = instructions;
	// Responses stores responses server-side by default; assay keeps its own transcript.
	if (compat.store) body.store = false;
	if (compat.temperature && request.temperature !== undefined) body.temperature = request.temperature;
	if (request.thinking && compat.reasoningEffort) body.reasoning = { effort: "medium" };
	if (request.tools.length > 0) {
		body.tools = request.tools.map((tool) => ({
			type: "function",
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
		}));
		body.tool_choice = "auto";
	}
	return body;
}

function toInputItems(request: ModelRequest): WireRecord[] {
	const items: WireRecord[] = [];
	const vision = supportsVision(request.model);
	for (const message of request.messages) {
		switch (message.role) {
			case "system":
				// The rendered system sections already travel as `instructions`.
				break;
			case "user":
				items.push(...userItems(message, vision));
				break;
			case "assistant":
				items.push(...assistantItems(message));
				break;
			case "tool": {
				items.push(toolResultItem(message));
				// function_call_output is text-only; replay images as user input.
				const images = message.content.filter((block) => block.type === "image");
				if (images.length > 0 && vision) {
					items.push({
						role: "user",
						content: [
							{ type: "input_text", text: `Images returned by ${message.toolName}:` },
							...images.map((block) => ({
								type: "input_image",
								image_url: `data:${block.mimeType};base64,${block.data}`,
							})),
						],
					});
				}
				break;
			}
		}
	}
	return items;
}

function userItems(message: UserMessage, vision: boolean): WireRecord[] {
	const content: WireRecord[] = [];
	for (const block of message.content) {
		if (block.type === "text") {
			if (block.text.length > 0) content.push({ type: "input_text", text: block.text });
		} else if (vision) {
			content.push({
				type: "input_image",
				image_url: `data:${block.mimeType};base64,${block.data}`,
			});
		} else {
			content.push({ type: "input_text", text: `[image omitted: ${block.mimeType}]` });
		}
	}
	// An empty turn (for example a cancelled stream) is not valid wire input.
	return content.length > 0 ? [{ role: "user", content }] : [];
}

function assistantItems(message: AssistantMessage): WireRecord[] {
	const items: WireRecord[] = [];
	let text = "";

	const flushText = () => {
		if (text.length === 0) return;
		items.push({ role: "assistant", content: [{ type: "output_text", text }] });
		text = "";
	};

	for (const block of message.content) {
		if (block.type === "text") {
			text += block.text;
			continue;
		}
		if (block.type === "toolCall") {
			// A call cannot live inside a content array; flush preceding text first
			// so the item order matches the block order.
			flushText();
			items.push({
				type: "function_call",
				call_id: block.id,
				name: block.name,
				arguments: block.rawArguments ?? JSON.stringify(block.arguments),
			});
		}
		// Thinking blocks have no replayable Responses item; the transcript keeps them.
	}
	flushText();
	return items;
}

function toolResultItem(message: ToolResultMessage): WireRecord {
	const output = message.content
		.map((block) => (block.type === "text" ? block.text : `[image omitted: ${block.mimeType}]`))
		.join("\n");
	return { type: "function_call_output", call_id: message.toolCallId, output };
}

function usageEvent(usage: WireRecord): StreamEvent {
	const partial: Partial<Usage> = {};
	const input = readNumber(usage, "input_tokens");
	const output = readNumber(usage, "output_tokens");
	const details = readRecord(usage, "input_tokens_details");
	const cacheRead = readNumber(details, "cached_tokens");

	// Same inclusive-input semantics as Chat Completions.
	if (input !== undefined) partial.input = cacheRead === undefined ? input : Math.max(0, input - cacheRead);
	if (output !== undefined) partial.output = output;
	if (cacheRead !== undefined) partial.cacheRead = cacheRead;
	return { type: "usage", usage: partial };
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
