import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { JsonObject, PermissionRequest } from "../src/core/types.ts";
import { renderApprovalDetail, wrapPlain } from "../src/ui/approval.ts";
import { createTheme } from "../src/ui/theme.ts";
import { visibleWidth } from "../src/ui/width.ts";

function request(tool: string, args: JsonObject): PermissionRequest {
	return { tool, args, cwd: process.cwd(), summary: `${tool} call`, readOnly: false };
}

function capture(): { lines: string[]; target: { writeLine(line?: string): void } } {
	const lines: string[] = [];
	return { lines, target: { writeLine: (line = "") => lines.push(line) } };
}

const theme = createTheme("none");

describe("approval detail", () => {
	test("prints every line of a multi-line command", () => {
		const { lines, target } = capture();
		const command = 'cd "D:/x" && node -e "\nconst H={x:1};\nconsole.log(H);\n"';
		renderApprovalDetail(target, request("Bash", { command }), theme, { width: 80 });

		const text = lines.join("\n");
		assert.match(text, /command/);
		assert.match(text, /cd "D:\/x" && node -e "/);
		assert.match(text, /const H=\{x:1\};/);
		assert.match(text, /console\.log\(H\);/);
		assert.doesNotMatch(text, /more lines not shown/);
	});

	test("caps a huge command and says what was hidden", () => {
		const { lines, target } = capture();
		const command = Array.from({ length: 100 }, (_, index) => `echo ${index}`).join("\n");
		renderApprovalDetail(target, request("Bash", { command }), theme, { width: 80, maxLines: 10 });

		assert.equal(lines.filter((line) => line.includes("echo ")).length, 10);
		assert.match(lines.join("\n"), /90 more lines not shown/);
	});

	test("wraps a single very long line instead of cutting it", () => {
		const { lines, target } = capture();
		renderApprovalDetail(target, request("Bash", { command: "x".repeat(200) }), theme, { width: 40 });

		const body = lines.filter((line) => line.includes("│"));
		assert.ok(body.length > 1, "the line is wrapped");
		for (const line of body) assert.ok(visibleWidth(line) <= 40, `too wide: ${visibleWidth(line)}`);
		assert.equal(body.join("").replace(/[^\w]/g, "").length, 200, "no characters are lost");
	});

	test("non-shell requests keep the one-line summary", () => {
		const { lines, target } = capture();
		const req = { ...request("Write", { path: "a.txt", content: "hello" }), summary: "Write(a.txt)" };
		renderApprovalDetail(target, req, theme, { width: 80 });
		assert.match(lines.join("\n"), /Write\(a\.txt\)/);
	});
});

describe("wrapPlain", () => {
	test("keeps empty input as one empty row", () => {
		assert.deepEqual(wrapPlain("", 10), [""]);
	});

	test("does not exceed the width", () => {
		for (const row of wrapPlain("a".repeat(25), 10)) assert.ok(visibleWidth(row) <= 10);
	});
});

test("emits the whole block in one write when the target supports it", () => {
	let writes = 0;
	let text = "";
	renderApprovalDetail(
		{
			writeLine: () => assert.fail("writeLine should not be used"),
			write: (chunk) => {
				writes += 1;
				text += chunk;
			},
		},
		request("Bash", { command: "echo one\necho two" }),
		theme,
		{ width: 80 },
	);
	assert.equal(writes, 1);
	assert.match(text, /echo one/);
	assert.match(text, /echo two/);
});
