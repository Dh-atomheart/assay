import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelRequest, ModelSpec, StreamEvent } from "../src/core/types.ts";
import {
	HttpError,
	cacheStats,
	computeCost,
	createAnthropicProvider,
	createMockProvider,
	createOpenAIProvider,
	createProvider,
	isRecord,
	listModels,
	listProviders,
	registerProvider,
	resolveModel,
	parseSSE,
	withRetry,
	type MockProvider,
	type Provider,
} from "../src/provider/index.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

function fakeFetch(response: Response | (() => Response), capture?: (init: RequestInit) => void): typeof fetch {
	return (async (_url: string | URL | Request, init?: RequestInit) => {
		if (capture && init) capture(init);
		return typeof response === "function" ? response() : response;
	}) as typeof fetch;
}

function jsonBody(init: RequestInit): Record<string, unknown> {
	assert.equal(typeof init.body, "string");
	const parsed: unknown = JSON.parse(init.body as string);
	assert.ok(isRecord(parsed));
	return parsed;
}

const ANTHROPIC_MODEL: ModelSpec = {
	id: "claude-sonnet-5-5",
	provider: "anthropic",
	contextWindow: 1_000_000,
	maxOutput: 128_000,
	thinking: "anthropic",
};

const OPENAI_MODEL: ModelSpec = {
	id: "gpt-4o",
	provider: "openai",
	contextWindow: 128_000,
	maxOutput: 16_384,
	thinking: "none",
};

function makeRequest(overrides: Partial<ModelRequest> & { model: ModelSpec }): ModelRequest {
	return {
		system: { role: "system", sections: { preamble: "You are assay." } },
		messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
		tools: [],
		maxTokens: 1024,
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

function sseEvent(name: string, payload: unknown): string {
	return `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function openAIData(payload: unknown): string {
	return `data: ${JSON.stringify(payload)}\n\n`;
}

// ---------------------------------------------------------------------------
// SSE parser
// ---------------------------------------------------------------------------

test("parseSSE: split chunks, CRLF, comments, multi-line data, [DONE]", async () => {
	const body = sseStream([
		"event: message_start\r\n",
		'data: {"a":',
		'1}\r\n\r\n',
		": keep-alive\r\n\r\n",
		"data: line one\ndata: line two\n\n",
		"data: [DONE]\n\n",
	]);
	const messages = [];
	for await (const message of parseSSE(body)) messages.push(message);

	assert.deepEqual(messages, [
		{ event: "message_start", data: '{"a":1}' },
		{ data: "line one\nline two" },
		{ data: "[DONE]" },
	]);
});

test("parseSSE: CRLF split across chunks and a final unterminated line", async () => {
	const body = sseStream(["data: hi\r", "\n\r\n", "data: there\r\n", "\r", "\ndata: tail"]);
	const messages = [];
	for await (const message of parseSSE(body)) messages.push(message);

	assert.deepEqual(messages, [{ data: "hi" }, { data: "there" }, { data: "tail" }]);
});

// ---------------------------------------------------------------------------
// Retry
// ---------------------------------------------------------------------------

test("withRetry: succeeds after two retryable failures", async () => {
	let attempts = 0;
	const result = await withRetry(
		async () => {
			attempts++;
			if (attempts < 3) throw new HttpError(503, "overloaded");
			return "ok";
		},
		{ retries: 3, sleep: async () => undefined },
	);

	assert.equal(result, "ok");
	assert.equal(attempts, 3);
});

test("withRetry: gives up after the configured retries", async () => {
	let attempts = 0;
	const retriedAt: number[] = [];

	await assert.rejects(
		withRetry(
			async () => {
				attempts++;
				throw new HttpError(500, "down");
			},
			{ retries: 2, sleep: async () => undefined, onRetry: (attempt) => retriedAt.push(attempt) },
		),
		(error: unknown) => error instanceof HttpError && error.status === 500,
	);

	assert.equal(attempts, 3);
	assert.deepEqual(retriedAt, [1, 2]);
});

test("withRetry: does not retry a 400", async () => {
	let attempts = 0;
	await assert.rejects(
		withRetry(
			async () => {
				attempts++;
				throw new HttpError(400, "bad request");
			},
			{ retries: 3, sleep: async () => undefined },
		),
		HttpError,
	);
	assert.equal(attempts, 1);
});

test("withRetry: honors retry-after", async () => {
	let delay = 0;
	await assert.rejects(
		withRetry(
			async () => {
				throw new HttpError(429, "slow down", 2);
			},
			{ retries: 1, sleep: async (ms) => void (delay = ms) },
		),
	);
	assert.equal(delay, 2000);
});

test("withRetry: aborts before the first attempt", async () => {
	const controller = new AbortController();
	controller.abort();
	let called = false;

	await assert.rejects(
		withRetry(
			async () => {
				called = true;
				return 1;
			},
			{ signal: controller.signal },
		),
		(error: unknown) => error instanceof Error && error.name === "AbortError",
	);
	assert.equal(called, false);
});

test("withRetry: abort during backoff rejects immediately", async () => {
	const controller = new AbortController();
	let attempts = 0;

	await assert.rejects(
		withRetry(
			async () => {
				attempts++;
				throw new HttpError(503, "overloaded");
			},
			{
				retries: 5,
				baseDelayMs: 10_000,
				maxDelayMs: 10_000,
				signal: controller.signal,
				onRetry: () => controller.abort(),
			},
		),
		(error: unknown) => error instanceof Error && error.name === "AbortError",
	);
	assert.equal(attempts, 1);
});

// ---------------------------------------------------------------------------
// Anthropic mapping
// ---------------------------------------------------------------------------

test("anthropic: maps text, tool-use JSON deltas, cache usage, and stop reason", async () => {
	const script = [
		sseEvent("message_start", {
			type: "message_start",
			message: {
				usage: {
					input_tokens: 10,
					output_tokens: 1,
					cache_read_input_tokens: 3,
					cache_creation_input_tokens: 2,
				},
			},
		}),
		sseEvent("content_block_start", {
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		}),
		sseEvent("content_block_delta", {
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "Hello" },
		}),
		sseEvent("content_block_start", {
			type: "content_block_start",
			index: 1,
			content_block: { type: "tool_use", id: "toolu_1", name: "Read", input: {} },
		}),
		sseEvent("content_block_delta", {
			type: "content_block_delta",
			index: 1,
			delta: { type: "input_json_delta", partial_json: '{"path":' },
		}),
		sseEvent("content_block_delta", {
			type: "content_block_delta",
			index: 1,
			delta: { type: "input_json_delta", partial_json: '"a.ts"}' },
		}),
		sseEvent("content_block_stop", { type: "content_block_stop", index: 1 }),
		sseEvent("message_delta", {
			type: "message_delta",
			delta: { stop_reason: "tool_use" },
			usage: { output_tokens: 7 },
		}),
		sseEvent("message_stop", { type: "message_stop" }),
	];

	let body: Record<string, unknown> | undefined;
	let headers: Record<string, string> | undefined;
	const provider = createAnthropicProvider({
		apiKey: "test-key",
		headers: { "x-proxy-token": "proxy-secret" },
		fetch: fakeFetch(sseResponse(script), (init) => {
			body = jsonBody(init);
			headers = init.headers as Record<string, string>;
		}),
	});

	const request = makeRequest({
		model: ANTHROPIC_MODEL,
		tools: [{ name: "Read", description: "Read a file", parameters: { type: "object" } }],
	});
	const events = await collect((await provider.stream(request)).events);

	assert.deepEqual(
		events.map((event) => event.type),
		[
			"start",
			"usage",
			"text_delta",
			"tool_call_start",
			"tool_call_delta",
			"tool_call_delta",
			"tool_call_end",
			"usage",
			"done",
		],
	);

	assert.equal(eventsOf(events, "text_delta")[0]?.text, "Hello");
	const start = eventsOf(events, "tool_call_start")[0];
	assert.ok(start);
	assert.equal(start.id, "toolu_1");
	assert.equal(start.name, "Read");
	const end = eventsOf(events, "tool_call_end")[0];
	assert.ok(end);
	assert.deepEqual(end.arguments, { path: "a.ts" });

	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	for (const event of eventsOf(events, "usage")) {
		usage.input = event.usage.input ?? usage.input;
		usage.output = event.usage.output ?? usage.output;
		usage.cacheRead = event.usage.cacheRead ?? usage.cacheRead;
		usage.cacheWrite = event.usage.cacheWrite ?? usage.cacheWrite;
	}
	assert.deepEqual(usage, { input: 10, output: 7, cacheRead: 3, cacheWrite: 2 });

	const done = eventsOf(events, "done")[0];
	assert.ok(done);
	assert.equal(done.stopReason, "toolUse");

	assert.ok(body);
	assert.equal(body.model, "claude-sonnet-5-5");
	assert.equal(body.stream, true);
	assert.equal(body.max_tokens, 1024);
	assert.equal(body.system, "You are assay.");
	assert.equal((body.tools as Array<{ name: string }>)[0]?.name, "Read");
	assert.equal(headers?.["anthropic-version"], "2023-06-01");
	assert.equal(headers?.["x-api-key"], "test-key");
	assert.equal(headers?.["x-proxy-token"], "proxy-secret");
});

test("anthropic: HTTP failure becomes an error done event, not a throw", async () => {
	const provider = createAnthropicProvider({
		apiKey: "test-key",
		fetch: fakeFetch(new Response("invalid api key", { status: 400 })),
	});
	const events = await collect((await provider.stream(makeRequest({ model: ANTHROPIC_MODEL }))).events);

	assert.deepEqual(events.map((event) => event.type), ["start", "done"]);
	const done = eventsOf(events, "done")[0];
	assert.ok(done);
	assert.equal(done.stopReason, "error");
	assert.match(done.errorMessage ?? "", /400/);
});

test("anthropic: a proxy that sends tool input up front still streams arguments", async () => {
	const script = [
		sseEvent("content_block_start", {
			type: "content_block_start",
			index: 0,
			content_block: { type: "tool_use", id: "toolu_9", name: "Read", input: { path: "b.ts" } },
		}),
		sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }),
		sseEvent("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" } }),
		sseEvent("message_stop", { type: "message_stop" }),
	];

	let requestedUrl = "";
	const provider = createAnthropicProvider({
		baseUrl: "https://proxy.example/v1",
		fetch: (async (url: string | URL | Request) => {
			requestedUrl = String(url);
			return sseResponse(script);
		}) as typeof fetch,
	});
	const events = await collect((await provider.stream(makeRequest({ model: ANTHROPIC_MODEL }))).events);

	assert.equal(requestedUrl, "https://proxy.example/v1/messages");
	assert.equal(eventsOf(events, "tool_call_delta")[0]?.argumentsDelta, '{"path":"b.ts"}');
	const end = eventsOf(events, "tool_call_end")[0];
	assert.ok(end);
	assert.deepEqual(end.arguments, { path: "b.ts" });
});

test("anthropic: an aborted signal ends with stopReason aborted instead of throwing", async () => {
	const controller = new AbortController();
	controller.abort();
	const provider = createAnthropicProvider({
		apiKey: "test-key",
		fetch: fakeFetch(new Response("unused", { status: 500 })),
	});
	const events = await collect(
		(await provider.stream(makeRequest({ model: ANTHROPIC_MODEL, signal: controller.signal }))).events,
	);

	assert.deepEqual(events.map((event) => event.type), ["start", "done"]);
	assert.equal(eventsOf(events, "done")[0]?.stopReason, "aborted");
});

// ---------------------------------------------------------------------------
// OpenAI-compatible mapping
// ---------------------------------------------------------------------------

test("openai: maps reasoning, indexed tool calls, usage, and [DONE]", async () => {
	const script = [
		openAIData({ choices: [{ index: 0, delta: { content: "Hi" } }] }),
		openAIData({ choices: [{ index: 0, delta: { reasoning_content: "plan" } }] }),
		openAIData({
			choices: [
				{
					index: 0,
					delta: {
						tool_calls: [
							{
								index: 0,
								id: "call_a",
								type: "function",
								function: { name: "Read", arguments: '{"path":' },
							},
						],
					},
				},
			],
		}),
		openAIData({
			choices: [
				{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] } },
			],
		}),
		openAIData({
			choices: [
				{
					index: 0,
					delta: {
						tool_calls: [
							{
								index: 1,
								id: "call_b",
								type: "function",
								function: { name: "Bash", arguments: "{}" },
							},
						],
					},
				},
			],
		}),
		openAIData({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
		openAIData({
			choices: [],
			usage: { prompt_tokens: 11, completion_tokens: 22, prompt_tokens_details: { cached_tokens: 5 } },
		}),
		"data: [DONE]\n\n",
	];

	let body: Record<string, unknown> | undefined;
	const provider = createOpenAIProvider({
		apiKey: "test-key",
		baseUrl: "https://proxy.example/v1",
		fetch: fakeFetch(sseResponse(script), (init) => {
			body = jsonBody(init);
		}),
	});

	const request = makeRequest({
		model: OPENAI_MODEL,
		tools: [{ name: "Read", description: "Read a file", parameters: { type: "object" } }],
	});
	const events = await collect((await provider.stream(request)).events);

	assert.equal(eventsOf(events, "text_delta")[0]?.text, "Hi");
	assert.equal(eventsOf(events, "thinking_delta")[0]?.text, "plan");

	const starts = eventsOf(events, "tool_call_start");
	assert.deepEqual(
		starts.map((event) => [event.id, event.name]),
		[
			["call_a", "Read"],
			["call_b", "Bash"],
		],
	);

	const ends = eventsOf(events, "tool_call_end");
	assert.equal(ends.length, 2);
	assert.deepEqual(ends[0]?.arguments, { path: "a.ts" });
	assert.deepEqual(ends[1]?.arguments, {});

	const usageEvents = eventsOf(events, "usage");
	assert.equal(usageEvents[0]?.usage.input, 6, "prompt_tokens minus cached tokens");
	assert.equal(usageEvents[0]?.usage.output, 22);
	assert.equal(usageEvents[0]?.usage.cacheRead, 5);

	const done = eventsOf(events, "done")[0];
	assert.ok(done);
	assert.equal(done.stopReason, "toolUse");

	assert.ok(body);
	assert.deepEqual(body.stream_options, { include_usage: true });
	assert.equal((body.tools as Array<{ function: { name: string } }>)[0]?.function.name, "Read");
});

test("openai: non-OK response becomes an error done event", async () => {
	const provider = createOpenAIProvider({
		apiKey: "test-key",
		fetch: fakeFetch(new Response("unauthorized", { status: 401 })),
	});
	const events = await collect((await provider.stream(makeRequest({ model: OPENAI_MODEL }))).events);

	const done = eventsOf(events, "done")[0];
	assert.ok(done);
	assert.equal(done.stopReason, "error");
	assert.match(done.errorMessage ?? "", /401/);
});

// ---------------------------------------------------------------------------
// Mock provider
// ---------------------------------------------------------------------------

test("mock: produces the scripted event sequence and records the request", async () => {
	const provider: MockProvider = createMockProvider([
		{
			thinking: "hmm",
			text: "Hello world",
			toolCalls: [{ name: "Bash", arguments: { command: "ls" } }],
			usage: { input: 3, output: 4 },
			stopReason: "toolUse",
		},
		{ text: "second turn" },
	]);

	const request = makeRequest({ model: provider.models[0] ?? ANTHROPIC_MODEL });
	const events = await collect((await provider.stream(request)).events);

	assert.deepEqual(
		events.map((event) => event.type),
		[
			"start",
			"thinking_delta",
			"text_delta",
			"text_delta",
			"tool_call_start",
			"tool_call_delta",
			"tool_call_end",
			"usage",
			"done",
		],
	);
	assert.deepEqual(
		eventsOf(events, "text_delta").map((event) => event.text),
		["Hello ", "world"],
	);
	const end = eventsOf(events, "tool_call_end")[0];
	assert.ok(end);
	assert.equal(end.id, "mock_0_0");
	assert.deepEqual(end.arguments, { command: "ls" });

	const done = eventsOf(events, "done")[0];
	assert.ok(done);
	assert.equal(done.stopReason, "toolUse");

	assert.equal(provider.requests.length, 1);
	assert.equal(provider.requests[0], request);

	// Each script entry is one assistant turn, so the next request gets the next entry.
	const second = await collect((await provider.stream(request)).events);
	assert.deepEqual(eventsOf(second, "text_delta").map((event) => event.text), ["second ", "turn"]);
	assert.equal(provider.requests.length, 2);

	// Running past the end of the script is a clean stop, not an error.
	const third = await collect((await provider.stream(request)).events);
	assert.equal(eventsOf(third, "done")[0]?.stopReason, "stop");
});

test("mock: scripted errors end the stream without throwing", async () => {
	const provider = createMockProvider([{ text: "partial", error: "model exploded" }]);
	const events = await collect(
		(await provider.stream(makeRequest({ model: provider.models[0] ?? ANTHROPIC_MODEL }))).events,
	);

	const done = eventsOf(events, "done")[0];
	assert.ok(done);
	assert.equal(done.stopReason, "error");
	assert.equal(done.errorMessage, "model exploded");
});

// ---------------------------------------------------------------------------
// Registry and cost
// ---------------------------------------------------------------------------

test("resolveModel: provider:model, bare id, alias, and vendor alias", () => {
	assert.equal(resolveModel("anthropic:claude-opus-4-1").model.id, "claude-opus-4-1");
	assert.equal(resolveModel("claude-sonnet-4-5").provider.id, "anthropic");
	assert.equal(resolveModel("sonnet").model.id, "claude-sonnet-4-5");
	assert.equal(resolveModel("gpt-4o").provider.id, "openai");

	const deepseek = resolveModel("deepseek:deepseek-chat");
	assert.equal(deepseek.provider.id, "deepseek");
	assert.equal(deepseek.model.id, "deepseek-chat");

	// An explicitly qualified id may be newer than the catalog; the provider still wins.
	const mock = createMockProvider([{ text: "ok" }]);
	const custom = resolveModel("mock:mock-1");
	assert.equal(custom.provider, mock);
	assert.equal(custom.model.id, "mock-1");

	assert.throws(() => resolveModel("nope:nope"), /Unknown provider/);
	assert.throws(() => resolveModel("no-such-model"), /Unknown model/);
});

test("resolveModel: falls back to ASSAY_MODEL and ASSAY_PROVIDER from the environment", () => {
	const priorModel = process.env.ASSAY_MODEL;
	const priorProvider = process.env.ASSAY_PROVIDER;
	try {
		delete process.env.ASSAY_PROVIDER;
		process.env.ASSAY_MODEL = "opus";
		assert.equal(resolveModel().model.id, "claude-opus-4-1");

		process.env.ASSAY_PROVIDER = "openai";
		assert.equal(resolveModel("gpt-4o").provider.id, "openai");
	} finally {
		if (priorModel === undefined) delete process.env.ASSAY_MODEL;
		else process.env.ASSAY_MODEL = priorModel;
		if (priorProvider === undefined) delete process.env.ASSAY_PROVIDER;
		else process.env.ASSAY_PROVIDER = priorProvider;
	}
});

test("registry: registered providers are visible to createProvider and listModels", () => {
	const custom: Provider = {
		id: "test-custom",
		label: "Test",
		models: [
			{
				id: "custom-model",
				provider: "test-custom",
				contextWindow: 1000,
				maxOutput: 100,
				pricing: { input: 1, output: 2 },
			},
		],
		async stream() {
			return { events: (async function* () {})() };
		},
	};
	registerProvider(custom);

	assert.equal(createProvider("test-custom"), custom);
	assert.ok(listModels().some((model) => model.provider === "test-custom"));
	assert.equal(resolveModel("test-custom:custom-model").provider, custom);
});

test("registry: listProviders reports each provider id once", () => {
	const ids = listProviders().map((provider) => provider.id);
	assert.deepEqual([...ids].sort(), [...new Set(ids)].sort());
	assert.ok(ids.includes("anthropic"));
	assert.ok(ids.includes("openai"));
	assert.equal(ids.filter((id) => id === "mock").length, 1);
});

test("computeCost: applies input, output, and cache rates per million tokens", () => {
	const model: ModelSpec = {
		id: "priced",
		provider: "test",
		contextWindow: 1,
		maxOutput: 1,
		pricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	};
	const cost = computeCost(model, { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 });
	assert.ok(Math.abs((cost ?? 0) - 22.05) < 1e-9);
	// No published price is "unknown", not "free": the footer says n/a.
	assert.equal(computeCost({ ...model, pricing: undefined }, { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 }), undefined);
});

test("cacheStats: hit rate counts cached tokens against all prompt tokens", () => {
	assert.deepEqual(cacheStats({ input: 25, output: 10, cacheRead: 75, cacheWrite: 0 }), {
		rate: 0.75,
		cached: 75,
		total: 100,
	});
	assert.equal(cacheStats({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), undefined);
	assert.equal(cacheStats({ input: 10, output: 0, cacheRead: 10, cacheWrite: 10 })?.rate, 1 / 3);
});

test("openai: tool-result images become a user image turn", async () => {
	let body: Record<string, unknown> | undefined;
	const provider = createOpenAIProvider({
		apiKey: "test-key",
		baseUrl: "https://proxy.example/v1",
		fetch: fakeFetch(sseResponse(["data: [DONE]\n\n"]), (init) => {
			body = jsonBody(init);
		}),
	});

	const request = makeRequest({
		model: OPENAI_MODEL,
		messages: [
			{ role: "user", content: [{ type: "text", text: "look at this" }], timestamp: 0 },
			{
				role: "tool",
				toolCallId: "call_1",
				toolName: "Read",
				content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
				isError: false,
				timestamp: 1,
			},
		],
	});
	await collect((await provider.stream(request)).events);

	const messages = body?.messages as Array<Record<string, unknown>>;
	assert.equal(messages.length, 4);
	assert.equal(messages[2]?.role, "tool");
	assert.equal(messages[2]?.content, "[image omitted: image/png]");

	const last = messages[3];
	assert.equal(last?.role, "user");
	const content = last?.content as Array<Record<string, unknown>>;
	assert.match(String((content[0] as { text?: string }).text), /Read/);
	const image = content[1] as { type?: string; image_url?: { url?: string } };
	assert.equal(image.type, "image_url");
	assert.equal(image.image_url?.url, "data:image/png;base64,aGVsbG8=");
});

test("openai: text-only models get an omission marker, not an image", async () => {
	let body: Record<string, unknown> | undefined;
	const provider = createOpenAIProvider({
		apiKey: "test-key",
		baseUrl: "https://proxy.example/v1",
		fetch: fakeFetch(sseResponse(["data: [DONE]\n\n"]), (init) => {
			body = jsonBody(init);
		}),
	});

	const request = makeRequest({
		model: { id: "deepseek-v4.1-flash", provider: "opencode-go", contextWindow: 1000, maxOutput: 100 },
		messages: [
			{ role: "user", content: [{ type: "text", text: "look" }, { type: "image", data: "aGVsbG8=", mimeType: "image/png" }], timestamp: 0 },
			{
				role: "tool",
				toolCallId: "call_1",
				toolName: "Read",
				content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
				isError: false,
				timestamp: 1,
			},
		],
	});
	await collect((await provider.stream(request)).events);

	const messages = body?.messages as Array<Record<string, unknown>>;
	assert.equal(messages.length, 3, "no synthetic image turn for a text-only model");
	assert.match(String(messages[1]?.content), /image omitted: image\/png/);
	assert.equal(messages[2]?.content, "[image omitted: image/png]");
});
