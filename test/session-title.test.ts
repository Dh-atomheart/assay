import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanTitle } from "../src/session/title.ts";
import { generateSessionTitle } from "../src/session/title.ts";
import { createMockProvider } from "../src/provider/mock.ts";
import { resolveModel } from "../src/provider/index.ts";
import { AssayRuntime } from "../src/runtime.ts";
import { SessionStore } from "../src/session/index.ts";

test("title: quotes, prefixes and trailing punctuation are stripped", () => {
	assert.equal(cleanTitle('"Fix login crash."'), "Fix login crash");
	assert.equal(cleanTitle("Title: #修复登录崩溃。"), "修复登录崩溃");
	assert.equal(cleanTitle("  \n\n  "), undefined);
	assert.equal(cleanTitle("x"), undefined);
	assert.equal(cleanTitle("a".repeat(80))?.length, 40);
});

test("title: the configured model produces the session title", async () => {
	const provider = createMockProvider([{ text: '"Fix login crash."' }]);
	const { model } = resolveModel(`${provider.id}:mock-1`);
	const title = await generateSessionTitle({
		stream: provider.stream.bind(provider),
		model,
		userText: "the login screen crashes",
		assistantText: "fixed the null check",
	});
	assert.equal(title, "Fix login crash");
});

test("title: generated once, then reused from the session", async () => {
	const provider = createMockProvider([{ text: "I fixed the crash." }, { text: "Fix login crash" }]);
	const runtime = await AssayRuntime.create({
		cwd: process.cwd(),
		renderer: { handle() {} },
		ask: async () => true,
		settings: { model: `${provider.id}:mock-1`, permissions: { mode: "bypass" } },
		session: SessionStore.create(process.cwd()),
	});

	await runtime.submit("fix the login crash");
	const title = await runtime.ensureSessionTitle();
	assert.equal(title, "Fix login crash");
	assert.equal(runtime.session.title(), "Fix login crash");

	const again = await runtime.ensureSessionTitle();
	assert.equal(again, "Fix login crash", "an explicit title is reused without another model call");
});

test("queue: steering and held tasks are separate lanes", async () => {
	const provider = createMockProvider([{ text: "ok" }]);
	const runtime = await AssayRuntime.create({
		cwd: process.cwd(),
		renderer: { handle() {} },
		ask: async () => true,
		settings: { model: `${provider.id}:mock-1`, permissions: { mode: "bypass" } },
		session: SessionStore.create(process.cwd()),
	});

	runtime.queueSteering("look at the failing test");
	runtime.queueFollowUp("then update the docs");
	assert.deepEqual(runtime.steeringMessages(), ["look at the failing test"]);
	assert.deepEqual(runtime.followUpMessages(), ["then update the docs"]);
	assert.equal(runtime.hasFollowUps(), true);

	const held = runtime.takeNextFollowUp();
	assert.equal(held?.text, "then update the docs");
	assert.equal(runtime.hasFollowUps(), false);
	assert.deepEqual(runtime.steeringMessages(), ["look at the failing test"]);
});
