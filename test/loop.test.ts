/**
 * Loop contract tests. These run without a provider, a filesystem, or a
 * terminal: the stream is scripted and the tools are inline fakes.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentLoop } from "../src/core/loop.ts";
import type {
	AgentEvent,
	JsonObject,
	LoopOptions,
	Message,
	PermissionGate,
	StreamEvent,
	SystemMessage,
	Tool,
	ToolContext,
} from "../src/core/types.ts";

function system(): SystemMessage {
	return { role: "system", sections: { preamble: "test" } };
}

function gate(deny = false): PermissionGate {
	return {
		mode: "default",
		async check() {
			return deny ? { behavior: "deny", reason: "denied by test" } : { behavior: "allow" };
		},
	};
}

function context(cwd = "/tmp", signal = new AbortController().signal): ToolContext {
	return {
		cwd,
		signal,
		sessionId: "s1",
		turn: 1,
		abort: new AbortController(),
		permissions: gate(),
		hooks: { has: () => false, run: async () => ({}) },
		files: { markRead() {}, get: () => undefined, isStale: async () => false },
		env: { platform: "linux", shell: "bash", isGitRepo: false },
	};
}

function tool(overrides: Partial<Tool> & Pick<Tool, "name">): Tool {
	return {
		label: overrides.name,
		description: "fake",
		parameters: { type: "object" },
		readOnly: false,
		snippet: "fake",
		async execute(_args: JsonObject) {
			return { content: [{ type: "text", text: "ok" }] };
		},
		...overrides,
	};
}

function runtime(tools: Tool[]) {
	return tools.map((candidate) => ({
		tool: candidate,
		declaration: { name: candidate.name, description: candidate.description, parameters: candidate.parameters },
	}));
}

function stream(turns: StreamEvent[][]): LoopOptions["stream"] {
	let index = 0;
	return async () => {
		const events = turns[index++] ?? [{ type: "done", stopReason: "stop" }];
		return {
			events: (async function* () {
				for (const event of events) yield event;
			})(),
		};
	};
}

function baseOptions(overrides: Partial<LoopOptions>): LoopOptions {
	return {
		model: { id: "m", provider: "p", contextWindow: 1000, maxOutput: 100 },
		system: system(),
		cwd: "/tmp",
		messages: [],
		tools: [],
		stream: stream([[{ type: "done", stopReason: "stop" }]]),
		contextFactory: async () => context(),
		...overrides,
	};
}

test("one text turn ends the run and reports usage", async () => {
	const events: AgentEvent[] = [];
	const options = baseOptions({
		stream: stream([
			[
				{ type: "text_delta", text: "hello" },
				{ type: "usage", usage: { input: 10, output: 2 } },
				{ type: "done", stopReason: "stop" },
			],
		]),
	});
	const loop = new AgentLoop(options, (event) => {
		events.push(event);
	});
	const result = await loop.run();

	assert.equal(result.state.turn, 1);
	assert.equal(result.state.messages.filter((message) => message.role === "assistant").length, 1);
	const assistant = result.state.messages.find((message) => message.role === "assistant");
	assert.equal(assistant?.role === "assistant" && assistant.content[0]?.type === "text" ? assistant.content[0].text : "", "hello");
	assert.deepEqual(result.state.usage.input, 10);
	assert.ok(events.some((event) => event.type === "agent_end"));
});

test("a tool call produces exactly one tool result in source order", async () => {
	const calls: string[] = [];
	const echo = tool({
		name: "Echo",
		readOnly: true,
		async execute(args) {
			calls.push(String(args.value));
			return { content: [{ type: "text", text: `echo:${args.value}` }] };
		},
	});

	const messages: Message[] = [];
	const loop = new AgentLoop(
		baseOptions({
			messages,
			tools: runtime([echo]),
			stream: stream([
				[
					{ type: "tool_call_start", id: "a", name: "Echo" },
					{ type: "tool_call_delta", id: "a", argumentsDelta: '{"value":"one"}' },
					{ type: "tool_call_end", id: "a", arguments: { value: "one" } },
					{ type: "tool_call_start", id: "b", name: "Echo" },
					{ type: "tool_call_delta", id: "b", argumentsDelta: '{"value":"two"}' },
					{ type: "tool_call_end", id: "b", arguments: { value: "two" } },
					{ type: "done", stopReason: "toolUse" },
				],
				[{ type: "text_delta", text: "done" }, { type: "done", stopReason: "stop" }],
			]),
		}),
		() => {},
	);

	const result = await loop.run();
	const toolResults = result.state.messages.filter((message) => message.role === "tool");
	assert.deepEqual(
		toolResults.map((message) => (message.role === "tool" ? message.toolCallId : "")),
		["a", "b"],
	);
	assert.deepEqual(calls, ["one", "two"]);
});

test("steering queued during the final turn starts another turn in the same run", async () => {
	const steering: Message[] = [];
	const queue = {
		drainSteering: () => steering.splice(0),
		drainFollowUp: () => [],
	};
	let calls = 0;
	const scripted: LoopOptions["stream"] = async () => {
		calls += 1;
		if (calls === 1) {
			steering.push({
				role: "user",
				content: [{ type: "text", text: "also update the README" }],
				timestamp: Date.now(),
				source: "steering",
			});
		}
		const text = calls === 1 ? "First pass done." : "Second pass done.";
		return {
			events: (async function* () {
				yield { type: "text_delta" as const, text };
				yield { type: "done" as const, stopReason: "stop" as const };
			})(),
		};
	};

	const loop = new AgentLoop(
		baseOptions({ queue, stream: scripted }),
		() => {},
	);
	const result = await loop.run();

	assert.equal(calls, 2, "the queued steering message triggered a second request");
	assert.equal(result.state.turn, 2);
	const texts = result.state.messages
		.filter((message) => message.role === "assistant")
		.map((message) => (message.role === "assistant" && message.content[0]?.type === "text" ? message.content[0].text : ""));
	assert.deepEqual(texts, ["First pass done.", "Second pass done."]);
});

test("an empty turn after tools is nudged once for a closing message", async () => {
	const echo = tool({ name: "Echo", readOnly: true });
	const inner = stream([
		[
			{ type: "tool_call_start", id: "a", name: "Echo" },
			{ type: "tool_call_delta", id: "a", argumentsDelta: '{"value":"one"}' },
			{ type: "tool_call_end", id: "a", arguments: { value: "one" } },
			{ type: "done", stopReason: "toolUse" },
		],
		[{ type: "done", stopReason: "stop" }],
		[{ type: "text_delta", text: "Wrote the file; tests pass." }, { type: "done", stopReason: "stop" }],
	]);
	let requests = 0;
	const loop = new AgentLoop(
		baseOptions({
			tools: runtime([echo]),
			stream: async (request) => {
				requests += 1;
				return inner(request);
			},
		}),
		() => {},
	);

	const result = await loop.run();
	assert.equal(requests, 3, "tool turn, empty turn, closing turn");
	const assistants = result.state.messages.filter((message) => message.role === "assistant");
	assert.equal(assistants.length, 2, "the empty assistant turn was dropped");
	const nudge = result.state.messages.find((message) => message.role === "user" && message.source === "system");
	assert.ok(nudge, "a system nudge asked for the summary");
	const last = assistants[assistants.length - 1];
	assert.equal(
		last?.role === "assistant" && last.content[0]?.type === "text" ? last.content[0].text : "",
		"Wrote the file; tests pass.",
	);
});

test("unknown tools and denied calls become error results, not exceptions", async () => {
	const loop = new AgentLoop(
		baseOptions({
			stream: stream([
				[
					{ type: "tool_call_start", id: "x", name: "Nope" },
					{ type: "tool_call_end", id: "x", arguments: {} },
					{ type: "done", stopReason: "toolUse" },
				],
				[{ type: "text_delta", text: "adapted" }, { type: "done", stopReason: "stop" }],
			]),
		}),
		() => {},
	);
	const result = await loop.run();
	const toolResult = result.state.messages.find((message) => message.role === "tool");
	assert.equal(toolResult?.role === "tool" && toolResult.isError, true);
});

test("truncated (length) messages fail their tool calls instead of executing them", async () => {
	let executed = 0;
	const dangerous = tool({
		name: "Danger",
		async execute() {
			executed += 1;
			return { content: [{ type: "text", text: "ran" }] };
		},
	});
	const loop = new AgentLoop(
		baseOptions({
			tools: runtime([dangerous]),
			stream: stream([
				[
					{ type: "tool_call_start", id: "z", name: "Danger" },
					{ type: "tool_call_delta", id: "z", argumentsDelta: '{"path":"a' },
					{ type: "done", stopReason: "length" },
				],
			]),
		}),
		() => {},
	);
	await loop.run();
	assert.equal(executed, 0);
});

test("steering messages are injected before the next turn", async () => {
	const pending: Message[] = [{ role: "user", content: [{ type: "text", text: "steer left" }], timestamp: 1 }];
	const loop = new AgentLoop(
		baseOptions({
			queue: {
				drainSteering: () => pending.splice(0),
				drainFollowUp: () => [],
			},
			stream: stream([
				[
					{ type: "tool_call_start", id: "t", name: "Noop" },
					{ type: "tool_call_end", id: "t", arguments: {} },
					{ type: "done", stopReason: "toolUse" },
				],
				[{ type: "text_delta", text: "ok" }, { type: "done", stopReason: "stop" }],
			]),
			tools: runtime([tool({ name: "Noop" })]),
		}),
		() => {},
	);
	const result = await loop.run();
	const texts = result.state.messages
		.filter((message) => message.role === "user")
		.map((message) => (message.role === "user" && message.content[0]?.type === "text" ? message.content[0].text : ""));
	assert.ok(texts.includes("steer left"));
});

test("abort stops before any further request", async () => {
	const controller = new AbortController();
	controller.abort();
	const loop = new AgentLoop(
		baseOptions({
			signal: controller.signal,
			stream: stream([[{ type: "text_delta", text: "should not run" }, { type: "done", stopReason: "stop" }]]),
		}),
		() => {},
	);
	const result = await loop.run();
	const assistant = result.state.messages.find((message) => message.role === "assistant");
	assert.equal(assistant, undefined);
});

test("provider failure ends the run with an error message", async () => {
	const loop = new AgentLoop(
		baseOptions({
			stream: async () => ({
				events: (async function* () {
					yield { type: "done", stopReason: "error", errorMessage: "boom" } as StreamEvent;
				})(),
			}),
		}),
		() => {},
	);
	const result = await loop.run();
	const assistant = result.state.messages.find((message) => message.role === "assistant");
	assert.equal(assistant?.role === "assistant" ? assistant.stopReason : "", "error");
	assert.equal(assistant?.role === "assistant" ? assistant.errorMessage : "", "boom");
});

test("an aborted response still answers every announced tool call", async () => {
	const loop = new AgentLoop(
		baseOptions({
			tools: runtime([tool({ name: "Noop" })]),
			stream: stream([
				[
					{ type: "tool_call_start", id: "q", name: "Noop" },
					{ type: "tool_call_delta", id: "q", argumentsDelta: "{}" },
					{ type: "done", stopReason: "aborted" },
				],
			]),
		}),
		() => {},
	);

	const result = await loop.run();
	const assistant = result.state.messages.find((message) => message.role === "assistant");
	const toolResult = result.state.messages.find((message) => message.role === "tool");

	assert.equal(assistant?.role === "assistant" ? assistant.stopReason : "", "aborted");
	assert.equal(toolResult?.role === "tool" ? toolResult.toolCallId : "", "q");
	assert.equal(toolResult?.role === "tool" ? toolResult.isError : false, true);
});
