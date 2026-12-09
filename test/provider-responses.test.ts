import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message, ModelRequest, ModelSpec, StreamEvent } from "../src/core/types.ts";
import type { ProviderDefinition } from "../src/provider/definition.ts";
import { createResponsesProvider } from "../src/provider/openai-responses.ts";
import { isRecord } from "../src/provider/types.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MODEL: ModelSpec = {
	id: "gpt-5",
	provider: "responses",
	contextWindow: 400_000,
	maxOutput: 32_000,
	thinking: "openai",
};

function definition(overrides: Partial<ProviderDefinition> = {}): ProviderDefinition {
	return {
		id: "responses",
		label: "Responses",
		api: "openai-responses",
		baseUrl: "https://api.example.com/v1",
		auth: "bearer",
		env: [],
		models: [{ id: "gpt-5", contextWindow: 400_000, maxOutput: 32_000, thinking: "openai" }],
		...overrides,
	};
}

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

interface Captured {
	url: string;
	body: Record<string, unknown>;
	headers: Record<string, string>;
}

function fakeFetch(response: Response | (() => Response), capture?: (captured: Captured) => void): typeof fetch {
	return (async (url: string | URL | Request, init?: RequestInit) => {
		if (capture) {
			const raw = typeof init?.body === "string" ? init.body : "{}";
			const parsed: unknown = JSON.parse(raw);
			capture({
				url: String(url),
				body: isRecord(parsed) ? parsed : {},
				headers: (init?.headers ?? {}) as Record<string, string>,
			});
		}
		return typeof response === "function" ? response() : response;
	}) as typeof fetch;
}

function event(type: string, payload: Record<string, unknown> = {}): string {
	return `data: ${JSON.stringify({ type, ...payload })}\n\n`;
}

function makeRequest(overrides: Partial<ModelRequest> = {}): ModelRequest {
	return {
		model: MODEL,
		system: { role: "system", sections: { preamble: "You are assay." } },
		messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
		tools: [],
		maxTokens: 1024,
		...overrides,
	};
}

async function collect(events: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
	const out: StreamEvent[] = [];
	for await (const item of events) out.push(item);
	return out;
}

function eventsOf<T extends StreamEvent["type"]>(
	events: StreamEvent[],
	type: T,
): Array<Extract<StreamEvent, { type: T }>> {
	return events.filter((item): item is Extract<StreamEvent, { type: T }> => item.type === type);
}

const READ_TOOL = {
	name: "Read",
	description: "Read a file",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

test("responses: streams text, one function call, usage, and toolUse", async () => {
	const script = [
		event("response.created", { response: { id: "resp_1" } }),
		event("response.output_text.delta", { delta: "Hello" }),
		event("response.output_text.delta", { delta: " world" }),
		event("response.output_item.added", {
			output_index: 0,
			item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "Read", arguments: "" },
		}),
		event("response.function_call_arguments.delta", { item_id: "fc_1", delta: '{"path":' }),
		event("response.function_call_arguments.delta", { item_id: "fc_1", delta: '"a.ts"}' }),
		event("response.function_call_arguments.done", { item_id: "fc_1", arguments: '{"path":"a.ts"}' }),
		// A second completion signal for the same call must not produce a second end.
		event("response.output_item.done", {
			item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "Read", arguments: '{"path":"a.ts"}' },
		}),
		event("response.completed", {
			response: {
				id: "resp_1",
				usage: { input_tokens: 12, output_tokens: 7, input_tokens_details: { cached_tokens: 3 } },
			},
		}),
	];

	const provider = createResponsesProvider(definition(), { apiKey: "k", fetch: fakeFetch(sseResponse(script)) });
	const events = await collect((await provider.stream(makeRequest())).events);

	assert.deepEqual(
		events.map((item) => item.type),
		[
			"start",
			"text_delta",
			"text_delta",
			"tool_call_start",
			"tool_call_delta",
			"tool_call_delta",
			"tool_call_end",
			"usage",
			"done",
		],
	);
	assert.equal(eventsOf(events, "text_delta").map((item) => item.text).join(""), "Hello world");

	const start = eventsOf(events, "tool_call_start")[0];
	assert.ok(start);
	assert.equal(start.id, "call_1");
	assert.equal(start.name, "Read");

	const ends = eventsOf(events, "tool_call_end");
	assert.equal(ends.length, 1);
	assert.equal(ends[0]?.id, "call_1");
	assert.deepEqual(ends[0]?.arguments, { path: "a.ts" });

	const usage = eventsOf(events, "usage")[0];
	assert.ok(usage);
	assert.deepEqual(usage.usage, { input: 9, output: 7, cacheRead: 3 });

	assert.equal(eventsOf(events, "done")[0]?.stopReason, "toolUse");
});

test("responses: refusal deltas surface as text and incomplete maps to length", async () => {
	const script = [
		event("response.refusal.delta", { delta: "I can't do that." }),
		event("response.incomplete", {
			response: { incomplete_details: { reason: "max_output_tokens" }, usage: { input_tokens: 5 } },
		}),
	];

	const provider = createResponsesProvider(definition(), { apiKey: "k", fetch: fakeFetch(sseResponse(script)) });
	const events = await collect((await provider.stream(makeRequest())).events);

	assert.equal(eventsOf(events, "text_delta")[0]?.text, "I can't do that.");
	assert.equal(eventsOf(events, "done")[0]?.stopReason, "length");
});

test("responses: a stream that ends without a terminal event still finishes", async () => {
	const script = [event("response.output_text.delta", { delta: "partial" })];

	const provider = createResponsesProvider(definition(), { apiKey: "k", fetch: fakeFetch(sseResponse(script)) });
	const events = await collect((await provider.stream(makeRequest())).events);

	assert.equal(eventsOf(events, "text_delta")[0]?.text, "partial");
	assert.equal(eventsOf(events, "done")[0]?.stopReason, "stop");
});

test("responses: SSE chunks split across data boundaries are reassembled", async () => {
	const script = [
		'data: {"type":"response.created","response":{"id":"resp_1"}}\n\ndata: {"type":"response.output_',
		'text.delta","delta":"he',
		'llo"}\n\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":2,"output_tokens":1}}}\n\n',
	];

	const provider = createResponsesProvider(definition(), { apiKey: "k", fetch: fakeFetch(sseResponse(script)) });
	const events = await collect((await provider.stream(makeRequest())).events);

	assert.equal(eventsOf(events, "text_delta")[0]?.text, "hello");
	const usage = eventsOf(events, "usage")[0];
	assert.ok(usage);
	assert.deepEqual(usage.usage, { input: 2, output: 1 });
	assert.equal(eventsOf(events, "done")[0]?.stopReason, "stop");
});

// ---------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------

test("responses: body carries instructions, tools, output cap, store, temperature, and reasoning", async () => {
	let captured: Captured | undefined;
	const provider = createResponsesProvider(definition(), {
		apiKey: "test-key",
		fetch: fakeFetch(sseResponse([event("response.completed", { response: {} })]), (value) => {
			captured = value;
		}),
	});

	const request = makeRequest({
		temperature: 0.2,
		thinking: true,
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "look" },
					{ type: "image", data: "AAAA", mimeType: "image/png" },
				],
				timestamp: 0,
			},
		],
		tools: [READ_TOOL],
	});
	await collect((await provider.stream(request)).events);

	assert.ok(captured);
	assert.equal(captured.url, "https://api.example.com/v1/responses");
	assert.equal(captured.body.model, "gpt-5");
	assert.equal(captured.body.instructions, "You are assay.");
	assert.equal(captured.body.stream, true);
	assert.equal(captured.body.max_output_tokens, 1024);
	assert.equal(captured.body.store, false);
	assert.equal(captured.body.temperature, 0.2);
	assert.deepEqual(captured.body.reasoning, { effort: "medium" });
	assert.equal(captured.body.tool_choice, "auto");
	assert.deepEqual(captured.body.tools, [{ type: "function", ...READ_TOOL }]);

	assert.deepEqual(captured.body.input, [
		{
			role: "user",
			content: [
				{ type: "input_text", text: "look" },
				{ type: "input_image", image_url: "data:image/png;base64,AAAA" },
			],
		},
	]);
});

test("responses: compat can disable temperature, store, and reasoning", async () => {
	let captured: Captured | undefined;
	const provider = createResponsesProvider(
		definition({ compat: { temperature: false, store: false, reasoningEffort: false } }),
		{
			apiKey: "test-key",
			fetch: fakeFetch(sseResponse([event("response.completed", { response: {} })]), (value) => {
				captured = value;
			}),
		},
	);

	await collect((await provider.stream(makeRequest({ temperature: 0.9, thinking: true }))).events);

	assert.ok(captured);
	assert.equal("temperature" in captured.body, false);
	assert.equal("store" in captured.body, false);
	assert.equal("reasoning" in captured.body, false);
	// The output cap is not compat-gated on this API.
	assert.equal(captured.body.max_output_tokens, 1024);
});

test("responses: credentials follow the configured auth scheme", async () => {
	const schemes = [
		["bearer", { authorization: "Bearer secret" }],
		["x-api-key", { "x-api-key": "secret" }],
		["api-key", { "api-key": "secret" }],
	] as const;

	for (const [scheme, expected] of schemes) {
		let captured: Captured | undefined;
		const provider = createResponsesProvider(definition({ auth: scheme }), {
			apiKey: "secret",
			fetch: fakeFetch(sseResponse([event("response.completed", { response: {} })]), (value) => {
				captured = value;
			}),
		});
		await collect((await provider.stream(makeRequest())).events);

		assert.ok(captured);
		assert.equal(captured.headers["content-type"], "application/json");
		for (const [name, value] of Object.entries(expected)) assert.equal(captured.headers[name], value);
	}

	let unauthenticated: Captured | undefined;
	const provider = createResponsesProvider(definition({ auth: "none" }), {
		apiKey: "secret",
		fetch: fakeFetch(sseResponse([event("response.completed", { response: {} })]), (value) => {
			unauthenticated = value;
		}),
	});
	await collect((await provider.stream(makeRequest())).events);
	assert.ok(unauthenticated);
	assert.equal("authorization" in unauthenticated.headers, false);
	assert.equal("x-api-key" in unauthenticated.headers, false);
	assert.equal("api-key" in unauthenticated.headers, false);
});

// ---------------------------------------------------------------------------
// History mapping
// ---------------------------------------------------------------------------

test("responses: assistant tool calls and tool results become function_call items", async () => {
	const messages: Message[] = [
		{ role: "user", content: [{ type: "text", text: "read b.ts" }], timestamp: 0 },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "Reading" },
				{ type: "toolCall", id: "call_9", name: "Read", arguments: { path: "b.ts" } },
			],
			model: "gpt-5",
			provider: "responses",
			usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
			stopReason: "toolUse",
			timestamp: 1,
		},
		{
			role: "tool",
			toolCallId: "call_9",
			toolName: "Read",
			content: [{ type: "text", text: "file body" }],
			isError: false,
			timestamp: 2,
		},
	];

	let captured: Captured | undefined;
	const provider = createResponsesProvider(definition(), {
		apiKey: "k",
		fetch: fakeFetch(sseResponse([event("response.completed", { response: {} })]), (value) => {
			captured = value;
		}),
	});
	await collect((await provider.stream(makeRequest({ messages }))).events);

	assert.ok(captured);
	assert.deepEqual(captured.body.input, [
		{ role: "user", content: [{ type: "input_text", text: "read b.ts" }] },
		{ role: "assistant", content: [{ type: "output_text", text: "Reading" }] },
		{ type: "function_call", call_id: "call_9", name: "Read", arguments: '{"path":"b.ts"}' },
		{ type: "function_call_output", call_id: "call_9", output: "file body" },
	]);
});

// ---------------------------------------------------------------------------
// Failure paths
// ---------------------------------------------------------------------------

test("responses: HTTP 401 becomes a single error done event", async () => {
	const provider = createResponsesProvider(definition(), {
		apiKey: "bad",
		fetch: fakeFetch(new Response("unauthorized", { status: 401 })),
	});
	const events = await collect((await provider.stream(makeRequest())).events);

	const doneEvents = eventsOf(events, "done");
	assert.equal(doneEvents.length, 1);
	assert.equal(doneEvents[0]?.stopReason, "error");
	assert.match(doneEvents[0]?.errorMessage ?? "", /401/);
	assert.match(doneEvents[0]?.errorMessage ?? "", /unauthorized/);
});

test("responses: an aborted signal ends with stopReason aborted", async () => {
	const controller = new AbortController();
	controller.abort();
	let called = false;
	const provider = createResponsesProvider(definition(), {
		apiKey: "k",
		fetch: (async () => {
			called = true;
			return new Response("unused", { status: 500 });
		}) as typeof fetch,
	});

	const events = await collect((await provider.stream(makeRequest({ signal: controller.signal }))).events);

	assert.equal(eventsOf(events, "done")[0]?.stopReason, "aborted");
	assert.equal(called, false);
});
