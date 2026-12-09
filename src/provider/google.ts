/**
 * Google Gemini `generateContent` adapter.
 *
 * Streams `POST /models/{model}:streamGenerateContent?alt=sse` and normalizes
 * Gemini's `contents`/`parts` wire shape into assay's message and stream
 * vocabulary. Unlike OpenAI, Gemini delivers whole function calls rather than
 * argument fragments, so each call is emitted as a start/end pair immediately.
 */

import type {
	JsonObject,
	Message,
	ModelRequest,
	StopReason,
	StreamEvent,
	Usage,
	UserBlock,
} from "../core/types.ts";
import { modelsFor, type ProviderDefinition } from "./definition.ts";
import { httpErrorFromResponse, isAbortError, withRetry } from "./retry.ts";
import { supportsVision } from "./vision.ts";
import { parseSSE } from "./sse.ts";
import { buildTransport } from "./transport.ts";
import {
	isRecord,
	mergeHeaders,
	readNumber,
	readRecord,
	readString,
	renderSystem,
	type Provider,
	type ProviderConfig,
	type WireRecord,
} from "./types.ts";

const RETRIES = 3;

interface GoogleTransport {
	fetchImpl: typeof fetch;
	/** API root *without* a trailing slash; may already carry a version path. */
	root: string;
	headers: Record<string, string>;
	missingKey?: string;
}

interface GoogleContent {
	role: "user" | "model";
	parts: WireRecord[];
}

/** Create a Gemini provider from its definition; credentials come from config or `definition.env`. */
export function createGoogleProvider(definition: ProviderDefinition, config: ProviderConfig = {}): Provider {
	const resolved = buildTransport(definition, config);
	const root = resolveRoot(resolved.baseUrl);
	const auth = config.auth ?? definition.auth;

	const defaults: Record<string, string> = {
		"content-type": "application/json",
		// Gemini takes its key in a vendor-specific header, not `Authorization`.
		...(resolved.apiKey && auth !== "none" ? { "x-goog-api-key": resolved.apiKey } : {}),
	};
	const transport: GoogleTransport = {
		fetchImpl: config.fetch ?? fetch,
		root,
		// Definition headers first, caller overrides last, so config always wins.
		headers: mergeHeaders(mergeHeaders(defaults, definition.headers), config.headers),
		missingKey: config.fetch || auth === "none" ? undefined : resolved.missingKey,
	};

	return {
		id: definition.id,
		label: definition.label,
		models: modelsFor(definition),
		async stream(request) {
			return { events: runGoogle(request, transport) };
		},
	};
}

/** Normalize a base URL, adding the default version path only when none is present. */
function resolveRoot(raw: string): string {
	const trimmed = raw.replace(/\/+$/, "");
	// A caller may hand us `https://host/v1beta` or a bare host; only the latter
	// needs the version segment appended.
	return /\/v\d+[a-z0-9]*$/i.test(trimmed) ? trimmed : `${trimmed}/v1beta`;
}

function baseUrlFromEnv(definition: ProviderDefinition): string | undefined {
	const name = definition.baseUrlEnv;
	const value = name ? process.env[name] : undefined;
	return value ? value : undefined;
}

function apiKeyFromEnv(definition: ProviderDefinition): string | undefined {
	for (const name of definition.env ?? []) {
		const value = process.env[name];
		if (value) return value;
	}
	return undefined;
}

async function* runGoogle(request: ModelRequest, transport: GoogleTransport): AsyncGenerator<StreamEvent> {
	yield { type: "start" };
	if (transport.missingKey) {
		yield { type: "done", stopReason: "error", errorMessage: `No API key for this provider: set ${transport.missingKey}.` };
		return;
	}
	try {
		const url = `${transport.root}/models/${encodeURIComponent(request.model.id)}:streamGenerateContent?alt=sse`;
		const response = await withRetry(
			async () => {
				const res = await transport.fetchImpl(url, {
					method: "POST",
					headers: transport.headers,
					body: JSON.stringify(buildRequestBody(request)),
					signal: request.signal,
				});
				if (!res.ok) throw await httpErrorFromResponse(res, "Google");
				return res;
			},
			{ retries: RETRIES, signal: request.signal },
		);

		if (!response.body) throw new Error("Google response had no body");
		yield* parseGoogleStream(response.body, request.signal);
	} catch (error) {
		yield doneEvent(error, request.signal);
	}
}

async function* parseGoogleStream(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal | undefined,
): AsyncGenerator<StreamEvent> {
	let finishReason: string | undefined;
	let sawTool = false;
	// Gemini reports whole function calls, so an id only needs to be stable
	// within this response; the running count gives that without a server id.
	let toolCallCount = 0;
	const usage: Partial<Usage> = {};
	let sawUsage = false;

	for await (const message of parseSSE(body)) {
		if (signal?.aborted) {
			yield { type: "done", stopReason: "aborted" };
			return;
		}

		const payload = parsePayload(message.data);
		if (!payload) continue;

		const streamError = readRecord(payload, "error");
		if (streamError) {
			yield {
				type: "done",
				stopReason: "error",
				errorMessage: readString(streamError, "message") ?? "Google stream error",
			};
			return;
		}

		const metadata = readRecord(payload, "usageMetadata");
		if (metadata && updateUsage(usage, metadata)) sawUsage = true;

		const candidate = firstCandidate(payload);
		if (!candidate) continue;

		const parts = readRecord(candidate, "content")?.parts;
		if (Array.isArray(parts)) {
			for (const raw of parts) {
				if (!isRecord(raw)) continue;

				const text = readString(raw, "text");
				if (text) {
					yield raw.thought === true
						? { type: "thinking_delta", text }
						: { type: "text_delta", text };
				}

				const call = readRecord(raw, "functionCall");
				if (call) {
					const id = `call_${toolCallCount++}`;
					sawTool = true;
					yield { type: "tool_call_start", id, name: readString(call, "name") ?? "" };
					yield {
						type: "tool_call_end",
						id,
						arguments: asArguments(readRecord(call, "args")),
					};
				}
			}
		}

		const reason = readString(candidate, "finishReason");
		if (reason) finishReason = reason;
	}

	if (sawUsage) yield { type: "usage", usage };

	const outcome = mapFinishReason(finishReason, sawTool);
	if (outcome.stopReason === "error") {
		yield { type: "done", stopReason: "error", errorMessage: outcome.errorMessage };
		return;
	}
	yield { type: "done", stopReason: outcome.stopReason };
}

/**
 * Merge one chunk's metadata into the running usage.
 *
 * Gemini reports cumulative totals on each chunk, so the latest value is the
 * total; summing would multiply the count by the number of chunks.
 */
function updateUsage(target: Partial<Usage>, metadata: WireRecord): boolean {
	let seen = false;
	const input = readNumber(metadata, "promptTokenCount");
	const output = readNumber(metadata, "candidatesTokenCount");
	const cacheRead = readNumber(metadata, "cachedContentTokenCount");

	if (input !== undefined) {
		// promptTokenCount includes cached content.
		target.input = cacheRead === undefined ? input : Math.max(0, input - cacheRead);
		seen = true;
	}
	if (output !== undefined) {
		target.output = output;
		seen = true;
	}
	if (cacheRead !== undefined) {
		target.cacheRead = cacheRead;
		seen = true;
	}
	return seen;
}

function mapFinishReason(
	reason: string | undefined,
	sawTool: boolean,
): { stopReason: StopReason; errorMessage?: string } {
	switch (reason) {
		case "SAFETY":
		case "RECITATION":
		case "PROHIBITED_CONTENT":
			return {
				stopReason: "error",
				errorMessage: `Google blocked the response (finishReason: ${reason})`,
			};
		case "MAX_TOKENS":
			return { stopReason: sawTool ? "toolUse" : "length" };
		default:
			// STOP, OTHER, and a missing finishReason all end the turn normally.
			return { stopReason: sawTool ? "toolUse" : "stop" };
	}
}

function buildRequestBody(request: ModelRequest): WireRecord {
	const body: WireRecord = { contents: toGoogleContents(request.messages, supportsVision(request.model)) };

	const system = renderSystem(request.system);
	if (system) body.system_instruction = { parts: [{ text: system }] };

	if (request.tools.length > 0) {
		body.tools = [
			{
				functionDeclarations: request.tools.map((tool) => ({
					name: tool.name,
					description: tool.description,
					parameters: tool.parameters,
				})),
			},
		];
	}

	const generationConfig: WireRecord = { maxOutputTokens: request.maxTokens };
	if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
	if (request.thinking) generationConfig.thinkingConfig = { includeThoughts: true };
	body.generationConfig = generationConfig;

	return body;
}

function toGoogleContents(messages: Message[], vision: boolean): GoogleContent[] {
	const contents: GoogleContent[] = [];
	const push = (role: GoogleContent["role"], parts: WireRecord[]) => {
		if (parts.length === 0) return;
		const last = contents[contents.length - 1];
		// Gemini rejects two consecutive turns with the same role; fold them.
		if (last && last.role === role) last.parts.push(...parts);
		else contents.push({ role, parts });
	};

	for (const message of messages) {
		switch (message.role) {
			case "system":
				// The request's system slot already carries the rendered sections.
				break;
			case "user":
				push("user", userParts(message.content, vision));
				break;
			case "assistant": {
				const parts: WireRecord[] = [];
				for (const block of message.content) {
					if (block.type === "text") {
						if (block.text) parts.push({ text: block.text });
					} else if (block.type === "toolCall") {
						parts.push({ functionCall: { name: block.name, args: block.arguments } });
					}
					// Thinking blocks are not replayed: Gemini needs a signature we
					// do not retain, and omitting them is valid input.
				}
				push("model", parts);
				break;
			}
			case "tool": {
				const output = message.content
					.map((block) => (block.type === "text" ? block.text : `[image omitted: ${block.mimeType}]`))
					.join("\n");
				push("user", [
					{
						functionResponse: {
							name: message.toolName,
							response: { output },
						},
					},
				]);
				// functionResponse has no image part we can rely on; send the
				// bytes as a normal user turn instead.
				const images = message.content.filter((block) => block.type === "image");
				if (images.length > 0 && vision) {
					push("user", [
						{ text: `Images returned by ${message.toolName}:` },
						...images.map((block) => ({ inline_data: { mime_type: block.mimeType, data: block.data } })),
					]);
				}
				break;
			}
		}
	}
	return contents;
}

function userParts(content: UserBlock[], vision: boolean): WireRecord[] {
	const parts: WireRecord[] = [];
	for (const block of content) {
		if (block.type === "text") {
			if (block.text) parts.push({ text: block.text });
		} else if (vision) {
			parts.push({ inline_data: { mime_type: block.mimeType, data: block.data } });
		} else {
			parts.push({ text: `[image omitted: ${block.mimeType}]` });
		}
	}
	return parts;
}

/** Gemini omits `args` for a no-argument call; the runtime always expects an object. */
function asArguments(value: WireRecord | undefined): JsonObject {
	// The value came from JSON.parse, so its leaves are JSON values by construction.
	return (value ?? {}) as JsonObject;
}

function firstCandidate(payload: WireRecord): WireRecord | undefined {
	const candidates = payload.candidates;
	if (!Array.isArray(candidates)) return undefined;
	const first = candidates[0];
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
