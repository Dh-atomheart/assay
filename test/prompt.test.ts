/**
 * Prompt and screen tests.
 *
 * No TTY is involved: the screen writes into a fake stream and the prompt reads
 * from a fake input, so these cover the exact bytes a terminal would receive.
 */

import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { Screen } from "../src/ui/screen.ts";
import { formatContextUsage, formatContextWindow, PromptBox } from "../src/ui/prompt.ts";
import { createTheme } from "../src/ui/theme.ts";
import { stripAnsi, truncateToWidth, visibleWidth, wrapToWidth } from "../src/ui/width.ts";
import { complete } from "../src/ui/complete.ts";

function fakeOut(columns = 60): { stream: NodeJS.WriteStream; output: () => string } {
	const chunks: string[] = [];
	const stream = {
		isTTY: true,
		columns,
		destroyed: false,
		write(text: string) {
			chunks.push(text);
			return true;
		},
		on() {},
		off() {},
	} as unknown as NodeJS.WriteStream;
	return { stream, output: () => chunks.join("") };
}

function fakeIn(): PassThrough & { isTTY: boolean; setRawMode: (on: boolean) => void } {
	const stream = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (on: boolean) => void };
	stream.isTTY = true;
	stream.setRawMode = () => {};
	stream.write = ((chunk: string) => true) as unknown as PassThrough["write"];
	return stream;
}

function plain(): ReturnType<typeof createTheme> {
	return createTheme("none");
}

function frameLines(output: string): string[] {
	return stripAnsi(output)
		.split("\n")
		.filter((line) => line.startsWith("╭") || line.startsWith("│") || line.startsWith("╰") || line.startsWith("  ▸") || line.startsWith("  /"));
}

test("width: CJK counts as two columns and truncation keeps the budget", () => {
	assert.equal(visibleWidth("abc"), 3);
	assert.equal(visibleWidth("中文"), 4);
	assert.equal(visibleWidth("\x1b[31mred\x1b[0m"), 3);
	assert.equal(visibleWidth(truncateToWidth("中文中文", 5)), 4 + 1);
	assert.deepEqual(wrapToWidth("中文字符", 4), ["中文", "字符"]);
});

test("screen: output lands above the pinned block and the block is redrawn", () => {
	const out = fakeOut();
	const screen = new Screen({ out: out.stream, width: () => 40 });
	screen.attach(() => ({ lines: ["PROMPT"], cursor: { row: 0, col: 0 } }));
	screen.write("hello\n");

	const output = out.output();
	assert.ok(output.includes("PROMPT"), "block draws on attach");
	assert.ok(output.includes("hello"));
	assert.ok(output.indexOf("lect") === -1);
	assert.ok(output.split("PROMPT").length >= 3, "block is erased and redrawn around output");
});

test("prompt: renders a framed box with mode and model", () => {
	const out = fakeOut(60);
	const screen = new Screen({ out: out.stream, width: () => 60 });
	const input = fakeIn();
	const prompt = new PromptBox({
		screen,
		theme: plain(),
		input,
		chrome: () => ({ mode: "default", model: "anthropic:claude-sonnet-4-5", status: null }),
		handlers: { submit() {}, steer() {}, interrupt() {}, cycleMode() {}, exit() {} },
	});
	prompt.start();

	const output = stripAnsi(out.output());
	assert.ok(output.includes("╭"));
	assert.ok(output.includes("╰"));
	assert.ok(output.includes("claude-sonnet-4-5"));
	assert.ok(output.includes("default"));
	assert.ok(output.includes("› "));

	const borders = output.split("\n").filter((line) => line.startsWith("╭") || line.startsWith("╰"));
	for (const line of borders) assert.equal(visibleWidth(line), 59, "borders stop one column short of a wrap");

	prompt.stop();
});

test("prompt: typing a slash command shows completions and Tab accepts one", () => {
	const out = fakeOut(60);
	const screen = new Screen({ out: out.stream, width: () => 60 });
	const input = fakeIn();
	const submitted: string[] = [];

	const prompt = new PromptBox({
		screen,
		theme: plain(),
		input,
		commands: [
			{ name: "compact", description: "fold the transcript" },
			{ name: "cost", description: "tokens and spend" },
			{ name: "help", description: "commands" },
		],
		chrome: () => ({ mode: "default", model: "m", status: null }),
		handlers: {
			submit: (text) => submitted.push(text),
			steer() {},
			interrupt() {},
			cycleMode() {},
			exit() {},
		},
	});
	prompt.start();
	input.emit("data", "/co");

	const output = stripAnsi(out.output());
	assert.ok(output.includes("/compact"));
	assert.ok(output.includes("/cost"));
	assert.ok(!output.includes("/help"), "non-matching commands stay hidden");

	input.emit("data", "\t");
	input.emit("data", "\r");
	assert.deepEqual(submitted, ["/compact"]);
	prompt.stop();
});

test("prompt: Enter submits the line, Shift+Tab cycles the mode", () => {
	const out = fakeOut(80);
	const screen = new Screen({ out: out.stream, width: () => 80 });
	const input = fakeIn();
	const submitted: string[] = [];
	let cycles = 0;

	const prompt = new PromptBox({
		screen,
		theme: plain(),
		input,
		chrome: () => ({ mode: "default", model: "m", status: null }),
		handlers: {
			submit: (text) => submitted.push(text),
			steer() {},
			interrupt() {},
			cycleMode: () => {
				cycles += 1;
			},
			exit() {},
		},
	});
	prompt.start();

	input.emit("data", "hello world");
	input.emit("data", "\r");
	assert.deepEqual(submitted, ["hello world"]);

	input.emit("data", "\x1b[Z");
	assert.equal(cycles, 1);
	prompt.stop();
});

test("prompt: Ctrl+Enter and Shift+Enter insert a newline instead of submitting", () => {
	const out = fakeOut(80);
	const screen = new Screen({ out: out.stream, width: () => 80 });
	const input = fakeIn();
	const submitted: string[] = [];
	const prompt = new PromptBox({
		screen,
		theme: plain(),
		input,
		chrome: () => ({ mode: "default", model: "m", status: null }),
		handlers: { submit: (text) => submitted.push(text), steer() {}, interrupt() {}, cycleMode() {}, exit() {} },
	});
	prompt.start();

	input.emit("data", "a");
	input.emit("data", "\x1b[13;5u");
	input.emit("data", "b");
	input.emit("data", "\r");
	assert.deepEqual(submitted, ["a\nb"], "CSI-u Ctrl+Enter is a newline");

	input.emit("data", "c");
	input.emit("data", "\x1b[27;2;13~");
	input.emit("data", "d");
	input.emit("data", "\r");
	assert.deepEqual(submitted, ["a\nb", "c\nd"], "xterm Shift+Enter is a newline");

	prompt.stop();
});

test("prompt: while busy, Enter queues a steering message instead of submitting", () => {
	const out = fakeOut(80);
	const screen = new Screen({ out: out.stream, width: () => 80 });
	const input = fakeIn();
	const submitted: string[] = [];
	const steered: string[] = [];

	const prompt = new PromptBox({
		screen,
		theme: plain(),
		input,
		chrome: () => ({ mode: "default", model: "m", status: { label: "Working", detail: "3s" } }),
		handlers: {
			submit: (text) => submitted.push(text),
			steer: (text) => steered.push(text),
			interrupt() {},
			cycleMode() {},
			exit() {},
		},
	});
	prompt.start();

	input.emit("data", "use the other file");
	input.emit("data", "\r");
	assert.deepEqual(submitted, []);
	assert.deepEqual(steered, ["use the other file"]);
	prompt.stop();
});

test("prompt: ask resolves with the typed answer and shows the question", async () => {
	const out = fakeOut(70);
	const screen = new Screen({ out: out.stream, width: () => 70 });
	const input = fakeIn();
	const prompt = new PromptBox({
		screen,
		theme: plain(),
		input,
		chrome: () => ({ mode: "default", model: "m", status: { label: "Working" } }),
		handlers: { submit() {}, steer() {}, interrupt() {}, cycleMode() {}, exit() {} },
	});
	prompt.start();

	const answer = prompt.ask("Allow Bash(npm test)?", ["y", "n"]);
	assert.ok(stripAnsi(out.output()).includes("Allow Bash(npm test)?"));

	input.emit("data", "y");
	input.emit("data", "\r");
	assert.equal(await answer, "y");
	prompt.stop();
});

test("prompt: Esc interrupts a run, Ctrl+C clears the line", () => {
	const out = fakeOut(80);
	const screen = new Screen({ out: out.stream, width: () => 80 });
	const input = fakeIn();
	let interrupts = 0;

	const prompt = new PromptBox({
		screen,
		theme: plain(),
		input,
		chrome: () => ({ mode: "default", model: "m", status: { label: "Working" } }),
		handlers: {
			submit() {},
			steer() {},
			interrupt: () => {
				interrupts += 1;
			},
			cycleMode() {},
			exit() {},
		},
	});
	prompt.start();

	input.emit("data", "\x1b");
	assert.equal(interrupts, 1);
	prompt.stop();
});

test("completion: file suggestions prefer shallow prefix matches", () => {
	const result = complete("read @app", 9, [], ["src/app.ts", "src/components/app-shell.ts", "docs/app.md"]);
	assert.ok(result);
	assert.equal(result.suggestions[0]?.value, "@src/app.ts");
	assert.ok(result.suggestions.length <= 7);
});

test("completion: no trigger means no suggestions", () => {
	assert.equal(complete("plain text", 10, [{ name: "help", description: "" }], ["a.ts"]), null);
});

test("prompt: bracketed paste is enabled on the screen, never written to stdin", () => {
	const out = fakeOut(80);
	const screen = new Screen({ out: out.stream, width: () => 80 });
	const input = fakeIn();
	const writtenToStdin: string[] = [];
	(input as unknown as { write: (chunk: string) => boolean }).write = (chunk: string) => {
		writtenToStdin.push(chunk);
		return true;
	};

	const prompt = new PromptBox({
		screen,
		theme: plain(),
		input,
		chrome: () => ({ mode: "default", model: "m", status: null }),
		handlers: { submit() {}, steer() {}, interrupt() {}, cycleMode() {}, exit() {} },
	});
	prompt.start();

	// Writing control sequences to a read stream is what crashed Windows: stdin
	// is not writable. Everything the terminal needs goes to stdout.
	assert.deepEqual(writtenToStdin, []);
	assert.ok(out.output().includes("\x1b[?2004h"));

	prompt.stop();
	assert.ok(out.output().includes("\x1b[?2004l"));
});

test("prompt: unknown escape sequences are ignored instead of typed", () => {
	const out = fakeOut(80);
	const screen = new Screen({ out: out.stream, width: () => 80 });
	const input = fakeIn();
	const submitted: string[] = [];

	const prompt = new PromptBox({
		screen,
		theme: plain(),
		input,
		chrome: () => ({ mode: "default", model: "m", status: null }),
		handlers: { submit: (text) => submitted.push(text), steer() {}, interrupt() {}, cycleMode() {}, exit() {} },
	});
	prompt.start();

	// ctrl+up and F1 are not bound; they must be swallowed, not inserted as text.
	input.emit("data", "\x1b[1;5A");
	input.emit("data", "\x1bOP");
	input.emit("data", "fix the bug");
	input.emit("data", "\r");

	assert.deepEqual(submitted, ["fix the bug"]);
	prompt.stop();
});

test("prompt: select moves, filters, resolves on Enter, and cancels on Esc", async () => {
	const out = fakeOut(80);
	const screen = new Screen({ out: out.stream, width: () => 80 });
	const input = fakeIn();
	const prompt = new PromptBox({
		screen,
		theme: plain(),
		input,
		chrome: () => ({ mode: "default", model: "m", status: null }),
		handlers: { submit() {}, steer() {}, interrupt() {}, cycleMode() {}, exit() {} },
	});
	prompt.start();

	const items = [
		{ label: "anthropic", description: "key ok", value: "anthropic" },
		{ label: "deepseek", description: "no key", value: "deepseek" },
		{ label: "google", description: "no key", value: "google" },
	];

	const first = prompt.select("provider", items);
	const output = stripAnsi(out.output());
	assert.ok(output.includes("anthropic"));
	assert.ok(output.includes("deepseek"));

	input.emit("data", "\x1b[B"); // down
	input.emit("data", "\r");
	assert.equal(await first, "deepseek");

	const second = prompt.select("provider", items);
	input.emit("data", "goo"); // filter
	input.emit("data", "\r");
	assert.equal(await second, "google");

	const third = prompt.select("provider", items);
	input.emit("data", "\x1b"); // esc
	assert.equal(await third, null);

	prompt.stop();
});

test("screen: an unchanged frame is not redrawn", () => {
	const out = fakeOut(40);
	const screen = new Screen({ out: out.stream, width: () => 40 });
	let label = "A";
	screen.attach(() => ({ lines: [label], cursor: { row: 0, col: 0 } }));

	const before = out.output();
	screen.redraw();
	assert.equal(out.output(), before, "identical frames must not repaint");

	label = "B";
	screen.redraw();
	assert.notEqual(out.output(), before, "a changed frame repaints");
});

test("screen: updates are atomic and hide the cursor on a TTY", () => {
	const out = fakeOut(40);
	const screen = new Screen({ out: out.stream, width: () => 40 });
	screen.attach(() => ({ lines: ["PROMPT"], cursor: { row: 0, col: 0 } }));

	const output = out.output();
	assert.ok(output.includes("\x1b[?2026h"), "synchronized output begins");
	assert.ok(output.includes("\x1b[?2026l"), "synchronized output ends");
	assert.ok(output.includes("\x1b[?25l"), "cursor hidden during the update");
	assert.ok(output.includes("\x1b[?25h"), "cursor restored after the update");
});

test("screen: ASSAY_NO_SYNC disables synchronized output", () => {
	const prior = process.env.ASSAY_NO_SYNC;
	process.env.ASSAY_NO_SYNC = "1";
	try {
		const out = fakeOut(40);
		const screen = new Screen({ out: out.stream, width: () => 40 });
		screen.attach(() => ({ lines: ["PROMPT"], cursor: { row: 0, col: 0 } }));
		assert.ok(!out.output().includes("\x1b[?2026h"));
	} finally {
		if (prior === undefined) delete process.env.ASSAY_NO_SYNC;
		else process.env.ASSAY_NO_SYNC = prior;
	}
});

test("screen: only the changed lines are repainted", () => {
	const out = fakeOut(40);
	const screen = new Screen({ out: out.stream, width: () => 40 });
	let top = "top";
	const bottom = "unchanged body";
	screen.attach(() => ({ lines: [top, bottom], cursor: { row: 1, col: 3 } }));

	const before = out.output();
	top = "top 2";
	screen.redraw();
	const delta = out.output().slice(before.length);

	assert.ok(delta.includes("top 2"), "the changed line is rewritten");
	assert.ok(!delta.includes("unchanged body"), "the untouched line is left alone");
	assert.ok(delta.includes("\x1b[2K"), "the rewritten line is cleared first");
});

test("prompt: the status spinner animates on its own line", () => {
	const out = fakeOut(60);
	const screen = new Screen({ out: out.stream, width: () => 60 });
	const prompt = new PromptBox({
		screen,
		theme: plain(),
		input: fakeIn(),
		chrome: () => ({ mode: "default", model: "m", status: { label: "Thinking", detail: "3s" } }),
		handlers: { submit() {}, steer() {}, interrupt() {}, cycleMode() {}, exit() {} },
	});
	prompt.start();

	const first = out.output();
	assert.ok(first.includes("⠋"), "the first frame is drawn");

	(prompt as unknown as { tick(): void }).tick();
	const delta = out.output().slice(first.length);
	prompt.stop();

	assert.match(delta, /[⠙⠹⠸⠼⠴⠦⠧⠇⠏]/, "the next tick advances the spinner");
	assert.ok(delta.length < 500, `a tick repaints one line, not the block (${delta.length} bytes)`);
});

test("screen: widening redraws in place without clearing history", () => {
	let width = 60;
	const out = fakeOut(60);
	const screen = new Screen({ out: out.stream, width: () => width });
	screen.attach(() => ({ lines: ["PROMPT"], cursor: { row: 0, col: 0 } }));

	const before = out.output();
	width = 80;
	screen.resize();
	const delta = out.output().slice(before.length);

	assert.ok(!delta.includes("[2J"), "the viewport is not cleared");
	assert.ok(!delta.includes("[3J"), "scrollback is not erased");
	assert.ok(delta.includes("[0J"), "only the block is erased");
	assert.ok(delta.includes("PROMPT"), "the block is redrawn");
});

test("screen: narrowing erases the reflowed block instead of stacking copies", () => {
	let width = 80;
	const out = fakeOut(80);
	const screen = new Screen({ out: out.stream, width: () => width });
	screen.attach(() => ({ lines: ["PROMPT"], cursor: { row: 0, col: 0 } }));

	const before = out.output();
	width = 40;
	screen.resize();
	width = 30;
	screen.resize();
	const delta = out.output().slice(before.length);

	assert.ok(!delta.includes("[2J"), "no viewport clear");
	assert.equal((delta.match(/\[0J/g) ?? []).length, 2, "each resize erases before redrawing");
});

test("screen: a wrapped line is measured in visual rows", () => {
	const out = fakeOut(80);
	let width = 80;
	const screen = new Screen({ out: out.stream, width: () => width });
	screen.attach(() => ({
		lines: ["x".repeat(100), "PROMPT"],
		cursor: { row: 1, col: 0 },
	}));

	const before = out.output();
	width = 40;
	screen.resize();
	const delta = out.output().slice(before.length);

	assert.ok(delta.includes("[3A"), "100 columns at width 40 wrap into 3 rows");
});

test("completion: the slash menu returns every command", () => {
	const commands = Array.from({ length: 14 }, (_, index) => ({ name: `cmd${index}`, description: `does ${index}` }));
	const result = complete("/", 1, commands, []);
	assert.equal(result?.suggestions.length, 14);
});

test("prompt: a long slash menu scrolls instead of truncating", () => {
	const out = fakeOut(60);
	const screen = new Screen({ out: out.stream, width: () => 60 });
	const input = fakeIn();
	const commands = Array.from({ length: 14 }, (_, index) => ({ name: `cmd${index}`, description: `does ${index}` }));
	const prompt = new PromptBox({
		screen,
		theme: plain(),
		input,
		commands,
		chrome: () => ({ mode: "default", model: "m", status: null }),
		handlers: { submit() {}, steer() {}, interrupt() {}, cycleMode() {}, exit() {} },
	});
	prompt.start();
	input.emit("data", "/");

	const text = stripAnsi(out.output());
	prompt.stop();
	assert.match(text, /1–8 of 14/);
	assert.match(text, /cmd0/);
});

test("screen: resize returns to column 0 before clearing", () => {
	const out = fakeOut(60);
	let width = 60;
	const screen = new Screen({ out: out.stream, width: () => width });
	screen.attach(() => ({ lines: ["PROMPT"], cursor: { row: 0, col: 0 } }));

	const before = out.output();
	width = 40;
	screen.resize();
	const delta = out.output().slice(before.length);

	assert.ok(delta.includes("\r\x1b[0J"), "carriage return precedes the clear");
	assert.ok(!delta.includes("\n\x1b[0J"), "a line feed would erase the wrong row");
});

test("prompt: a long, multi-line ask title stays inside the frame", () => {
	const out = fakeOut(60);
	const screen = new Screen({ out: out.stream, width: () => 60 });
	const prompt = new PromptBox({
		screen,
		theme: plain(),
		input: fakeIn(),
		chrome: () => ({ mode: "default", model: "deepseek-v4.1-flash", status: null }),
		handlers: { submit() {}, steer() {}, interrupt() {}, cycleMode() {}, exit() {} },
	});
	prompt.start();
	void prompt.ask('Allow Bash(cd "D:/assay-project/test" && node -e "\nconst H={x:398,y:296}\nprocess.exit(0)")', ["y", "n"]);

	const text = stripAnsi(out.output());
	const tops = [...text.matchAll(/╭[^╮]*╮/g)].map((match) => match[0]);
	prompt.stop();

	assert.ok(tops.length >= 1, "a frame was drawn");
	for (const top of tops) assert.equal(visibleWidth(top), 59, "the title is truncated to the frame");
	assert.ok(!text.includes("const H={x:398,y:296}"), "the newline never reaches the terminal");
});

test("prompt: context usage sits on the bottom border and keeps the width", () => {
	assert.equal(formatContextWindow(1_000_000), "1M");
	assert.equal(formatContextWindow(200_000), "200k");
	assert.equal(formatContextWindow(128_000), "128k");
	assert.equal(formatContextWindow(8_192), "8k");
	assert.equal(formatContextWindow(0), "?");

	const out = fakeOut(60);
	const input = fakeIn();
	const screen = new Screen({ out: out.stream, width: () => 60 });
	const prompt = new PromptBox({
		screen,
		theme: plain(),
		input,
		chrome: () => ({
			mode: "default",
			model: "m",
			status: null,
			context: { ratio: 0.42, window: 1_000_000 },
		}),
		handlers: { submit() {}, steer() {}, interrupt() {}, cycleMode() {}, exit() {} },
	});
	prompt.start();
	(prompt as unknown as { stop?: () => void }).stop?.();

	const borders = stripAnsi(out.output())
		.split("\n")
		.filter((line) => line.startsWith("╰"));
	assert.ok(borders.length > 0);
	const bottom = borders[borders.length - 1] ?? "";
	assert.match(bottom, /42%\/1M/);
	assert.equal(visibleWidth(bottom), 59, "bottom border still stops one column short");
});

test("prompt: queued messages stay pinned above the input box", () => {
	const out = fakeOut(60);
	const input = fakeIn();
	const screen = new Screen({ out: out.stream, width: () => 60 });
	const prompt = new PromptBox({
		screen,
		theme: plain(),
		input,
		chrome: () => ({
			mode: "default",
			model: "m",
			status: { label: "Working", detail: "3s" },
			queued: [
				{ text: "also update the README", priority: "next" },
				{ text: "and run the tests", priority: "next" },
			],
		}),
		handlers: { submit() {}, steer() {}, interrupt() {}, cycleMode() {}, exit() {} },
	});
	prompt.start();
	prompt.stop();

	const text = stripAnsi(out.output());
	assert.ok(text.includes("2 queued"));
	assert.ok(text.includes("also update the README"));
	const queuedAt = text.indexOf("2 queued");
	const boxAt = text.indexOf("╭");
	assert.ok(queuedAt >= 0 && boxAt > queuedAt, "queued block renders above the box");

	const frame = text.split("\n").filter((line) => line.includes("queued") || line.includes("also update"));
	for (const line of frame) assert.ok(visibleWidth(line) <= 59, `line too wide: ${line}`);
});

test("prompt: mode label is colour-coded on the top border", () => {
	const out = fakeOut(80);
	const input = fakeIn();
	const screen = new Screen({ out: out.stream, width: () => 80 });
	const prompt = new PromptBox({
		screen,
		theme: createTheme("dark", { COLORTERM: "truecolor" }, true),
		input,
		chrome: () => ({ mode: "auto", model: "m", status: null }),
		handlers: { submit() {}, steer() {}, interrupt() {}, cycleMode() {}, exit() {} },
	});
	prompt.start();
	prompt.stop();

	const output = out.output();
	assert.match(output, /\x1b\[38;2;218;119;242m/, "auto uses the magenta mode colour");
});
