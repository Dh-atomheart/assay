import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { CliArgs } from "../src/app/args.ts";
import { resolveSessionTarget } from "../src/app/session-target.ts";
import { SessionStore } from "../src/session/index.ts";

function args(overrides: Partial<CliArgs> = {}): CliArgs {
	return {
		command: "run",
		print: true,
		json: false,
		cwd: process.cwd(),
		continueSession: false,
		yes: false,
		global: false,
		rest: [],
		...overrides,
	};
}

describe("session target resolution", () => {
	let dir = "";
	let prior: string | undefined;

	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "assay-session-target-"));
		prior = process.env["ASSAY_SESSION_DIR"];
		process.env["ASSAY_SESSION_DIR"] = dir;
	});

	after(() => {
		if (prior === undefined) delete process.env["ASSAY_SESSION_DIR"];
		else process.env["ASSAY_SESSION_DIR"] = prior;
	});

	test("--continue opens the most recent session for the directory", () => {
		const store = SessionStore.create(process.cwd());
		store.appendMessage({ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() });

		const restored = resolveSessionTarget(args({ continueSession: true }), { warn() {} });
		assert.equal(restored?.id, store.id);
		assert.equal(restored?.messages().length, 1);
	});

	test("--resume opens a specific id and reports a bad one", () => {
		const store = SessionStore.create(process.cwd());
		store.appendMessage({ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() });
		assert.equal(resolveSessionTarget(args({ resume: store.id }), { warn() {} })?.id, store.id);

		const warnings: string[] = [];
		const missing = resolveSessionTarget(args({ resume: "does-not-exist" }), {
			warn: (text) => warnings.push(text),
		});
		assert.equal(missing, undefined);
		assert.equal(warnings.length, 1);
	});

	test("--continue with nothing saved warns and starts fresh", () => {
		process.env["ASSAY_SESSION_DIR"] = join(dir, "empty");
		const warnings: string[] = [];
		const restored = resolveSessionTarget(args({ continueSession: true }), {
			warn: (text) => warnings.push(text),
		});
		assert.equal(restored, undefined);
		assert.match(warnings[0] ?? "", /No session to continue/);
		process.env["ASSAY_SESSION_DIR"] = dir;
	});
});
