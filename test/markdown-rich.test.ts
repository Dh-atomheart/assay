import assert from "node:assert/strict";
import { test } from "node:test";
import { createTheme } from "../src/ui/theme.ts";
import { highlightCodeLine, renderMarkdown, renderTable } from "../src/ui/markdown.ts";
import { formatRate } from "../src/ui/renderer.ts";
import { stripAnsi, visibleWidth } from "../src/ui/width.ts";

const plain = createTheme("none");
const color = createTheme("dark", { COLORTERM: "truecolor" }, true);

test("markdown: tables align columns and fit the width", () => {
	const rows = ["| name | value |", "| --- | ---: |", "| alpha | 12 |", "| beta | 3 |"];
	const lines = renderTable(rows, plain, 40);
	assert.equal(lines.length, 4, "header, separator and two rows");
	assert.match(lines[0] ?? "", /name\s+│\s+value/);
	assert.match(lines[1] ?? "", /─+┼─+/);
	for (const line of lines) assert.ok(visibleWidth(line) <= 40, `too wide: ${line}`);
});

test("markdown: a table in prose renders as a table block", () => {
	const out = renderMarkdown("before\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nafter", plain, { width: 40 });
	assert.match(out, /before/);
	assert.match(out, /a\s+│\s+b/);
	assert.match(out, /1\s+│\s+2/);
	assert.match(out, /after/);
});

test("markdown: fenced code is highlighted but its text is unchanged", () => {
	const theme = color;
	const highlighted = highlightCodeLine('const answer = "yes"; // note', "ts", theme);
	assert.ok(highlighted.includes("\x1b["), "emits ANSI");
	assert.equal(stripAnsi(highlighted), 'const answer = "yes"; // note');

	const rendered = renderMarkdown('```ts\nconst answer = 42;\n```', theme, { width: 60 });
	assert.ok(rendered.includes("\x1b["));
	assert.equal(stripAnsi(rendered).includes("const answer = 42;"), true);
});

test("markdown: unknown languages pass through untouched", () => {
	const line = "const answer = 42;";
	assert.equal(highlightCodeLine(line, "brainfuck", color), line);
	assert.equal(highlightCodeLine(line, "ts", plain), line, "no colour when colour is off");
});

test("renderer: streaming speed only appears after a couple of seconds", () => {
	assert.equal(formatRate(0, 5), undefined);
	assert.equal(formatRate(3800, 1), undefined, "before two seconds");
	assert.equal(formatRate(380, 10), "10 tok/s");
	assert.equal(formatRate(380_000, 2), "50.0k tok/s");
	assert.equal(formatRate(10, 5), undefined, "sub-1 tok/s is noise, not a number");
});

test("markdown: tables without a trailing pipe still render", () => {
	const out = renderMarkdown("| a | b\n| --- | ---\n| 1 | 2", plain, { width: 40 });
	assert.match(out, /a\s+│\s+b/);
	assert.match(out, /1\s+│\s+2/);
});
