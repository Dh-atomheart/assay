import assert from "node:assert/strict";
import { test } from "node:test";
import { renderMarkdown } from "../src/ui/markdown.ts";
import { createTheme } from "../src/ui/theme.ts";

const plain = createTheme("none");

test("markdown: Windows paths keep their backslashes", () => {
	const input = String.raw`D:\alma-project\.work\ws-test`;
	const out = renderMarkdown(input, plain, { width: 120 });
	assert.ok(out.includes(String.raw`D:\alma-project\.work\ws-test`), `got ${JSON.stringify(out)}`);
});

test("markdown: an escaped marker keeps its backslash", () => {
	const input = String.raw`x \*not italic\* y`;
	const out = renderMarkdown(input, plain, { width: 120 });
	assert.ok(out.includes(String.raw`\*not italic\*`), `got ${JSON.stringify(out)}`);
});
