import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { JsonObject, Tool, ToolContext, ToolResult } from "../src/core/types.ts";
import { createFileTracker } from "../src/tools/files.ts";
import { writeTool } from "../src/tools/write.ts";
import { decodeProcessOutput } from "../src/util/encoding.ts";

function context(cwd: string): ToolContext {
	const controller = new AbortController();
	return {
		cwd,
		signal: controller.signal,
		sessionId: "write-stats",
		turn: 1,
		permissions: { check: async () => ({ behavior: "allow" }), mode: "bypass" },
		hooks: { run: async () => ({}), has: () => false },
		files: createFileTracker(),
		abort: controller,
		env: { platform: process.platform, shell: "bash", isGitRepo: false },
	};
}

async function invoke(tool: Tool, args: JsonObject, ctx: ToolContext): Promise<ToolResult> {
	const outcome = tool.execute(args, ctx);
	if (outcome instanceof Promise) return outcome;
	let next = await outcome.next();
	while (next.done !== true) next = await outcome.next();
	return next.value;
}

function details(result: ToolResult): Record<string, unknown> {
	return (result.details ?? {}) as Record<string, unknown>;
}

test("a new file reports its lines as additions, not zero", async () => {
	const directory = await mkdtemp(join(tmpdir(), "assay-write-"));
	const result = await invoke(writeTool, { path: "new.txt", content: "a\nb\nc\n" }, context(directory));

	assert.equal(details(result).added, 3);
	assert.equal(details(result).removed, 0);
	assert.equal(await readFile(join(directory, "new.txt"), "utf8"), "a\nb\nc\n");
});

test("an overwrite reports the real added and removed lines", async () => {
	const directory = await mkdtemp(join(tmpdir(), "assay-write-"));
	const ctx = context(directory);
	await invoke(writeTool, { path: "file.txt", content: "a\nb\nc\n" }, ctx);

	const result = await invoke(writeTool, { path: "file.txt", content: "a\nB\nc\nd\n" }, ctx);
	assert.equal(details(result).added, 2);
	assert.equal(details(result).removed, 1);
});

test("process output decodes UTF-8 unchanged and falls back to GBK", () => {
	assert.equal(decodeProcessOutput(Buffer.from("中文 UTF-8", "utf8")), "中文 UTF-8");
	// GBK bytes for 中文, as a Chinese Windows console writes them.
	const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
	assert.equal(decodeProcessOutput(gbk), "中文");

	// wsl.exe writes UTF-16LE when its output is redirected; a BOM may lead.
	const text = "默认分发: docker-desktop\n";
	const le = Buffer.from(text, "utf16le");
	assert.equal(decodeProcessOutput(le), text);
	assert.equal(decodeProcessOutput(Buffer.concat([Buffer.from([0xff, 0xfe]), le])), text);

	const be = Buffer.from(le);
	be.swap16();
	assert.equal(decodeProcessOutput(be), text);
});
