/**
 * End-to-end: a real AgentLoop, the real runtime wiring, a scripted provider.
 * This is the test that catches integration drift between the modules.
 */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { AssayRuntime } from "../src/runtime.ts";
import { createMockProvider } from "../src/provider/mock.ts";
import type { AgentEvent } from "../src/core/types.ts";

let cwd: string;

before(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "assay-e2e-"));
});

after(async () => {
	await fs.rm(cwd, { recursive: true, force: true });
});

function collectingRenderer(): { events: AgentEvent[]; handle: (event: AgentEvent) => void } {
	const events: AgentEvent[] = [];
	return { events, handle: (event) => events.push(event) };
}

test("writes a file through the real tool pipeline", async () => {
	const provider = createMockProvider([
		{ text: "I'll create the file.", toolCalls: [{ name: "Write", arguments: { path: "hello.txt", content: "hi\n" } }] },
		{ text: "Done: wrote hello.txt." },
	]);
	const renderer = collectingRenderer();

	const runtime = await AssayRuntime.create({
		cwd,
		renderer,
		ask: async () => true,
		settings: { model: `${provider.id}:mock-1`, permissions: { mode: "bypass" } },
	});

	const result = await runtime.submit("create hello.txt");

	assert.equal(result.error, undefined);
	assert.match(result.text, /Done/);
	assert.equal(await fs.readFile(path.join(cwd, "hello.txt"), "utf8"), "hi\n");
	assert.ok(renderer.events.some((event) => event.type === "tool_start" && event.name === "Write"));
	assert.ok(renderer.events.some((event) => event.type === "agent_end"));
});

test("queued steering can be inspected and cleared", async () => {
	const provider = createMockProvider([{ text: "ok" }]);
	const renderer = collectingRenderer();
	const runtime = await AssayRuntime.create({
		cwd,
		renderer,
		ask: async () => true,
		settings: { model: `${provider.id}:mock-1`, permissions: { mode: "bypass" } },
	});

	runtime.queueSteering("first");
	runtime.queueSteering("second");
	assert.deepEqual(runtime.steeringMessages(), ["first", "second"]);
	assert.equal(runtime.clearSteering(), 2);
	assert.deepEqual(runtime.steeringMessages(), []);
});
