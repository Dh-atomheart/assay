/**
 * OpenCode Go is the multi-protocol case: one provider, two base URLs, and a
 * required session header. This pins the routing so a catalog edit cannot
 * silently send Claude requests to the OpenAI path.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelRequest, SystemMessage } from "../src/core/types.ts";
import { createProvider, findDefinition } from "../src/provider/index.ts";

function sseDone(): Response {
	return new Response('data: [DONE]\n\n', {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function request(modelId: string): ModelRequest {
	return {
		model: { id: modelId, provider: "opencode-go", contextWindow: 1000, maxOutput: 100, thinking: "none" },
		system: { role: "system", sections: { preamble: "test" } } as SystemMessage,
		messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
		tools: [],
		maxTokens: 16,
	};
}

function captureFor(providerConfig: { apiKey: string }): {
	fetch: typeof fetch;
	calls: Array<{ url: string; headers: Record<string, string> }>;
} {
	const calls: Array<{ url: string; headers: Record<string, string> }> = [];
	const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
		calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
		return sseDone();
	}) as typeof fetch;
	return { fetch: fetchImpl, calls };
}

test("opencode-go: Claude models go to /anthropic, others to /openai/v1", async () => {
	assert.ok(findDefinition("opencode-go"), "provider is in the catalog");
	const capture = captureFor({ apiKey: "oc-test" });
	const provider = createProvider("opencode-go", { apiKey: "oc-test", fetch: capture.fetch, sessionId: "sess-1" });

	await drain(provider, "claude-haiku-5-5");
	await drain(provider, "glm-5.3");

	assert.equal(capture.calls.length, 2);
	assert.equal(capture.calls[0]?.url, "https://opencode.ai/zen/go/v1/messages");
	assert.equal(capture.calls[0]?.headers["x-opencode-session"], "sess-1");
	assert.equal(capture.calls[0]?.headers["x-api-key"], "oc-test");
	assert.equal(capture.calls[0]?.headers["anthropic-version"], "2023-06-01");

	assert.equal(capture.calls[1]?.url, "https://opencode.ai/zen/go/v1/chat/completions");
	assert.equal(capture.calls[1]?.headers["x-opencode-session"], "sess-1");
	assert.equal(capture.calls[1]?.headers["authorization"], "Bearer oc-test");
});

async function drain(provider: ReturnType<typeof createProvider>, modelId: string): Promise<void> {
	const stream = await provider.stream(request(modelId));
	for await (const _event of stream.events) {
		// drain
	}
}
