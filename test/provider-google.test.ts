import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message, ModelRequest, ModelSpec, StreamEvent } from "../src/core/types.ts";
import type { ProviderDefinition } from "../src/provider/definition.ts";
import { createGoogleProvider } from "../src/provider/google.ts";
import { isRecord } from "../src/provider/types.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const DEFINITION: ProviderDefinition = {
	id: "google",
	label: "Google",
	api: "google-generative-ai",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	auth: "x-api-key",
	env: ["ASSAY_TEST_GOOGLE_KEY"],
	headers: { "x-goog-api-client": "assay-test" },
	models: [
		{
			id: "gemini-2.5-pro",
			name: "Gemini 2.5 Pro",
			contextWindow: 1_048_576,
			maxOutput: 65_536,
			thinking: "none",
		},
	],
};

const MODEL: ModelSpec = {
	id: "gemini-2.5-pro",
	provider: "google",
	contextWindow: 1_048_576,
	maxOutput: 65_536,
	thinking: "none",
};

function sseStream(chunks: string[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
			controller.close();
		},
	});
}

function sseResponse(chunks: string[], status = 200): Response {
	return new Response(sseStream(chunks), { status, headers: { "content-type": "text/event-stream" } });
}

function fakeFetch(
	response: Response | (() => Response),
	capture?: (url: string, init: RequestInit) => void,
): typeof fetch {
	return (async (url: string | URL | Request, init?: RequestInit) => {
		capture?.(String(url), init ?? {});
		return typeof response === "function" ? response() : response;
	}) as typeof fetch;
}

function jsonBody(init: RequestInit): Record<string, unknown> {
	assert.equal(typeof init.body, "string");
	const parsed: unknown = JSON.parse(init.body as string);
	assert.ok(isRecord(parsed));
	return parsed;
}

function data(payload: unknown): string {
	return `data: ${JSON.stringify(payload)}\n\n`;
}

function makeRequest(overrides: Partial<ModelRequest> = {}): ModelRequest {
	return {
		model: MODEL,
		system: { role: "system", sections: { preamble: "You are assay." } },
		messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
		tools: [],
		maxTokens: 2048,
		...overrides,
	};
}

async function collect(events: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
	const out: StreamEvent[] = [];
	for await (const event of events) out.push(event);
	return out;
}

function eventsOf<T extends StreamEvent["type"]>(
	events: StreamEvent[],
	type: T,
): Array<Extract<StreamEvent, { type: T }>> {
	return events.filter((event): event is Extract<StreamEvent, { type: T }> => event.type === type);
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

test("google: maps text, thinking, whole function calls, usage, and toolUse", async () => {
	const script = [
		data({ candidates: [{ content: { parts: [{ text: "Hello " }] } }] }),
		data({ candidates: [{ content: { parts: [{ text: "plan", thought: true }, { text: "world" }] } }] }),
		data({
			candidates: [
				{
					content: { parts: [{ functionCall: { name: "Read", args: { path: "a.ts" } } }] },
					finishReason: "STOP",
				},
			],
			usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, cachedContentTokenCount: 2 },
		}),
	];

	let requestedUrl = "";
	const provider = createGoogleProvider(DEFINITION, {
		apiKey: "test-key",
		fetch: fakeFetch(sseResponse(script), (url) => {
			requestedUrl = url;
		}),
	});

	const events = await collect((await provider.stream(makeRequest())).events);

	assert.deepEqual(
		events.map((event) => event.type),
		[
			"start",
			"text_delta",
			"thinking_delta",
			"text_delta",
			"tool_call_start",
			"tool_call_end",
			"usage",
			"done",
		],
	);

	assert.deepEqual(
		eventsOf(events, "text_delta").map((event) => event.text),
		["Hello ", "world"],
	);
	assert.equal(eventsOf(events, "thinking_delta")[0]?.text, "plan");

	const start = eventsOf(events, "tool_call_start")[0];
	assert.ok(start);
	assert.equal(start.id, "call_0");
	assert.equal(start.name, "Read");
	const end = eventsOf(events, "tool_call_end")[0];
	assert.ok(end);
	assert.equal(end.id, "call_0");
	assert.deepEqual(end.arguments, { path: "a.ts" });

	const usage = eventsOf(events, "usage");
	assert.equal(usage.length, 1);
	assert.deepEqual(usage[0]?.usage, { input: 8, output: 4, cacheRead: 2 });

	assert.equal(eventsOf(events, "done")[0]?.stopReason, "toolUse");
	assert.equal(requestedUrl, "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse");
});

test("google: finishReason MAX_TOKENS ends the stream with length", async () => {
	const script = [
		data({ candidates: [{ content: { parts: [{ text: "cut off" }] }, finishReason: "MAX_TOKENS" }] }),
	];
	const provider = createGoogleProvider(DEFINITION, { apiKey: "k", fetch: fakeFetch(sseResponse(script)) });

	const events = await collect((await provider.stream(makeRequest())).events);

	assert.equal(eventsOf(events, "text_delta")[0]?.text, "cut off");
	assert.equal(eventsOf(events, "done")[0]?.stopReason, "length");
});

test("google: a blocking finishReason becomes an error done event", async () => {
	const script = [
		data({ candidates: [{ content: { parts: [] }, finishReason: "SAFETY" }] }),
	];
	const provider = createGoogleProvider(DEFINITION, { apiKey: "k", fetch: fakeFetch(sseResponse(script)) });

	const events = await collect((await provider.stream(makeRequest())).events);

	const done = eventsOf(events, "done")[0];
	assert.ok(done);
	assert.equal(done.stopReason, "error");
	assert.match(done.errorMessage ?? "", /SAFETY/);
});

test("google: a chunk split mid-SSE still parses", async () => {
	const chunks = [
		'data: {"candidates":[{"content":{"parts":[{"te',
		'xt":"Split"}],"finishReason":"STOP"}}]}\n\n',
	];
	const provider = createGoogleProvider(DEFINITION, { apiKey: "k", fetch: fakeFetch(sseResponse(chunks)) });

	const events = await collect((await provider.stream(makeRequest())).events);

	assert.deepEqual(
		eventsOf(events, "text_delta").map((event) => event.text),
		["Split"],
	);
	assert.equal(eventsOf(events, "done")[0]?.stopReason, "stop");
});

// ---------------------------------------------------------------------------
// Request mapping
// ---------------------------------------------------------------------------

test("google: maps system, tools, merged user turns, and tool results", async () => {
	const messages: Message[] = [
		{ role: "user", content: [{ type: "text", text: "first" }], timestamp: 0 },
		{ role: "user", content: [{ type: "text", text: "second" }], timestamp: 1 },
		{
			role: "assistant",
			content: [{ type: "toolCall", id: "call_x", name: "Read", arguments: { path: "a.ts" } }],
			model: "gemini-2.5-pro",
			provider: "google",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			stopReason: "toolUse",
			timestamp: 2,
		},
		{
			role: "tool",
			toolCallId: "call_x",
			toolName: "Read",
			content: [{ type: "text", text: "file body" }],
			isError: false,
			timestamp: 3,
		},
		{
			role: "tool",
			toolCallId: "call_y",
			toolName: "Bash",
			content: [{ type: "text", text: "output" }],
			isError: false,
			timestamp: 4,
		},
	];

	let body: Record<string, unknown> | undefined;
	let headers: Record<string, string> | undefined;
	let requestedUrl = "";
	const provider = createGoogleProvider(DEFINITION, {
		apiKey: "test-key",
		baseUrl: "https://proxy.example/v1beta/",
		headers: { "x-custom": "yes" },
		fetch: fakeFetch(sseResponse([data({ candidates: [{ content: { parts: [] }, finishReason: "STOP" }] })]), (url, init) => {
			requestedUrl = url;
			body = jsonBody(init);
			headers = init.headers as Record<string, string>;
		}),
	});

	await collect(
		(
			await provider.stream(
				makeRequest({
					messages,
					thinking: true,
					temperature: 0.2,
					tools: [{ name: "Read", description: "Read a file", parameters: { type: "object" } }],
				}),
			)
		).events,
	);

	assert.equal(requestedUrl, "https://proxy.example/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse");
	assert.equal(headers?.["x-goog-api-key"], "test-key");
	assert.equal(headers?.["x-goog-api-client"], "assay-test");
	assert.equal(headers?.["x-custom"], "yes");

	assert.ok(body);
	assert.deepEqual(body.system_instruction, { parts: [{ text: "You are assay." }] });

	const declarations = body.tools as Array<{ functionDeclarations: Array<{ name: string; description: string }> }>;
	assert.equal(declarations[0]?.functionDeclarations[0]?.name, "Read");
	assert.equal(declarations[0]?.functionDeclarations[0]?.description, "Read a file");

	const contents = body.contents as Array<Record<string, unknown>>;
	assert.equal(contents.length, 3);

	// Two consecutive user messages fold into one turn.
	assert.equal(contents[0]?.role, "user");
	assert.deepEqual(contents[0]?.parts, [{ text: "first" }, { text: "second" }]);

	assert.equal(contents[1]?.role, "model");
	assert.deepEqual(contents[1]?.parts, [{ functionCall: { name: "Read", args: { path: "a.ts" } } }]);

	// Consecutive tool results merge too, and carry the originating tool name.
	assert.equal(contents[2]?.role, "user");
	assert.deepEqual(contents[2]?.parts, [
		{ functionResponse: { name: "Read", response: { output: "file body" } } },
		{ functionResponse: { name: "Bash", response: { output: "output" } } },
	]);

	assert.deepEqual(body.generationConfig, {
		maxOutputTokens: 2048,
		temperature: 0.2,
		thinkingConfig: { includeThoughts: true },
	});
});

test("google: auth none omits the key header", async () => {
	let headers: Record<string, string> | undefined;
	const provider = createGoogleProvider(
		{ ...DEFINITION, auth: "none" },
		{
			apiKey: "ignored",
			fetch: fakeFetch(sseResponse([data({ candidates: [{ content: { parts: [] }, finishReason: "STOP" }] })]), (_url, init) => {
				headers = init.headers as Record<string, string>;
			}),
		},
	);

	await collect((await provider.stream(makeRequest())).events);
	assert.equal(headers?.["x-goog-api-key"], undefined);
});

// ---------------------------------------------------------------------------
// Transport failures
// ---------------------------------------------------------------------------

test("google: HTTP 400 becomes an error done event with the body message", async () => {
	const provider = createGoogleProvider(DEFINITION, {
		apiKey: "test-key",
		fetch: fakeFetch(new Response("invalid argument: model not found", { status: 400 })),
	});

	const events = await collect((await provider.stream(makeRequest())).events);

	assert.deepEqual(events.map((event) => event.type), ["start", "done"]);
	const done = eventsOf(events, "done")[0];
	assert.ok(done);
	assert.equal(done.stopReason, "error");
	assert.match(done.errorMessage ?? "", /400/);
	assert.match(done.errorMessage ?? "", /invalid argument/);
});

test("google: an aborted signal ends with stopReason aborted instead of throwing", async () => {
	const controller = new AbortController();
	controller.abort();
	const provider = createGoogleProvider(DEFINITION, {
		apiKey: "test-key",
		fetch: fakeFetch(new Response("unused", { status: 500 })),
	});

	const events = await collect((await provider.stream(makeRequest({ signal: controller.signal }))).events);

	assert.deepEqual(events.map((event) => event.type), ["start", "done"]);
	assert.equal(eventsOf(events, "done")[0]?.stopReason, "aborted");
});
