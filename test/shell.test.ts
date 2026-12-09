import assert from "node:assert/strict";
import process from "node:process";
import { describe, test } from "node:test";
import { detectShell, findGitBash } from "../src/util/shell.ts";

describe("shell detection", () => {
	test("ASSAY_SHELL wins and is used verbatim", () => {
		const prior = process.env.ASSAY_SHELL;
		process.env.ASSAY_SHELL = "/usr/bin/zsh";
		try {
			assert.deepEqual(detectShell(), { command: "/usr/bin/zsh", args: ["-lc"], label: "zsh" });
		} finally {
			if (prior === undefined) delete process.env.ASSAY_SHELL;
			else process.env.ASSAY_SHELL = prior;
		}
	});

	test("Windows never falls back to the WSL launcher", () => {
		if (process.platform !== "win32") return;
		const shell = detectShell();
		assert.doesNotMatch(shell.command, /system32|windowsapps/i);
		assert.ok(shell.args.length > 0);
	});

	test("a detected Git Bash is a real bash", () => {
		const bash = findGitBash();
		if (bash === undefined) return;
		assert.match(bash, /bash\.exe$/i);
		assert.doesNotMatch(bash, /system32|windowsapps/i);
	});
});
