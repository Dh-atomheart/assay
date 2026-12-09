import assert from "node:assert/strict";
import { test } from "node:test";
import { commandName, isRealtimeCommand, isSlashCommand } from "../src/app/command-policy.ts";

test("policy: command names are parsed without the slash", () => {
	assert.equal(commandName("/mode auto"), "mode");
	assert.equal(commandName("  /Queue  clear "), "queue");
	assert.equal(commandName("hello"), undefined);
	assert.equal(commandName("/"), undefined);
});

test("policy: safe controls run while busy, everything else is refused", () => {
	for (const input of ["/mode auto", "/details turn", "/queue drop 1", "/later finish this", "/color", "/status", "/cost", "/todos", "/help"]) {
		assert.equal(isRealtimeCommand(input), true, input);
	}
	for (const input of ["/new", "/goal ship it", "/compact", "/resume", "/model x", "/provider"]) {
		assert.equal(isRealtimeCommand(input), false, input);
	}
});

test("policy: slash detection is separate from realtime permission", () => {
	assert.equal(isSlashCommand("/new"), true);
	assert.equal(isSlashCommand("plain text"), false);
	assert.equal(isSlashCommand("/"), false);
});
