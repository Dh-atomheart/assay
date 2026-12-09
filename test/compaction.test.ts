import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	COMPACTION_PROMPT,
	compactConversation,
	contextUsage,
	estimateTokens,
	shouldCompact,
} from "../src/core/compaction.ts";
import type {
	AssistantMessage,
	Message,
	ModelRequest,
	ModelSpec,
	StopReason,
	StreamEvent,
	StreamFn,
	SystemMessage,
	UserMessage,
} from "../src/core/types.ts";
import { EMPTY_USAGE } from "../src/core/types.ts";

const model: ModelSpec = { id: "mock", provider: "mock", contextWindow: 1_000, maxOutput: 100 };
const system: SystemMessage = { role: "system", sections: { preamble: "You are assay." } };

function user(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		model: "mock",
		provider: "mock",
		usage: { ...EMPTY_USAGE },
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

interface MockOptions {
	text?: string;
	failOnCall?: boolean;
	failOnIterate?: boolean;
	stopReason?: StopReason;
	usage?: boolean;
}

function mockStream(options: MockOptions = {}): { fn: StreamFn; requests: ModelRequest[] } {
	const requests: ModelRequest[] = [];
	const fn: StreamFn = async (request) => {
		requests.push(request);
		if (options.failOnCall) throw new Error("network down");
		const text = options.text ?? "";
		return {
			events: (async function* (): AsyncGenerator<StreamEvent> {
				if (options.failOnIterate) throw new Error("stream broke");
				yield { type: "start" };
				if (text) yield { type: "text_delta", text };
				if (options.usage !== false) yield { type: "usage", usage: { input: 11, output: 7 } };
				yield { type: "done", stopReason: options.stopReason ?? "stop" };
			})(),
		};
	};
	return { fn, requests };
}

function requestText(message: Message): string {
	if (message.role !== "user") return "";
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

describe("estimateTokens", () => {
	it("is positive and monotonic as messages are appended", () => {
		const first = user("hello world");
		const second = assistant("a longer reply with several words in it");
		assert.ok(estimateTokens([first]) > 0);
		assert.ok(estimateTokens([first, second]) > estimateTokens([first]));
		assert.equal(estimateTokens([]), 0);
	});

	it("adds a fixed overhead per message", () => {
		assert.equal(estimateTokens([user("")]), 12);
		assert.equal(estimateTokens([user(""), user("")]), 24);
	});

	it("counts CJK text more densely than latin text", () => {
		const latin = estimateTokens([user("a".repeat(200))]);
		const cjk = estimateTokens([user("中".repeat(200))]);
		assert.ok(cjk > latin, `expected CJK (${cjk}) to exceed latin (${latin})`);
		// chars / 1.7 versus chars / 3.8 is a little over twice the cost.
		assert.ok(cjk > latin * 1.8);
	});

	it("counts images as a fixed cost instead of their base64 length", () => {
		const image = user("");
		image.content = [{ type: "image", data: "A".repeat(100_000), mimeType: "image/png" }];
		assert.equal(estimateTokens([image]), 12 + 1_200);
	});
});

describe("contextUsage and shouldCompact", () => {
	it("reports the token total and its share of the window", () => {
		const messages = [user("hi"), assistant("hello")];
		const usage = contextUsage(messages, system, model);
		assert.equal(usage.tokens, estimateTokens([system, ...messages]));
		assert.equal(usage.ratio, usage.tokens / model.contextWindow);
	});

	it("triggers at the configured ratio", () => {
		const small = [user("hi")];
		const large = [user("x".repeat(3_000))];
		assert.equal(shouldCompact(small, system, model, 0.8), false);
		assert.equal(shouldCompact(large, system, model, 0.8), true);
		assert.equal(shouldCompact(large, system, model, 0.99), false);
	});
});

describe("compactConversation", () => {
	it("asks for the nine-section summary with no tools and keeps the tail", async () => {
		const latest = user("latest request");
		const messages = [
			user("a".repeat(800)),
			assistant("b".repeat(800)),
			user("c".repeat(800)),
			assistant("d".repeat(800)),
			latest,
		];
		const summaryText =
			"<analysis>scratch work that should be stripped</analysis>\n<summary>1. Primary request and intent: finish the parser.\n2. Key technical concepts: TypeScript.</summary>";
		const { fn, requests } = mockStream({ text: summaryText });

		const result = await compactConversation({ messages, system, model, stream: fn, keepRecentTokens: 50 });

		assert.equal(result.summary.includes("<analysis>"), false);
		assert.equal(result.summary.includes("scratch work"), false);
		assert.ok(result.summary.startsWith("1. Primary request and intent"));
		assert.deepEqual(result.kept, [latest]);
		assert.equal(result.usage?.input, 11);
		assert.equal(result.usage?.output, 7);

		assert.equal(requests.length, 1);
		const request = requests[0]!;
		assert.deepEqual(request.tools, []);
		assert.equal(request.messages.length, 1);
		assert.equal(request.system, system);

		const prompt = requestText(request.messages[0]!);
		for (const heading of [
			"Primary request and intent",
			"Key technical concepts",
			"Files and code sections",
			"Errors and fixes",
			"Problem solving",
			"All user messages",
			"Pending tasks",
			"Current work",
			"Next step",
		]) {
			assert.ok(prompt.includes(heading), `prompt is missing "${heading}"`);
		}
		assert.ok(prompt.includes("<conversation>"));
		assert.ok(prompt.includes("Do NOT call any tools"));
		assert.ok(prompt.includes("<analysis>"));
		assert.ok(prompt.includes("<summary>"));
	});

	it("appends custom instructions to the summary request", async () => {
		const messages = [user("a".repeat(2_000)), assistant("b".repeat(2_000)), user("latest")];
		const { fn, requests } = mockStream({ text: "<summary>Summary.</summary>" });

		await compactConversation({
			messages,
			system,
			model,
			stream: fn,
			keepRecentTokens: 20,
			customInstructions: "Focus on the failing tests.",
		});

		const prompt = requestText(requests[0]!.messages[0]!);
		assert.ok(prompt.includes("Focus on the failing tests."));
	});

	it("does nothing when the transcript already fits", async () => {
		const messages = [user("short"), assistant("reply")];
		const { fn, requests } = mockStream({ text: "<summary>unused</summary>" });

		const result = await compactConversation({ messages, system, model, stream: fn, keepRecentTokens: 1_000_000 });
		assert.equal(result.summary, "");
		assert.equal(result.kept, messages);
		assert.equal(requests.length, 0);
	});

	it("returns the original transcript when the call fails to connect", async () => {
		const messages = [user("a".repeat(2_000)), assistant("b".repeat(2_000)), user("latest")];
		const { fn } = mockStream({ failOnCall: true });

		const result = await compactConversation({ messages, system, model, stream: fn, keepRecentTokens: 20 });
		assert.equal(result.summary, "");
		assert.equal(result.kept, messages);
	});

	it("returns the original transcript when the stream breaks", async () => {
		const messages = [user("a".repeat(2_000)), assistant("b".repeat(2_000)), user("latest")];
		const { fn } = mockStream({ failOnIterate: true });

		const result = await compactConversation({ messages, system, model, stream: fn, keepRecentTokens: 20 });
		assert.equal(result.summary, "");
		assert.equal(result.kept, messages);
	});

	it("returns the original transcript on an error stop reason or empty summary", async () => {
		const messages = [user("a".repeat(2_000)), assistant("b".repeat(2_000)), user("latest")];

		const errored = mockStream({ text: "<summary>ignored</summary>", stopReason: "error" });
		const first = await compactConversation({ messages, system, model, stream: errored.fn, keepRecentTokens: 20 });
		assert.equal(first.summary, "");
		assert.equal(first.kept, messages);

		const empty = mockStream({ text: "" });
		const second = await compactConversation({ messages, system, model, stream: empty.fn, keepRecentTokens: 20 });
		assert.equal(second.summary, "");
		assert.equal(second.kept, messages);
	});

	it("does not call the model when already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		const messages = [user("a".repeat(2_000)), user("latest")];
		const { fn, requests } = mockStream({ text: "<summary>nope</summary>" });

		const result = await compactConversation({
			messages,
			system,
			model,
			stream: fn,
			keepRecentTokens: 20,
			signal: controller.signal,
		});
		assert.equal(result.summary, "");
		assert.equal(result.kept, messages);
		assert.equal(requests.length, 0);
	});

	it("uses a user-role boundary even when the budget lands mid tool cycle", async () => {
		const latest = user("latest");
		const messages: Message[] = [
			user("old request"),
			{
				role: "assistant",
				content: [
					{ type: "text", text: "working" },
					{ type: "toolCall", id: "call-1", name: "Read", arguments: { path: "a.ts" } },
				],
				model: "mock",
				provider: "mock",
				usage: { ...EMPTY_USAGE },
				stopReason: "toolUse",
				timestamp: Date.now(),
			},
			{
				role: "tool",
				toolCallId: "call-1",
				toolName: "Read",
				content: [{ type: "text", text: "file contents" }],
				isError: false,
				timestamp: Date.now(),
			},
			assistant("done"),
			latest,
		];
		const { fn, requests } = mockStream({ text: "<summary>Summary.</summary>" });

		// The budget lands on the tool result; the split must move back to the
		// assistant call that produced it, never start the tail with a tool result.
		const result = await compactConversation({ messages, system, model, stream: fn, keepRecentTokens: 50 });
		assert.equal(result.kept[0]!.role, "assistant");
		assert.equal(result.kept.at(-1), latest);
		assert.ok(result.kept.some((message) => message.role === "tool"));
		assert.ok(requestText(requests[0]!.messages[0]!).includes("[User]\nold request"));
	});
});

describe("COMPACTION_PROMPT", () => {
	it("contains the nine required sections in order", () => {
		const headings = [
			"1. Primary request and intent",
			"2. Key technical concepts",
			"3. Files and code sections",
			"4. Errors and fixes",
			"5. Problem solving",
			"6. All user messages",
			"7. Pending tasks",
			"8. Current work",
			"9. Next step",
		];
		let cursor = -1;
		for (const heading of headings) {
			const found = COMPACTION_PROMPT.indexOf(heading);
			assert.ok(found > cursor, `missing or out of order: ${heading}`);
			cursor = found;
		}
		assert.ok(COMPACTION_PROMPT.includes("<analysis>"));
		assert.ok(COMPACTION_PROMPT.includes("<summary>"));
		assert.ok(COMPACTION_PROMPT.includes("Do NOT call any tools"));
	});
});
