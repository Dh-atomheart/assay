import assert from "node:assert/strict";
import { test } from "node:test";
import { setWindowTitle, windowTitleFor } from "../src/ui/title.ts";

function fakeOut(isTTY: boolean): { stream: NodeJS.WriteStream; output: () => string } {
	const chunks: string[] = [];
	const stream = {
		isTTY,
		write(text: string) {
			chunks.push(text);
			return true;
		},
	} as unknown as NodeJS.WriteStream;
	return { stream, output: () => chunks.join("") };
}

test("title: idle sessions read Assay, titled sessions add the summary", () => {
	assert.equal(windowTitleFor(undefined), "Assay");
	assert.equal(windowTitleFor("   "), "Assay");
	assert.equal(windowTitleFor("fix the parser"), "Assay | fix the parser");
});

test("title: control characters are stripped and long titles capped", () => {
	assert.equal(windowTitleFor("two\nlines\there"), "Assay | two lines here");
	const long = "x".repeat(200);
	const title = windowTitleFor(long);
	assert.ok(title.length <= 80);
	assert.ok(title.endsWith("…"));
});

test("title: writes OSC 0 only to a TTY", () => {
	const tty = fakeOut(true);
	setWindowTitle("fix the parser", tty.stream);
	assert.equal(tty.output(), "\x1b]0;Assay | fix the parser\x07");

	const pipe = fakeOut(false);
	setWindowTitle("ignored", pipe.stream);
	assert.equal(pipe.output(), "");
});
