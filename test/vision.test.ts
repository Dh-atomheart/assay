import assert from "node:assert/strict";
import { test } from "node:test";
import { supportsVision } from "../src/provider/vision.ts";
import type { ModelSpec } from "../src/core/types.ts";

function model(provider: string, id: string): ModelSpec {
	return { provider, id, contextWindow: 1000, maxOutput: 100 };
}

test("vision: known multimodal families pass", () => {
	assert.equal(supportsVision(model("anthropic", "claude-sonnet-5-5")), true);
	assert.equal(supportsVision(model("google", "gemini-3-pro")), true);
	assert.equal(supportsVision(model("openai", "gpt-4o")), true);
	assert.equal(supportsVision(model("openai", "gpt-5.2")), true);
	assert.equal(supportsVision(model("opencode-go", "claude-haiku-5-5")), true);
	assert.equal(supportsVision(model("opencode-go", "glm-4.5v")), true);
});

test("vision: text-only models are gated instead of causing a 400", () => {
	assert.equal(supportsVision(model("opencode-go", "deepseek-v4.1-flash")), false);
	assert.equal(supportsVision(model("opencode-go", "glm-4.5")), false);
	assert.equal(supportsVision(model("openai", "some-local-model")), false);
});
