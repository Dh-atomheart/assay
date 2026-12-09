import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { JsonObject, TextBlock, Tool, ToolContext, ToolResult, ToolUpdate } from "../src/core/types.ts";
import { bashTool } from "../src/tools/bash.ts";
import { unifiedDiff } from "../src/tools/diff.ts";
import { editTool } from "../src/tools/edit.ts";
import { createFileTracker, sha256 } from "../src/tools/files.ts";
import { globTool } from "../src/tools/glob.ts";
import { grepTool } from "../src/tools/grep.ts";
import { lsTool } from "../src/tools/ls.ts";
import { assertInside, displayPath, matchesGlob, resolvePath } from "../src/tools/paths.ts";
import { readTool } from "../src/tools/read.ts";
import { allTools, createToolRegistry, getTool } from "../src/tools/registry.ts";
import { truncateOutput } from "../src/tools/truncate.ts";
import { webFetchTool } from "../src/tools/webfetch.ts";
import { writeTool } from "../src/tools/write.ts";

let root: string;

before(async () => {
	root = await mkdtemp(path.join(tmpdir(), "assay-tools-"));
});

after(async () => {
	await rm(root, { recursive: true, force: true });
});

async function workspace(name: string): Promise<string> {
	const directory = path.join(root, name);
	await mkdir(directory, { recursive: true });
	return directory;
}

function makeContext(cwd: string, overrides: Partial<ToolContext> = {}): ToolContext {
	const controller = new AbortController();
	return {
		cwd,
		signal: controller.signal,
		sessionId: "test-session",
		turn: 1,
		permissions: { check: async () => ({ behavior: "allow" }), mode: "bypass" },
		hooks: { run: async () => ({}), has: () => false },
		files: createFileTracker(),
		abort: controller,
		env: {
			platform: process.platform,
			shell: process.env.ASSAY_SHELL || process.env.SHELL || "bash",
			isGitRepo: false,
		},
		...overrides,
	};
}

function isAsyncGenerator(value: unknown): value is AsyncGenerator<ToolUpdate, ToolResult> {
	return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

async function invoke(tool: Tool, args: JsonObject, ctx: ToolContext): Promise<ToolResult> {
	const normalized = tool.validate ? tool.validate(args, { cwd: ctx.cwd }) : args;
	const execution = tool.execute(normalized, ctx);
	if (isAsyncGenerator(execution)) {
		let step = await execution.next();
		while (!step.done) step = await execution.next();
		return step.value;
	}
	return await execution;
}

function textOf(result: ToolResult): string {
	return result.content
		.filter((block): block is TextBlock => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function detailsOf(result: ToolResult): Record<string, unknown> {
	return (result.details ?? {}) as unknown as Record<string, unknown>;
}

const sleep = (milliseconds: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds));

describe("Read", () => {
	test("numbers lines and honors offset and limit", async () => {
		const directory = await workspace("read-offset");
		await writeFile(path.join(directory, "sample.txt"), ["one", "two", "three", "four", "five"].join("\n") + "\n");
		const ctx = makeContext(directory);

		const result = await invoke(readTool, { path: "sample.txt", offset: 2, limit: 2 }, ctx);
		const text = textOf(result);

		assert.match(text, /^ {5}2→two$/m);
		assert.match(text, /^ {5}3→three$/m);
		assert.doesNotMatch(text, /four/);
		assert.match(text, /Use offset=4 to continue/);
		assert.equal(detailsOf(result).totalLines, 5);
		assert.equal(detailsOf(result).truncated, true);
	});

	test("rejects binary files, directories, and out-of-range offsets", async () => {
		const directory = await workspace("read-errors");
		await writeFile(path.join(directory, "binary.bin"), Buffer.from([0x41, 0x00, 0x42]));
		await writeFile(path.join(directory, "short.txt"), "only\n");
		const ctx = makeContext(directory);

		await assert.rejects(() => invoke(readTool, { path: "binary.bin" }, ctx), /binary file/i);
		await assert.rejects(() => invoke(readTool, { path: "." }, ctx), /directory/i);
		await assert.rejects(() => invoke(readTool, { path: "short.txt", offset: 9 }, ctx), /beyond the end/i);
	});

	test("returns images as image blocks and truncates very long lines", async () => {
		const directory = await workspace("read-image");
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
		await writeFile(path.join(directory, "pixel.png"), png);
		await writeFile(path.join(directory, "long.txt"), "x".repeat(2500) + "\n");
		const ctx = makeContext(directory);

		const imageResult = await invoke(readTool, { path: "pixel.png" }, ctx);
		assert.equal(imageResult.content.length, 1);
		const image = imageResult.content.find((block) => block.type === "image");
		assert.ok(image && image.type === "image");
		assert.equal(image.mimeType, "image/png");
		assert.equal(Buffer.from(image.data, "base64").length, png.length);

		const longResult = await invoke(readTool, { path: "long.txt" }, ctx);
		assert.match(textOf(longResult), /truncated, 2500 chars/);
	});

	test("does not mark a rejected binary file as read", async () => {
		const directory = await workspace("read-binary-tracker");
		const file = path.join(directory, "binary.bin");
		await writeFile(file, Buffer.from([0x41, 0x00, 0x42]));
		const ctx = makeContext(directory);

		await assert.rejects(() => invoke(readTool, { path: "binary.bin" }, ctx), /binary file/i);
		assert.equal(ctx.files.get(file), undefined);
	});

	test("does not record a read that failed on an out-of-range offset", async () => {
		const directory = await workspace("read-failed-tracker");
		const file = path.join(directory, "short.txt");
		await writeFile(file, "only\n");
		const ctx = makeContext(directory);

		await assert.rejects(() => invoke(readTool, { path: "short.txt", offset: 5 }, ctx), /beyond the end/);
		assert.equal(ctx.files.get(file), undefined);
		await assert.rejects(
			() => invoke(editTool, { path: "short.txt", old_string: "only", new_string: "other" }, ctx),
			/has not been read/,
		);
	});

	test("records the file version for later edits", async () => {
		const directory = await workspace("read-tracker");
		const file = path.join(directory, "tracked.txt");
		await writeFile(file, "tracked\n");
		const ctx = makeContext(directory);

		await invoke(readTool, { path: "tracked.txt" }, ctx);
		const recorded = ctx.files.get(file);
		assert.ok(recorded);
		const info = await stat(file);
		assert.equal(recorded.size, info.size);
		assert.equal(recorded.hash, sha256("tracked\n"));
	});
});

describe("Edit", () => {
	test("requires a read before editing", async () => {
		const directory = await workspace("edit-unread");
		await writeFile(path.join(directory, "file.txt"), "hello\n");
		const ctx = makeContext(directory);

		await assert.rejects(
			() => invoke(editTool, { path: "file.txt", old_string: "hello", new_string: "bye" }, ctx),
			/has not been read/,
		);
	});

	test("enforces uniqueness and supports replace_all", async () => {
		const directory = await workspace("edit-unique");
		const file = path.join(directory, "file.txt");
		await writeFile(file, "foo foo\n");
		const ctx = makeContext(directory);
		await invoke(readTool, { path: "file.txt" }, ctx);

		await assert.rejects(
			() => invoke(editTool, { path: "file.txt", old_string: "foo", new_string: "bar" }, ctx),
			/appears 2 times/,
		);

		const result = await invoke(
			editTool,
			{ path: "file.txt", old_string: "foo", new_string: "bar", replace_all: true },
			ctx,
		);
		assert.match(textOf(result), /2 replacements/);
		assert.equal(await readFile(file, "utf8"), "bar bar\n");
		assert.match(String(detailsOf(result).diff), /^@@ /m);
	});

	test("preserves indentation for additional replacement lines", async () => {
		const directory = await workspace("edit-indent");
		const file = path.join(directory, "file.ts");
		await writeFile(file, "function f() {\n    const a = 1;\n}\n");
		const ctx = makeContext(directory);
		await invoke(readTool, { path: "file.ts" }, ctx);

		await invoke(
			editTool,
			{ path: "file.ts", old_string: "const a = 1;", new_string: "const b = 2;\nreturn b;" },
			ctx,
		);

		assert.equal(await readFile(file, "utf8"), "function f() {\n    const b = 2;\n    return b;\n}\n");
	});

	test("refuses when the file changed on disk since the read", async () => {
		const directory = await workspace("edit-stale");
		const file = path.join(directory, "file.txt");
		await writeFile(file, "first\n");
		const ctx = makeContext(directory);
		await invoke(readTool, { path: "file.txt" }, ctx);

		await writeFile(file, "changed on disk and longer\n");
		await assert.rejects(
			() => invoke(editTool, { path: "file.txt", old_string: "changed", new_string: "different" }, ctx),
			/changed on disk/,
		);
	});

	test("preserves a UTF-8 byte-order mark", async () => {
		const directory = await workspace("edit-bom");
		const file = path.join(directory, "bom.txt");
		await writeFile(file, Buffer.from("﻿hello\n", "utf8"));
		const ctx = makeContext(directory);
		await invoke(readTool, { path: "bom.txt" }, ctx);

		await invoke(editTool, { path: "bom.txt", old_string: "hello", new_string: "bye" }, ctx);
		const written = await readFile(file);
		assert.equal(written.toString("utf8"), "﻿bye\n");
		assert.equal(written[0], 0xef);
	});

	test("reports a clear error when old_string is absent", async () => {
		const directory = await workspace("edit-missing");
		await writeFile(path.join(directory, "file.txt"), "alpha\n");
		const ctx = makeContext(directory);
		await invoke(readTool, { path: "file.txt" }, ctx);

		await assert.rejects(
			() => invoke(editTool, { path: "file.txt", old_string: "omega", new_string: "x" }, ctx),
			/was not found/,
		);
	});
});

describe("Write", () => {
	test("creates parent directories and reports created files", async () => {
		const directory = await workspace("write-create");
		const ctx = makeContext(directory);

		const result = await invoke(writeTool, { path: "nested/deep/file.txt", content: "a\nb\n" }, ctx);
		assert.match(textOf(result), /Created nested\/deep\/file\.txt \(2 lines\)/);
		assert.equal(await readFile(path.join(directory, "nested", "deep", "file.txt"), "utf8"), "a\nb\n");
		assert.equal(detailsOf(result).created, true);
	});

	test("refuses to overwrite an unread file unless overwrite is set", async () => {
		const directory = await workspace("write-overwrite");
		const file = path.join(directory, "existing.txt");
		await writeFile(file, "one\ntwo\nthree\n");
		const ctx = makeContext(directory);

		await assert.rejects(
			() => invoke(writeTool, { path: "existing.txt", content: "new\n" }, ctx),
			/has not been read|overwrite: true/,
		);

		const result = await invoke(writeTool, { path: "existing.txt", content: "new\n", overwrite: true }, ctx);
		assert.match(textOf(result), /Overwrote existing\.txt \(1 line, 3 removed\)/);
		assert.equal(await readFile(file, "utf8"), "new\n");
	});

	test("refuses to overwrite a file that changed since it was read", async () => {
		const directory = await workspace("write-stale");
		const file = path.join(directory, "existing.txt");
		await writeFile(file, "old\n");
		const ctx = makeContext(directory);

		await invoke(readTool, { path: "existing.txt" }, ctx);
		await writeFile(file, "changed externally and clearly longer\n");
		await assert.rejects(
			() => invoke(writeTool, { path: "existing.txt", content: "new\n" }, ctx),
			/changed on disk|overwrite: true/,
		);
		assert.equal(await readFile(file, "utf8"), "changed externally and clearly longer\n");
	});

	test("allows an overwrite after a fresh read", async () => {
		const directory = await workspace("write-after-read");
		const file = path.join(directory, "existing.txt");
		await writeFile(file, "old\n");
		const ctx = makeContext(directory);

		await invoke(readTool, { path: "existing.txt" }, ctx);
		const result = await invoke(writeTool, { path: "existing.txt", content: "new\nmore\n" }, ctx);
		assert.match(textOf(result), /Overwrote existing\.txt \(2 lines, 1 removed\)/);
		assert.equal(await readFile(file, "utf8"), "new\nmore\n");
	});
});

describe("Bash", () => {
	test("captures output and non-zero exit codes", async () => {
		const directory = await workspace("bash-exit");
		const ctx = makeContext(directory);

		const result = await invoke(bashTool, { command: "echo hello; exit 3" }, ctx);
		assert.equal(result.isError, true);
		assert.equal(detailsOf(result).exitCode, 3);
		assert.match(textOf(result), /hello/);
		assert.match(textOf(result), /exit code: 3/);
	});

	test("kills a command that exceeds its timeout", async () => {
		const directory = await workspace("bash-timeout");
		const ctx = makeContext(directory);
		const started = Date.now();

		const result = await invoke(bashTool, { command: "sleep 5", timeout: 300 }, ctx);
		const duration = Date.now() - started;

		assert.equal(result.isError, true);
		assert.equal(detailsOf(result).timedOut, true);
		assert.match(textOf(result), /timed out after 300ms/);
		assert.ok(duration < 4500, `timeout took ${duration}ms`);
	});

	test("honors an abort signal", async () => {
		const directory = await workspace("bash-abort");
		const controller = new AbortController();
		const ctx = makeContext(directory, { signal: controller.signal, abort: controller });
		const running = invoke(bashTool, { command: "sleep 5" }, ctx);
		setTimeout(() => controller.abort(), 150);

		const result = await running;
		assert.equal(result.isError, true);
		assert.equal(detailsOf(result).aborted, true);
		assert.match(textOf(result), /aborted/i);
	});

	test("caps captured output and spills the full text", async () => {
		const directory = await workspace("bash-truncate");
		const ctx = makeContext(directory);
		const command = `node -e "process.stdout.write('x'.repeat(300000))"`;

		const result = await invoke(bashTool, { command }, ctx);
		const details = detailsOf(result);
		const text = textOf(result);

		assert.equal(details.truncated, true);
		assert.ok(text.length < 260_000, `captured ${text.length} characters`);
		assert.ok(typeof details.spillPath === "string");
		const spilled = await readFile(details.spillPath as string, "utf8");
		assert.ok(spilled.length >= 300_000);
		assert.match(spilled, /^x+$/);
	});

	test("starts background commands and reports the log", async () => {
		const directory = await workspace("bash-background");
		const ctx = makeContext(directory);

		const result = await invoke(bashTool, { command: "echo bg-ok", run_in_background: true }, ctx);
		const details = detailsOf(result);
		assert.equal(details.background, true);
		assert.ok(typeof details.pid === "number");
		assert.ok(typeof details.logPath === "string");

		let log = "";
		for (let attempt = 0; attempt < 20; attempt += 1) {
			try {
				log = await readFile(details.logPath as string, "utf8");
				if (log.includes("bg-ok")) break;
			} catch {
				// The detached process may not have created the file yet.
			}
			await sleep(100);
		}
		assert.match(log, /bg-ok/);
	});
});

describe("Grep", () => {
	async function grepWorkspace(): Promise<string> {
		const directory = await workspace("grep");
		await mkdir(path.join(directory, "sub"), { recursive: true });
		await mkdir(path.join(directory, "node_modules"), { recursive: true });
		await writeFile(path.join(directory, "a.ts"), "const needle = 1;\nsecond needle line\n");
		await writeFile(path.join(directory, "b.ts"), "const needle = 2;\nthird\nfourth\n");
		await writeFile(path.join(directory, "c.js"), "needle here\n");
		await writeFile(path.join(directory, "sub", "d.ts"), "nothing\n");
		await writeFile(path.join(directory, "node_modules", "ignored.ts"), "needle\n");
		await writeFile(path.join(directory, "binary.ts"), Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00]));
		return directory;
	}

	test("supports content, files, and count modes with brace globs", async () => {
		const directory = await grepWorkspace();
		const ctx = makeContext(directory);

		const content = await invoke(grepTool, { pattern: "needle", glob: "*.{ts,js}" }, ctx);
		const contentText = textOf(content);
		assert.match(contentText, /a\.ts:1:const needle = 1;/);
		assert.doesNotMatch(contentText, /ignored\.ts/);
		assert.doesNotMatch(contentText, /sub\/d\.ts/);
		assert.doesNotMatch(contentText, /binary\.ts/);

		const files = await invoke(grepTool, { pattern: "needle", glob: "*.{ts,js}", output_mode: "files_with_matches" }, ctx);
		assert.deepEqual(textOf(files).split("\n"), ["a.ts", "b.ts", "c.js"]);

		const counts = await invoke(grepTool, { pattern: "needle", glob: "*.{ts,js}", output_mode: "count" }, ctx);
		const countText = textOf(counts);
		assert.match(countText, /^a\.ts:2$/m);
		assert.match(countText, /^b\.ts:1$/m);
		assert.match(countText, /^c\.js:1$/m);
	});

	test("supports case-insensitive search, type filters, and context lines", async () => {
		const directory = await grepWorkspace();
		const ctx = makeContext(directory);

		const sensitive = await invoke(grepTool, { pattern: "NEEDLE" }, ctx);
		assert.match(textOf(sensitive), /No matches found/);

		const insensitive = await invoke(grepTool, { pattern: "NEEDLE", case_insensitive: true }, ctx);
		assert.match(textOf(insensitive), /a\.ts:1:/);

		const jsOnly = await invoke(grepTool, { pattern: "needle", type: "js" }, ctx);
		assert.match(textOf(jsOnly), /c\.js:1:/);
		assert.doesNotMatch(textOf(jsOnly), /a\.ts/);

		const context = await invoke(grepTool, { pattern: "third", "-B": 1, "-A": 1 }, ctx);
		const contextText = textOf(context);
		assert.match(contextText, /b\.ts-1-const needle = 2;/);
		assert.match(contextText, /b\.ts:2:third/);
		assert.match(contextText, /b\.ts-3-fourth/);
	});

	test("enforces head_limit and reports omitted matches", async () => {
		const directory = await grepWorkspace();
		const ctx = makeContext(directory);

		const result = await invoke(grepTool, { pattern: "needle", glob: "*.{ts,js}", head_limit: 1 }, ctx);
		const text = textOf(result);
		assert.equal(detailsOf(result).matches, 4);
		assert.match(text, /3 more matches omitted/);
	});

	test("rejects invalid regular expressions", async () => {
		const directory = await grepWorkspace();
		const ctx = makeContext(directory);
		await assert.rejects(() => invoke(grepTool, { pattern: "(" }, ctx), /valid regular expression/);
	});
});

describe("Glob", () => {
	test("matches globs, skips ignored directories, and sorts by mtime", async () => {
		const directory = await workspace("glob");
		await mkdir(path.join(directory, "src", "nested"), { recursive: true });
		await mkdir(path.join(directory, "node_modules"), { recursive: true });
		const a = path.join(directory, "src", "a.ts");
		const c = path.join(directory, "src", "nested", "c.ts");
		const rootFile = path.join(directory, "root.js");
		const b = path.join(directory, "src", "b.tsx");
		await writeFile(a, "a");
		await writeFile(b, "b");
		await writeFile(c, "c");
		await writeFile(rootFile, "root");
		await writeFile(path.join(directory, "node_modules", "ignored.ts"), "ignored");

		const now = Date.now() / 1000;
		await utimes(c, now - 300, now - 300);
		await utimes(a, now - 200, now - 200);
		await utimes(rootFile, now - 100, now - 100);
		await utimes(b, now - 50, now - 50);

		const ctx = makeContext(directory);
		const result = await invoke(globTool, { pattern: "**/*.{ts,js}" }, ctx);
		const lines = textOf(result).split("\n").filter((line) => line.endsWith(".ts") || line.endsWith(".js"));

		assert.deepEqual(lines, ["root.js", "src/a.ts", "src/nested/c.ts"]);
		assert.doesNotMatch(textOf(result), /b\.tsx/);
		assert.doesNotMatch(textOf(result), /node_modules/);
	});

	test("patterns without a slash match at any depth", async () => {
		const directory = await workspace("glob-flat");
		await mkdir(path.join(directory, "deep"), { recursive: true });
		await writeFile(path.join(directory, "deep", "file.ts"), "x");
		const ctx = makeContext(directory);

		const result = await invoke(globTool, { pattern: "*.ts" }, ctx);
		assert.equal(textOf(result), "deep/file.ts");
	});
});

describe("LS", () => {
	test("lists directories first with sizes, mtimes, and hidden counts", async () => {
		const directory = await workspace("ls");
		await mkdir(path.join(directory, "src"));
		await writeFile(path.join(directory, "README.md"), "r".repeat(2048));
		await writeFile(path.join(directory, ".env"), "SECRET=1\n");
		const ctx = makeContext(directory);

		const result = await invoke(lsTool, {}, ctx);
		const text = textOf(result);

		assert.match(text, /^LS|^\.:/m);
		assert.match(text, /^ {2}src\/$/m);
		assert.match(text, /README\.md.*2\.0 KB.*\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
		assert.match(text, /\[1 hidden entry\]/);
		assert.ok(text.indexOf("  src/") < text.indexOf("  .env"));
		assert.ok(text.indexOf("  .env") < text.indexOf("  README.md"));
	});

	test("rejects files", async () => {
		const directory = await workspace("ls-file");
		await writeFile(path.join(directory, "file.txt"), "x");
		const ctx = makeContext(directory);
		await assert.rejects(() => invoke(lsTool, { path: "file.txt" }, ctx), /it is a file/);
	});
});

describe("WebFetch", () => {
	test("fetches and converts HTML to text", async () => {
		const server = createServer((request, response) => {
			if (request.url === "/missing") {
				response.statusCode = 404;
				response.end("missing");
				return;
			}
			response.setHeader("content-type", "text/html; charset=utf-8");
			response.end(
				"<html><head><style>.x{color:red}</style><script>bad()</script></head>" +
					"<body><h1>Title</h1><p>Hello &amp; welcome</p><ul><li>First</li></ul></body></html>",
			);
		});
		await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
		const address = server.address() as AddressInfo;
		const directory = await workspace("webfetch");
		const ctx = makeContext(directory);

		try {
			const result = await invoke(
				webFetchTool,
				{ url: `http://127.0.0.1:${address.port}/`, prompt: "summarize" },
				ctx,
			);
			const text = textOf(result);
			assert.match(text, /Title/);
			assert.match(text, /Hello & welcome/);
			assert.match(text, /First/);
			assert.doesNotMatch(text, /bad\(\)/);
			assert.doesNotMatch(text, /color:red/);
			assert.equal(detailsOf(result).status, 200);
			assert.equal(detailsOf(result).prompt, "summarize");

			await assert.rejects(
				() => invoke(webFetchTool, { url: `http://127.0.0.1:${address.port}/missing` }, ctx),
				/HTTP 404/,
			);
		} finally {
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		}
	});

	test("rejects non-http protocols", async () => {
		const directory = await workspace("webfetch-protocol");
		const ctx = makeContext(directory);
		await assert.rejects(() => invoke(webFetchTool, { url: "ftp://example.com/file" }, ctx), /http:\/\/ or https:\/\//);
	});
});

describe("truncateOutput", () => {
	test("keeps the head, reports the cut, and spills the full text", async () => {
		const directory = await workspace("truncate");
		const spillDir = path.join(directory, "spill");
		const full = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n");

		const result = truncateOutput(full, { maxLines: 3, spillDir, label: "test" });
		assert.equal(result.truncated, true);
		assert.match(result.text, /line 3/);
		assert.doesNotMatch(result.text, /line 4/);
		assert.match(result.text, /showing 3 of 10 lines/);
		assert.ok(result.spillPath);
		assert.equal(await readFile(result.spillPath, "utf8"), full);

		const small = truncateOutput("a\nb", { maxLines: 5 });
		assert.equal(small.truncated, false);
		assert.equal(small.text, "a\nb");
	});
});

describe("unifiedDiff", () => {
	test("produces correct hunks for changes, additions, and removals", () => {
		const before = "alpha\nbeta\ngamma\ndelta\n";
		const after = "alpha\nBETA\ngamma\ndelta\n";
		const diff = unifiedDiff(before, after, "file.ts");

		assert.equal(
			diff,
			["--- a/file.ts", "+++ b/file.ts", "@@ -1,4 +1,4 @@", " alpha", "-beta", "+BETA", " gamma", " delta", ""].join(
				"\n",
			),
		);

		const added = unifiedDiff("a\nc\n", "a\nc\nd\n", "add.ts");
		assert.match(added, /^\+d$/m);
		const removed = unifiedDiff("a\nb\nc\n", "a\nc\n", "remove.ts");
		assert.match(removed, /^-b$/m);
	});

	test("returns an empty string for identical input", () => {
		assert.equal(unifiedDiff("same\n", "same\n", "same.ts"), "");
	});

	test("represents a missing final newline as a changed last line", () => {
		const diff = unifiedDiff("alpha\nbeta", "alpha\nbeta\n", "nl.ts");
		assert.match(diff, /^-beta$/m);
		assert.match(diff, /^\+beta$/m);
		assert.match(diff, /^ alpha$/m);
		assert.match(diff, /\\ No newline at end of file/);
	});
});

describe("FileTracker", () => {
	test("tracks versions and detects stale files", async () => {
		const directory = await workspace("tracker");
		const file = path.join(directory, "tracked.txt");
		await writeFile(file, "original\n");
		const tracker = createFileTracker();

		assert.equal(tracker.get(file), undefined);
		assert.equal(await tracker.isStale(file), true);

		const info = await stat(file);
		tracker.markRead(file, { mtimeMs: info.mtimeMs, size: info.size, hash: sha256("original\n") });
		assert.ok(tracker.get(file));
		assert.equal(await tracker.isStale(file), false);

		await writeFile(file, "changed and clearly longer\n");
		assert.equal(await tracker.isStale(file), true);
	});
});

describe("paths", () => {
	test("resolves, contains, and displays paths across platforms", async () => {
		const directory = await workspace("paths");
		await assert.doesNotReject(async () => mkdir(path.join(directory, "sub"), { recursive: true }));

		assert.equal(resolvePath(directory, "sub/../file.txt"), path.resolve(directory, "file.txt"));
		// `\` is a separator on Windows; on POSIX it is a legal filename character.
		const backslashPath =
			process.platform === "win32"
				? path.resolve(directory, "sub", "file.txt")
				: path.resolve(directory, "sub\\file.txt");
		assert.equal(resolvePath(directory, "sub\\file.txt"), backslashPath);
		assert.doesNotThrow(() => assertInside(directory, path.join(directory, "sub", "file.ts")));
		assert.throws(() => assertInside(directory, path.join(directory, "..", "outside.ts")), /outside the working directory/);
		assert.equal(displayPath(directory, path.join(directory, "sub", "file.ts")), "sub/file.ts");
	});

	test("ignores letter case where the filesystem does", async () => {
		if (process.platform !== "win32" && process.platform !== "darwin") return;
		const directory = await workspace("paths-case");
		const inside = path.join(directory, "sub", "file.ts");
		const upperRoot = directory.toUpperCase();

		assert.doesNotThrow(() => assertInside(upperRoot, inside));
		assert.equal(displayPath(upperRoot, inside), "sub/file.ts");
		assert.equal(displayPath(directory, inside.toUpperCase()).toLowerCase(), "sub/file.ts");
	});

	test("matches globs with **, ?, and braces", () => {
		assert.equal(matchesGlob("a.ts", "*.ts"), true);
		assert.equal(matchesGlob("src/a.ts", "**/*.ts"), true);
		assert.equal(matchesGlob("src/a.ts", "**/*.{ts,tsx}"), true);
		assert.equal(matchesGlob("src/a.js", "**/*.{ts,tsx}"), false);
		assert.equal(matchesGlob("test_1.py", "test_?.py"), true);
		assert.equal(matchesGlob("test_12.py", "test_?.py"), false);
	});
});

describe("registry and validation", () => {
	test("exposes the twelve built-in tools and the read-only loadout", () => {
		assert.deepEqual(
			allTools.map((tool) => tool.name),
			["Read", "Write", "Edit", "Bash", "Grep", "Glob", "LS", "WebFetch", "TodoWrite", "Task", "Skill", "Goal"],
		);
		assert.equal(allTools.length, 12);
		assert.equal(
			allTools.every((tool) => (tool.readOnly ? tool.concurrency === "parallel" : tool.concurrency === "exclusive")),
			true,
		);

		const all = createToolRegistry();
		assert.equal(all.length, 12);
		assert.equal(all[0]?.declaration.name, "Read");
		assert.ok(all[0]?.declaration.parameters.properties?.path);

		const readOnly = createToolRegistry(undefined, { readOnlyOnly: true });
		assert.deepEqual(
			readOnly.map((runtime) => runtime.tool.name),
			["Read", "Grep", "Glob", "LS", "WebFetch", "Skill"],
		);
		assert.deepEqual(
			createToolRegistry(["read", "bash"]).map((runtime) => runtime.tool.name),
			["Read", "Bash"],
		);
		assert.equal(getTool("edit")?.name, "Edit");
		assert.equal(getTool("nope"), undefined);
	});

	test("validate produces parameter-specific errors", async () => {
		const directory = await workspace("validation");
		const ctx = makeContext(directory);

		await assert.rejects(() => invoke(readTool, {}, ctx), /path is required/);
		await assert.rejects(() => invoke(readTool, { path: "x", offset: 0 }, ctx), /offset must be a positive integer/);
		await assert.rejects(() => invoke(bashTool, { command: "echo", timeout: 700_000 }, ctx), /at most 600000/);
		await assert.rejects(
			() => invoke(editTool, { path: "x", old_string: "", new_string: "y" }, ctx),
			/old_string must not be empty/,
		);
	});
});
