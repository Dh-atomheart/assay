import assert from "node:assert/strict";
import { test } from "node:test";
import type { HookEvent, HookPayload, JsonObject } from "../src/core/types.ts";
import {
	createHookRunner,
	type HookConfig,
	type HooksConfig,
} from "../src/hooks/index.ts";

const cwd = process.cwd();

/**
 * Build a shell command that runs `code` with Node. The program is base64
 * encoded so the command survives both cmd.exe and POSIX shells without a
 * quoting contest.
 */
function node(code: string): string {
	const encoded = Buffer.from(code, "utf8").toString("base64");
	return `"${process.execPath}" -e "eval(Buffer.from('${encoded}','base64').toString())"`;
}

function payload(event: HookEvent, data: JsonObject = {}): HookPayload {
	return { event, sessionId: "session-42", cwd, data };
}

function runner(
	hooks: Partial<Record<HookEvent, HookConfig[]>>,
	options: {
		trusted?: boolean;
		defaultTimeoutMs?: number;
		env?: Record<string, string>;
	} = {},
): ReturnType<typeof createHookRunner> {
	const config: HooksConfig = hooks;
	return createHookRunner({
		hooks: config,
		cwd,
		sessionId: "session-42",
		trusted: options.trusted,
		defaultTimeoutMs: options.defaultTimeoutMs,
		env: options.env,
	});
}

const APPROVE_CONTEXT = node(
	"process.stdout.write(JSON.stringify({decision:'approve',context:'hook-context'}));",
);
const BLOCK = node(
	"process.stdout.write(JSON.stringify({decision:'block',reason:'not allowed'}));",
);

test("exit 0 with approve and context continues the run", async () => {
	const hooks = runner({ SessionStart: [{ command: APPROVE_CONTEXT }] });
	const outcome = await hooks.run(payload("SessionStart"));
	assert.equal(outcome.block, undefined);
	assert.equal(outcome.context, "hook-context");
});

test("JSON decision block stops the run with the hook reason", async () => {
	const hooks = runner({ PreToolUse: [{ command: BLOCK }] });
	const outcome = await hooks.run(payload("PreToolUse", { tool_name: "Bash" }));
	assert.equal(outcome.block, true);
	assert.equal(outcome.reason, "not allowed");
});

test("exit code 2 blocks and uses stderr as the reason", async () => {
	const command = node("process.stderr.write('stop right there'); process.exit(2);");
	const hooks = runner({ UserPromptSubmit: [{ command }] });
	const outcome = await hooks.run(payload("UserPromptSubmit", { prompt: "hello" }));
	assert.equal(outcome.block, true);
	assert.equal(outcome.reason, "stop right there");
});

test("other non-zero exits become warnings and never throw", async () => {
	const command = node("process.stderr.write('boom'); process.exit(3);");
	const hooks = runner({ PostToolUse: [{ command }] });
	const outcome = await hooks.run(payload("PostToolUse", { tool_name: "Read" }));
	assert.equal(outcome.block, undefined);
	assert.match(outcome.context ?? "", /Hook warning \(PostToolUse\)/);
	assert.match(outcome.context ?? "", /exit code 3/);
	assert.match(outcome.context ?? "", /boom/);
});

test("a hook that cannot start is a warning, not an exception", async () => {
	const hooks = runner({
		PostToolUseFailure: [{ command: "definitely-not-a-real-command-xyz" }],
	});
	const outcome = await hooks.run(payload("PostToolUseFailure", { tool_name: "Bash" }));
	assert.equal(outcome.block, undefined);
	assert.match(outcome.context ?? "", /Hook warning/);
});

test("a hook that hangs is killed at the timeout", async () => {
	const command = node("setTimeout(() => {}, 30000);");
	const hooks = runner({ Stop: [{ command, timeoutMs: 150 }] });
	const started = Date.now();
	const outcome = await hooks.run(payload("Stop"));
	const elapsed = Date.now() - started;

	assert.equal(outcome.block, undefined);
	assert.match(outcome.context ?? "", /timed out after 150ms/);
	assert.ok(elapsed < 5000, `hook should have been killed quickly, took ${elapsed}ms`);
});

test("plain text stdout becomes context", async () => {
	const command = node("process.stdout.write('hello from hook');");
	const hooks = runner({ SessionStart: [{ command }] });
	const outcome = await hooks.run(payload("SessionStart"));
	assert.equal(outcome.context, "hello from hook");
});

test("malformed JSON stdout is preserved as context instead of crashing", async () => {
	const command = node("process.stdout.write('{\"decision\":');");
	const hooks = runner({ SessionStart: [{ command }] });
	const outcome = await hooks.run(payload("SessionStart"));
	assert.equal(outcome.context, "{\"decision\":");
});

test("an unknown decision is reported as a warning", async () => {
	const command = node("process.stdout.write(JSON.stringify({decision:'maybe'}));");
	const hooks = runner({ SessionStart: [{ command }] });
	const outcome = await hooks.run(payload("SessionStart"));
	assert.equal(outcome.block, undefined);
	assert.match(outcome.context ?? "", /unknown decision "maybe"/);
});

test("tool matchers are pipe-separated regexes; non-matching tools skip the hook", async () => {
	const hooks = runner({
		PreToolUse: [{ matcher: "Edit|Write", command: BLOCK }],
	});
	assert.equal((await hooks.run(payload("PreToolUse", { tool_name: "Read" }))).block, undefined);
	const edit = await hooks.run(payload("PreToolUse", { tool_name: "Edit" }));
	assert.equal(edit.block, true);
	const write = await hooks.run(payload("PreToolUse", { tool_name: "Write" }));
	assert.equal(write.block, true);
});

test("session and stop events run even when a matcher is configured", async () => {
	const hooks = runner({
		SessionStart: [{ matcher: "Edit|Write", command: BLOCK }],
		Stop: [{ matcher: "NeverMatches", command: BLOCK }],
	});
	assert.equal((await hooks.run(payload("SessionStart"))).block, true);
	assert.equal((await hooks.run(payload("Stop"))).block, true);
});

test("stdin payload and ASSAY_* environment are provided to the hook", async () => {
	const code = `
const fs = require('fs');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify({
  decision: 'approve',
  context: [
    input.hook_event_name,
    input.tool_name,
    String(input.cwd === process.env.ASSAY_CWD),
    process.env.ASSAY_HOOK_EVENT,
    process.env.ASSAY_SESSION_ID,
    process.env.CUSTOM_HOOK_VALUE
  ].join('|')
}));
`;
	const hooks = runner(
		{ PreToolUse: [{ command: node(code) }] },
		{ env: { CUSTOM_HOOK_VALUE: "custom" } },
	);
	const outcome = await hooks.run(payload("PreToolUse", { tool_name: "Read" }));
	assert.equal(outcome.context, "PreToolUse|Read|true|PreToolUse|session-42|custom");
});

test("untrusted projects refuse to run hooks and report why", async () => {
	const hooks = runner({ PreToolUse: [{ command: BLOCK }] }, { trusted: false });
	assert.equal(hooks.has("PreToolUse"), false);
	const outcome = await hooks.run(payload("PreToolUse", { tool_name: "Bash" }));
	assert.equal(outcome.block, undefined);
	assert.match(outcome.context ?? "", /not trusted/);
	assert.match(outcome.context ?? "", /hooks were skipped/);
});

test("malformed hook config is reported and never throws", async () => {
	const malformed = {
		PostToolUse: [null, { command: "" }, "not-an-object"],
		Stop: "not-an-array",
	} as unknown as HooksConfig;
	const hooks = createHookRunner({ hooks: malformed, cwd, sessionId: "session-42" });

	assert.equal(hooks.has("PostToolUse"), true);
	assert.equal(hooks.has("Stop"), false);

	const outcome = await hooks.run(payload("PostToolUse", { tool_name: "Read" }));
	assert.equal(outcome.block, undefined);
	assert.equal((outcome.context ?? "").match(/malformed hook entry/g)?.length, 3);

	const stop = await hooks.run(payload("Stop"));
	assert.deepEqual(stop, {});
});

test("has() reflects configured events", () => {
	const hooks = runner({
		PreToolUse: [{ command: APPROVE_CONTEXT }],
		PostToolUse: [],
	});
	assert.equal(hooks.has("PreToolUse"), true);
	assert.equal(hooks.has("PostToolUse"), false);
	assert.equal(hooks.has("Stop"), false);
});

test("replacement is returned and contexts from multiple hooks are merged", async () => {
	const first = node(
		"process.stdout.write(JSON.stringify({decision:'approve',replacement:'rewritten',context:'a'}));",
	);
	const second = node(
		"process.stdout.write(JSON.stringify({decision:'approve',context:'b'}));",
	);
	const hooks = runner({ UserPromptSubmit: [{ command: first }, { command: second }] });
	const outcome = await hooks.run(payload("UserPromptSubmit", { prompt: "original" }));
	assert.equal(outcome.replacement, "rewritten");
	assert.equal(outcome.context, "a\nb");
});

test("the first blocking hook stops the chain", async () => {
	const first = node(
		"process.stdout.write(JSON.stringify({decision:'block',reason:'first',context:'one'}));",
	);
	const second = node("process.stdout.write(JSON.stringify({context:'two'}));");
	const hooks = runner({ PreToolUse: [{ command: first }, { command: second }] });
	const outcome = await hooks.run(payload("PreToolUse", { tool_name: "Bash" }));
	assert.equal(outcome.block, true);
	assert.equal(outcome.reason, "first");
	assert.equal(outcome.context, "one");
});
