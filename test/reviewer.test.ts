import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ModelRequest, ModelSpec, StreamEvent, StreamFn } from "../src/core/types.ts";
import { createModelReviewer, extractJson, redactArgs } from "../src/permissions/reviewer.ts";

const model: ModelSpec = {
	id: "reviewer",
	provider: "mock",
	contextWindow: 100_000,
	maxOutput: 1_000,
};

function streamOf(...texts: string[]): { stream: StreamFn; requests: ModelRequest[] } {
	const requests: ModelRequest[] = [];
	const stream: StreamFn = async (request) => {
		requests.push(request);
		return {
			events: (async function* (): AsyncGenerator<StreamEvent> {
				for (const text of texts) yield { type: "text_delta", text };
				yield { type: "done", stopReason: "stop" };
			})(),
		};
	};
	return { stream, requests };
}

function reviewerFor(stream: StreamFn, overrides: Partial<Parameters<typeof createModelReviewer>[0]> = {}) {
	return createModelReviewer({
		stream,
		model,
		cwd: "/repo",
		taskText: () => "整理一下 src 目录",
		...overrides,
	});
}

describe("model reviewer", () => {
	test("allows a low-risk call and sends only the pending action", async () => {
		const { stream, requests } = streamOf('{"risk":"low","decision":"allow","reason":"edit inside the project"}');
		const review = reviewerFor(stream);

		const verdict = await review({ tool: "Write", args: { path: "src/a.ts" }, summary: "Write src/a.ts" });

		assert.deepEqual(verdict, { decision: "allow", risk: "low", reason: "edit inside the project" });
		const request = requests[0];
		assert.ok(request);
		assert.match(request.system.sections.preamble ?? "", /permission reviewer/);
		assert.equal(request.tools.length, 0);
		assert.equal(request.messages.length, 1);
		const payload = JSON.parse((request.messages[0] as { content: Array<{ text: string }> }).content[0]!.text);
		assert.equal(payload.cwd, "/repo");
		assert.equal(payload.tool, "Write");
		assert.equal(payload.arguments.path, "src/a.ts");
	});

	test("refuses to widen a medium-risk approval into an allow", async () => {
		const { stream } = streamOf('{"risk":"medium","decision":"allow","reason":"looks fine"}');
		const verdict = await reviewerFor(stream)({ tool: "Bash", args: { command: "git push" }, summary: "push" });
		assert.equal(verdict.decision, "ask");
		assert.equal(verdict.risk, "medium");
	});

	test("overrides a self-contradicting high-risk allow", async () => {
		const { stream } = streamOf('{"risk":"high","decision":"allow","reason":"trust me"}');
		const verdict = await reviewerFor(stream)({ tool: "Bash", args: { command: "rm -rf /" }, summary: "wipe" });
		assert.equal(verdict.decision, "deny");
	});

	test("fails closed on unparseable output", async () => {
		const { stream } = streamOf("I think this is probably fine.");
		const verdict = await reviewerFor(stream)({ tool: "Bash", args: { command: "ls" }, summary: "list" });
		assert.equal(verdict.decision, "ask");
		assert.match(verdict.reason, /no JSON object/);
	});

	test("fails closed when the provider throws", async () => {
		const stream: StreamFn = async () => {
			throw new Error("connection reset");
		};
		const verdict = await reviewerFor(stream)({ tool: "Bash", args: { command: "ls" }, summary: "list" });
		assert.equal(verdict.decision, "ask");
		assert.match(verdict.reason, /connection reset/);
	});

	test("caches an identical call instead of paying twice", async () => {
		const { stream, requests } = streamOf('{"risk":"low","decision":"allow","reason":"read"}');
		const review = reviewerFor(stream);
		const input = { tool: "Read", args: { path: "a.ts" }, summary: "Read a.ts" };
		await review(input);
		await review(input);
		assert.equal(requests.length, 1);
	});
});

describe("review payload hygiene", () => {
	test("redacts secret-looking values and credential keys", () => {
		const safe = redactArgs(
			{
				command: "curl -H 'Authorization: Bearer sk-live-abcdef123456' https://x",
				apiKey: "sk-live-abcdef123456",
				nested: { password: "hunter2", note: "ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
			},
			4_000,
		) as Record<string, unknown>;

		const json = JSON.stringify(safe);
		assert.ok(!json.includes("sk-live-abcdef123456"));
		assert.ok(!json.includes("hunter2"));
		assert.ok(!json.includes("ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));
		assert.equal(safe.apiKey, "[redacted]");
	});

	test("bounds oversized arguments", () => {
		const safe = redactArgs({ content: "x".repeat(20_000) }, 500);
		assert.ok(JSON.stringify(safe).length <= 520, "the payload is bounded");
	});
});

describe("review parsing", () => {
	test("finds the object inside a fenced block", () => {
		const parsed = extractJson('```json\n{"risk":"low","decision":"allow","reason":"ok"}\n```') as { risk: string };
		assert.equal(parsed.risk, "low");
	});

	test("rejects text without an object", () => {
		assert.throws(() => extractJson("no json here"));
	});
});
