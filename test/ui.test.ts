import test from "node:test";
import assert from "node:assert/strict";

import type { AgentEvent, AssistantMessage } from "../src/core/types.ts";
import {
	colorizeDiff,
	createRenderer,
	createTheme,
	colorDepth,
	formatCost,
	formatDuration,
	formatElapsed,
	formatTokens,
	formatToolLine,
	renderEditSummary,
	renderMarkdown,
	themeEnvironment,
} from "../src/ui/index.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface FakeStream {
	stream: NodeJS.WriteStream;
	output(): string;
}

function fakeStream(isTTY = false): FakeStream {
	let buffer = "";
	const stream = {
		isTTY,
		columns: 80,
		destroyed: false,
		write(chunk: string): boolean {
			buffer += chunk;
			return true;
		},
	};
	return {
		stream: stream as unknown as NodeJS.WriteStream,
		output: () => buffer,
	};
}

function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		model: "mock",
		provider: "mock",
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
		stopReason: "stop",
		timestamp: 0,
		...overrides,
	};
}

/** Run a scripted event list through a non-TTY renderer. */
function run(
	events: AgentEvent[],
	opts: { showThinking?: boolean; showCost?: boolean; toolDisplay?: "full" | "summary" | "turn" } = {},
): string {
	const fake = fakeStream(false);
	const renderer = createRenderer({
		stream: fake.stream,
		showThinking: opts.showThinking,
		showCost: opts.showCost,
		toolDisplay: opts.toolDisplay,
	});
	for (const event of events) renderer.handle(event);
	renderer.flush();
	return fake.output();
}

const plain = createTheme("none");

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

test("theme: none is identity, dark emits ANSI and keeps the text", () => {
	const off = createTheme("none");
	assert.equal(off.color, false);
	assert.equal(off.red("x"), "x");
	assert.equal(off.bold("x"), "x");

	const saved = { noColor: process.env.NO_COLOR, forceColor: process.env.FORCE_COLOR };
	delete process.env.NO_COLOR;
	delete process.env.FORCE_COLOR;
	try {
		const on = createTheme("dark", { COLORTERM: "truecolor" }, true);
		assert.equal(on.color, true);
		assert.match(on.red("danger"), /^\x1b\[[0-9;]*m/);
		assert.ok(on.red("danger").includes("danger"));
		assert.match(on.bold("title"), /\x1b\[1m/);

		const light = createTheme("light", { COLORTERM: "truecolor" }, true);
		assert.equal(light.color, true);
		assert.notEqual(light.cyan("x"), on.cyan("x"));
	} finally {
		if (saved.noColor === undefined) delete process.env.NO_COLOR;
		else process.env.NO_COLOR = saved.noColor;
		if (saved.forceColor === undefined) delete process.env.FORCE_COLOR;
		else process.env.FORCE_COLOR = saved.forceColor;
	}
});

test("theme: NO_COLOR disables auto, explicit theme and depth win", () => {
	const saved = process.env.NO_COLOR;
	process.env.NO_COLOR = "1";
	try {
		assert.equal(createTheme("auto", { NO_COLOR: "1" }, true).color, false);
		assert.equal(createTheme("dark", { NO_COLOR: "1" }, true).color, true);
		assert.equal(createTheme("auto", { NO_COLOR: "1", ASSAY_COLOR_DEPTH: "16" }, true).color, true);
	} finally {
		if (saved === undefined) delete process.env.NO_COLOR;
		else process.env.NO_COLOR = saved;
	}
});

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

test("markdown: nested unordered and ordered lists", () => {
	const out = renderMarkdown("- one\n  - two\n    - three\n1. first\n", plain);
	assert.equal(out, "• one\n  • two\n    • three\n1. first\n");
});

test("markdown: fenced code keeps the language and draws a closed box", () => {
	const out = renderMarkdown("```ts\nconst x = 1;\n```\n", plain, { width: 40 });
	const lines = out.trimEnd().split("\n");
	assert.equal(lines.length, 3);
	assert.match(lines[0] ?? "", /^ {2}┌─ ts /);
	assert.equal(lines[1], "  │ const x = 1;");
	assert.match(lines[2] ?? "", /^ {2}└─+$/);
});

test("markdown: an unclosed fence is closed for static rendering", () => {
	const out = renderMarkdown("```\nstill going\n", plain, { width: 40 });
	const lines = out.trimEnd().split("\n");
	assert.equal(lines.length, 3);
	assert.match(lines[0] ?? "", /^ {2}┌──+/);
	assert.equal(lines[1], "  │ still going");
	assert.match(lines[2] ?? "", /^ {2}└─+$/);
});

test("markdown: inline code, bold and links become plain text", () => {
	assert.equal(renderMarkdown("Use `npm test` and **bold** text.\n", plain), "Use npm test and bold text.\n");
	assert.equal(renderMarkdown("[docs](https://x.dev)\n", plain), "docs (https://x.dev)\n");
	assert.equal(renderMarkdown("**a `b` c**\n", plain), "a b c\n");
});

test("markdown: headings, quotes and rules", () => {
	assert.equal(renderMarkdown("## Title\n", plain), "Title\n");
	assert.equal(renderMarkdown("> careful\n", plain), "│ careful\n");
	const hr = renderMarkdown("---\n", plain, { width: 30 });
	assert.equal(hr.trimEnd(), "─".repeat(30));
});

test("markdown: color theme still contains the readable text", () => {
	const saved = { noColor: process.env.NO_COLOR, forceColor: process.env.FORCE_COLOR };
	delete process.env.NO_COLOR;
	delete process.env.FORCE_COLOR;
	try {
		const theme = createTheme("dark", { COLORTERM: "truecolor" }, true);
		const out = renderMarkdown("Use `npm test` now\n", theme);
		assert.ok(out.includes("npm test"));
		assert.ok(out.includes("\x1b["));
	} finally {
		if (saved.noColor === undefined) delete process.env.NO_COLOR;
		else process.env.NO_COLOR = saved.noColor;
		if (saved.forceColor === undefined) delete process.env.FORCE_COLOR;
		else process.env.FORCE_COLOR = saved.forceColor;
	}
});

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

test("diff: colorization off is identity", () => {
	const diff = "--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-old\n+new\n";
	assert.equal(colorizeDiff(diff, plain), diff);
});

test("diff: colorization on marks file headers, hunks, additions and removals", () => {
	const saved = { noColor: process.env.NO_COLOR, forceColor: process.env.FORCE_COLOR };
	delete process.env.NO_COLOR;
	delete process.env.FORCE_COLOR;
	try {
		const theme = createTheme("dark", { COLORTERM: "truecolor" }, true);
		const diff = "--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-old\n+new\n";
		const out = colorizeDiff(diff, theme);
		const fg = "\\x1b\\[38;2;[0-9;]+m";
		assert.match(out, /\x1b\[1m--- a\/x\.ts/);
		assert.match(out, new RegExp(`${fg}\\+new`));
		assert.match(out, new RegExp(`${fg}-old`));
		assert.match(out, new RegExp(`${fg}@@`));
		assert.ok(out.endsWith("\n"));
	} finally {
		if (saved.noColor === undefined) delete process.env.NO_COLOR;
		else process.env.NO_COLOR = saved.noColor;
		if (saved.forceColor === undefined) delete process.env.FORCE_COLOR;
		else process.env.FORCE_COLOR = saved.forceColor;
	}
});

test("diff: edit summary reports path and counts", () => {
	assert.equal(renderEditSummary("src/app.ts", 12, 3, plain), "Edit(src/app.ts) +12 −3");
});

// ---------------------------------------------------------------------------
// Formatters
// ---------------------------------------------------------------------------

test("formatters: duration", () => {
	assert.equal(formatDuration(12), "12ms");
	assert.equal(formatDuration(999), "999ms");
	assert.equal(formatDuration(1500), "1.5s");
	assert.equal(formatDuration(65_000), "1m 05s");
	assert.equal(formatDuration(3_600_000), "1h");
	assert.equal(formatDuration(-5), "0ms");
});

test("formatters: tokens", () => {
	assert.equal(formatTokens(999), "999");
	assert.equal(formatTokens(1000), "1k");
	assert.equal(formatTokens(12_400), "12.4k");
	assert.equal(formatTokens(1_800), "1.8k");
	assert.equal(formatTokens(1_200_000), "1.2M");
	assert.equal(formatTokens(0), "0");
});

test("formatters: cost", () => {
	assert.equal(formatCost(0.042), "$0.042");
	assert.equal(formatCost(0), "$0.000");
	assert.equal(formatCost(0.0004), "$0.0004");
	assert.equal(formatCost(0.00004), "$0.00004");
	assert.equal(formatCost(1.5), "$1.50");
	assert.equal(formatCost(undefined), "$0.000");
});

test("formatToolLine puts the summary in parentheses", () => {
	assert.equal(formatToolLine("Read", "src/app.ts", plain), "⏺ Read(src/app.ts)");
	assert.equal(formatToolLine("Bash", "", plain), "⏺ Bash");
});

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------

test("renderer: non-TTY scripted run produces stable plain lines", () => {
	const message = assistant();
	const usage = { input: 12_400, output: 1_800, cacheRead: 0, cacheWrite: 0, cost: 0.042 };
	const events: AgentEvent[] = [
		{ type: "agent_start" },
		{ type: "message_start", message },
		{ type: "message_update", delta: { type: "text_delta", text: "I'll read it.\n" }, message },
		{ type: "message_end", message },
		{
			type: "tool_start",
			toolCallId: "t1",
			name: "Read",
			arguments: { file_path: "src/app.ts" },
			summary: "src/app.ts",
		},
		{
			type: "tool_end",
			toolCallId: "t1",
			name: "Read",
			result: { content: [{ type: "text", text: "..." }], details: { lines: 42 } },
			isError: false,
			durationMs: 12,
		},
		{ type: "turn_end", message, toolResults: [] },
		{ type: "agent_end", messages: [message], usage, turns: 3 },
	];

	const fake = fakeStream(false);
	const renderer = createRenderer({ stream: fake.stream });
	renderer.userMessage("read src/app.ts");
	for (const event of events) renderer.handle(event);
	renderer.flush();

	const expected = [
		"▌ read src/app.ts",
		"",
		"I'll read it.",
		"",
		"⏺ Read(src/app.ts)",
		"  ⎿ ✔ 42 lines · 12ms",
		"",
		"── 3 turns · 12.4k in / 1.8k out · $0.042 ──",
		"",
	].join("\n");

	assert.equal(fake.output(), expected);
	assert.ok(!fake.output().includes("\x1b"), "non-TTY output must never contain ANSI");
	assert.deepEqual(renderer.usage(), usage);
});

test("renderer: an injected color theme is stripped on a pipe", () => {
	const saved = { noColor: process.env.NO_COLOR, forceColor: process.env.FORCE_COLOR };
	delete process.env.NO_COLOR;
	delete process.env.FORCE_COLOR;
	try {
		const fake = fakeStream(false);
		const renderer = createRenderer({ stream: fake.stream, theme: createTheme("dark") });
		renderer.userMessage("hi");
		renderer.info("note");
		renderer.flush();
		assert.ok(!fake.output().includes("\x1b"));
	} finally {
		if (saved.noColor === undefined) delete process.env.NO_COLOR;
		else process.env.NO_COLOR = saved.noColor;
		if (saved.forceColor === undefined) delete process.env.FORCE_COLOR;
		else process.env.FORCE_COLOR = saved.forceColor;
	}
});

test("renderer: tool errors are red, truncated, and indented", () => {
	const text = run([
		{ type: "agent_start" },
		{
			type: "tool_start",
			toolCallId: "t2",
			name: "Bash",
			arguments: { command: "false" },
			summary: "false",
		},
		{
			type: "tool_end",
			toolCallId: "t2",
			name: "Bash",
			result: {
				content: [{ type: "text", text: "boom\nmore\nthree\nfour\nfive" }],
				isError: true,
			},
			isError: true,
			durationMs: 7,
		},
	]);

	const expected = [
		"⏺ Bash(false)",
		"  ⎿ Error: boom",
		"    more",
		"    three",
		"    … 2 more lines",
		"",
	].join("\n");

	assert.equal(text, expected);
	assert.ok(!text.includes("\x1b"));
});

test("renderer: thinking is hidden unless asked for", () => {
	const message = assistant();
	const thinkingEvents: AgentEvent[] = [
		{ type: "message_start", message },
		{ type: "message_update", delta: { type: "thinking_delta", text: "I should look.\nThen more.\n" }, message },
		{ type: "message_end", message },
	];

	assert.equal(run(thinkingEvents), "");
	assert.equal(run(thinkingEvents, { showThinking: true }), "∴ I should look.\n  Then more.\n");
});

test("renderer: code fences stream line by line and close once", () => {
	const message = assistant();
	const text = run([
		{ type: "message_start", message },
		{ type: "message_update", delta: { type: "text_delta", text: "```ts\n" }, message },
		{ type: "message_update", delta: { type: "text_delta", text: "const x = 1;\n" }, message },
		{ type: "message_update", delta: { type: "text_delta", text: "const y = 2;\n```\n" }, message },
		{ type: "message_end", message },
	]);

	const lines = text.split("\n");
	assert.match(lines[0] ?? "", /^ {2}┌─ ts /);
	assert.equal(lines[1], "  │ const x = 1;");
	assert.equal(lines[2], "  │ const y = 2;");
	assert.match(lines[3] ?? "", /^ {2}└─+$/);
	assert.equal(lines[4], "");
});

test("renderer: TTY rewrites the running tool line in place", () => {
	const fake = fakeStream(true);
	const renderer = createRenderer({ stream: fake.stream, theme: plain });
	renderer.handle({
		type: "tool_start",
		toolCallId: "t3",
		name: "Read",
		arguments: { file_path: "a.ts" },
		summary: "a.ts",
	});
	renderer.handle({
		type: "tool_end",
		toolCallId: "t3",
		name: "Read",
		result: { content: [{ type: "text", text: "..." }], details: { lines: 3 } },
		isError: false,
		durationMs: 5,
	});
	renderer.flush();

	const out = fake.output();
	assert.ok(out.includes("\r\x1b[2K"), "the live line is erased before the result");
	assert.ok(out.includes("⏺ Read(a.ts) …"), "the running line has a dim placeholder");
	assert.ok(out.includes("⏺ Read(a.ts)\n  ⎿ ✔ 3 lines · 5ms\n"));
	assert.ok(out.endsWith("\n"), "flush leaves the cursor at the start of a line");
});

test("renderer: agent_end without cost omits the cost segment", () => {
	const message = assistant();
	const text = run(
		[
			{ type: "agent_start" },
			{ type: "agent_end", messages: [message], usage: { input: 1000, output: 250, cacheRead: 0, cacheWrite: 0 }, turns: 1 },
		],
		{ showCost: false },
	);
	assert.equal(text, "── 1 turn · 1k in / 250 out ──\n");
});

test("renderer: info and warn lines are plain on a pipe", () => {
	const fake = fakeStream(false);
	const renderer = createRenderer({ stream: fake.stream });
	renderer.info("Compacting conversation…");
	renderer.warn("hook failed");
	renderer.error("bad\nworse\nworst\nfourth");
	renderer.flush();

	assert.equal(
		fake.output(),
		["· Compacting conversation…", "⚠ hook failed", "✖ bad", "  worse", "  worst", "  … 1 more line", ""].join("\n"),
	);
});

test("renderer: summary mode prints one line per tool call", () => {
	const text = run(
		[
			{ type: "agent_start" },
			{ type: "tool_start", toolCallId: "s1", name: "Read", arguments: { file_path: "a.ts" }, summary: "a.ts" },
			{
				type: "tool_end",
				toolCallId: "s1",
				name: "Read",
				result: { content: [{ type: "text", text: "..." }], details: { lines: 7 } },
				isError: false,
				durationMs: 12,
			},
		],
		{ toolDisplay: "summary" },
	);

	assert.match(text, /⏺ Read\(a\.ts\) ✔ 7 lines/);
	assert.doesNotMatch(text, /⎿/, "no second result line");
});

test("renderer: turn mode collapses tools into one summary line", () => {
	const text = run(
		[
			{ type: "agent_start" },
			{ type: "tool_start", toolCallId: "t1", name: "Read", arguments: { file_path: "a.ts" }, summary: "a.ts" },
			{
				type: "tool_end",
				toolCallId: "t1",
				name: "Read",
				result: { content: [{ type: "text", text: "..." }], details: { lines: 7 } },
				isError: false,
				durationMs: 12,
			},
			{ type: "tool_start", toolCallId: "t2", name: "Bash", arguments: { command: "ls" }, summary: "ls" },
			{
				type: "tool_end",
				toolCallId: "t2",
				name: "Bash",
				result: { content: [{ type: "text", text: "" }], details: { exitCode: 0 } },
				isError: false,
				durationMs: 30,
			},
			{ type: "turn_end", message: assistant(), toolResults: [] },
		],
		{ toolDisplay: "turn" },
	);

	assert.doesNotMatch(text, /⏺ Read\(/);
	assert.match(text, /2 tools/);
	assert.match(text, /Read, Bash/);
});

test("ui: elapsed time switches to minutes after 60s", () => {
	assert.equal(formatElapsed(0), "0s");
	assert.equal(formatElapsed(9), "9s");
	assert.equal(formatElapsed(60), "1m 00s");
	assert.equal(formatElapsed(754), "12m 34s");
	assert.equal(formatElapsed(3725), "1h 02m");
});

test("theme: colour depth falls back to 256 and 16 colours", () => {
	assert.equal(colorDepth({ COLORTERM: "truecolor" }, "linux"), "truecolor");
	assert.equal(colorDepth({ TERM: "xterm-256color" }, "linux"), "256");
	assert.equal(colorDepth({ TERM: "xterm" }, "linux"), "16");
	assert.equal(colorDepth({ TERM: "xterm-256color" }, "win32"), "16", "legacy consoles drop 38;5;n");
	assert.equal(colorDepth({ TERM: "xterm-256color", WT_SESSION: "x" }, "win32"), "truecolor");
	assert.equal(colorDepth({ TERM: "xterm", ASSAY_COLOR_DEPTH: "256" }, "win32"), "256");

	const theme = createTheme("dark", { TERM: "xterm" }, true);
	assert.equal(theme.red("x"), "\x1b[31mx\x1b[39m");
	assert.equal(theme.green("x"), "\x1b[32mx\x1b[39m");

	const rich = createTheme("dark", { COLORTERM: "truecolor" }, true);
	assert.match(rich.green("x"), /^\x1b\[38;2;105;219;124m/);
});

test("renderer: added/removed counts keep green/red on a 16-colour terminal", () => {
	const fake = fakeStream(true);
	const renderer = createRenderer({
		stream: fake.stream,
		theme: createTheme("dark", { TERM: "xterm" }, true),
		width: 100,
	});
	renderer.handle({
		type: "tool_start",
		toolCallId: "c1",
		name: "Edit",
		arguments: { path: "a.ts" },
		summary: "a.ts",
	});
	renderer.handle({
		type: "tool_end",
		toolCallId: "c1",
		name: "Edit",
		result: {
			content: [{ type: "text", text: "ok" }],
			details: { path: "a.ts", added: 3, removed: 1 },
		},
		isError: false,
		durationMs: 8,
	});
	renderer.flush();

	const out = fake.output();
	assert.match(out, /\x1b\[32m\+3\x1b\[39m/);
	assert.match(out, /\x1b\[31m−1\x1b\[39m/);
});

test("theme: ui.color=always beats NO_COLOR, never beats FORCE_COLOR", () => {
	const env = themeEnvironment("always", { NO_COLOR: "1" });
	assert.equal(createTheme("auto", env, true).color, true);

	const off = themeEnvironment("never", { FORCE_COLOR: "1" });
	assert.equal(createTheme("auto", off, true).color, false);

	assert.deepEqual(themeEnvironment("auto", { NO_COLOR: "1" }), { NO_COLOR: "1" });
});

test("renderer: TodoWrite prints a checklist with progress", () => {
	const text = run([
		{ type: "agent_start" },
		{ type: "tool_start", toolCallId: "td", name: "TodoWrite", arguments: {}, summary: "TodoWrite(3 items)" },
		{
			type: "tool_end",
			toolCallId: "td",
			name: "TodoWrite",
			result: {
				content: [{ type: "text", text: "ok" }],
				details: {
					todos: [
						{ content: "read the parser", status: "completed" },
						{ content: "write the failing test", status: "in_progress" },
						{ content: "implement the fix", status: "pending" },
					],
				},
			},
			isError: false,
			durationMs: 2,
		},
	]);

	assert.match(text, /✔ 1\. read the parser/);
	assert.match(text, /→ 2\. write the failing test/);
	assert.match(text, /· 3\. implement the fix/);
	assert.match(text, /1\/3 done/);
});

test("renderer: Edit shows a capped mini diff under the result", () => {
	const diff = [
		"--- a/a.ts",
		"+++ b/a.ts",
		"@@ -1,2 +1,2 @@",
		"-const old = 1;",
		"+const value = 2;",
		" ctx",
		"+extra 1",
		"+extra 2",
		"+extra 3",
		"+extra 4",
		"+extra 5",
		"+extra 6",
		"+extra 7",
	].join("\n");
	const text = run([
		{ type: "agent_start" },
		{ type: "tool_start", toolCallId: "e1", name: "Edit", arguments: { path: "a.ts" }, summary: "a.ts" },
		{
			type: "tool_end",
			toolCallId: "e1",
			name: "Edit",
			result: { content: [{ type: "text", text: "ok" }], details: { path: "a.ts", added: 9, removed: 1, diff } },
			isError: false,
			durationMs: 5,
		},
	]);

	assert.match(text, /-const old = 1;/);
	assert.match(text, /\+const value = 2;/);
	assert.match(text, /more lines/, "the tail is collapsed");
	assert.ok(!text.includes("extra 7"), "only the first eight lines are shown");
});

test("renderer: a streamed markdown table is buffered and aligned", () => {
	const fake = fakeStream(false);
	const renderer = createRenderer({ stream: fake.stream, width: 60 });
	renderer.handle({
		type: "message_update",
		message: assistant(),
		delta: { type: "text_delta", text: "| name | value |\n| --- | --- |\n| alpha | 1 |\n\n" },
	});
	renderer.handle({ type: "message_end", message: assistant() });
	renderer.flush();

	const text = fake.output();
	assert.ok(text.includes("name"), text);
	assert.ok(text.includes("alpha"));
	assert.ok(!text.includes("| ---"), "separator is rendered, not dumped");
});
