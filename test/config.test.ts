import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import { loadSettings, projectTrust, saveLocalSettings, trustProject } from "../src/config/index.ts";

const root = mkdtempSync(join(tmpdir(), "assay-config-"));
const home = join(root, "home");
const project = join(root, "project");
const homeFile = join(home, ".assay", "settings.json");
const projectFile = join(project, ".assay", "settings.json");
const localFile = join(project, ".assay", "settings.local.json");

process.env["ASSAY_HOME"] = home;

const ENV_KEYS = ["ASSAY_MODEL", "ASSAY_PERMISSION_MODE", "ASSAY_THEME"] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

function writeJson(file: string, value: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeRaw(file: string, text: string): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text, "utf8");
}

function clear(dir: string): void {
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
}

beforeEach(() => {
	for (const key of ENV_KEYS) delete process.env[key];
	clear(home);
	clear(project);
});

afterEach(() => {
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

after(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("settings layering", () => {
	test("home, project and local layers merge; arrays replace", () => {
		writeJson(homeFile, {
			model: "home-model",
			permissions: {
				mode: "plan",
				allow: ["Bash"],
				deny: ["Read(./secrets/**)"],
			},
			hooks: {
				PostToolUse: [{ matcher: "Edit", command: "echo home" }],
				Stop: [{ command: "echo stop" }],
			},
			context: { maxTokens: 1000 },
			ui: { theme: "dark", showCost: false },
		});
		writeJson(projectFile, {
			model: "project-model",
			permissions: { allow: ["Read(./src/**)"] },
			hooks: { PostToolUse: [{ matcher: "Write", command: "echo project" }] },
			context: { compactAt: 0.5 },
		});
		writeJson(localFile, {
			model: "local-model",
			ui: { showCost: true },
		});

		const { settings, sources, warnings } = loadSettings(project);

		assert.deepEqual(warnings, []);
		assert.deepEqual(sources, [homeFile, projectFile, localFile]);
		assert.equal(settings.model, "local-model");
		assert.equal(settings.permissions?.mode, "plan");
		assert.deepEqual(settings.permissions?.allow, ["Read(./src/**)"]);
		assert.deepEqual(settings.permissions?.deny, ["Read(./secrets/**)"]);
		assert.deepEqual(settings.hooks?.PostToolUse, [{ matcher: "Write", command: "echo project" }]);
		assert.deepEqual(settings.hooks?.Stop, [{ command: "echo stop" }]);
		assert.equal(settings.context?.maxTokens, 1000);
		assert.equal(settings.context?.compactAt, 0.5);
		assert.equal(settings.ui?.theme, "dark");
		assert.equal(settings.ui?.showCost, true);
	});

	test("settings files may be absent", () => {
		const { settings, sources, warnings } = loadSettings(project);
		assert.deepEqual(settings, {});
		assert.deepEqual(sources, []);
		assert.deepEqual(warnings, []);
	});

	test("malformed JSON warns, skips that layer, and keeps loading later layers", () => {
		writeJson(homeFile, { model: "home-model", ui: { showThinking: true } });
		writeRaw(projectFile, "{ this is not json");
		writeJson(localFile, { ui: { showCost: true } });

		const { settings, sources, warnings } = loadSettings(project);

		assert.equal(sources.length, 2);
		assert.ok(!sources.includes(projectFile));
		assert.equal(warnings.length, 1);
		assert.match(warnings[0] ?? "", /invalid JSON/);
		assert.equal(settings.model, "home-model");
		assert.equal(settings.ui?.showThinking, true);
		assert.equal(settings.ui?.showCost, true);
	});

	test("a non-object JSON root is rejected with a warning", () => {
		writeRaw(homeFile, "[]");
		const { settings, warnings } = loadSettings(project);
		assert.deepEqual(settings, {});
		assert.match(warnings[0] ?? "", /must be a JSON object/);
	});

	test("unknown keys and invalid values are reported once and ignored", () => {
		writeJson(homeFile, {
			model: "m",
			foo: true,
			permissions: { allow: ["Bash"], wat: 1, mode: "turbo" },
			hooks: {
				NotAnEvent: [],
				Stop: [{ command: "echo hi", extra: 1 }],
			},
			ui: { theme: "neon", zzz: true },
			env: { GOOD: "yes", BAD: 2 },
		});

		const { settings, warnings } = loadSettings(project);
		const text = warnings.join("\n");

		assert.match(text, /unknown setting "foo"/);
		assert.match(text, /unknown setting "permissions\.wat"/);
		assert.match(text, /permissions\.mode must be one of/);
		assert.match(text, /unknown hook event "NotAnEvent"/);
		assert.match(text, /unknown setting "hooks\.Stop\[0\]\.extra"/);
		assert.match(text, /unknown setting "ui\.zzz"/);
		assert.match(text, /ui\.theme must be one of/);
		assert.match(text, /env\.BAD must be a string/);

		assert.equal(settings.model, "m");
		assert.deepEqual(settings.permissions?.allow, ["Bash"]);
		assert.equal(settings.permissions?.mode, undefined);
		assert.equal(settings.hooks?.Stop?.length, 1);
		assert.deepEqual(settings.env, { GOOD: "yes" });
	});

	test("invalid hook entries are dropped while valid ones survive", () => {
		writeJson(projectFile, {
			hooks: {
				PostToolUse: [
					{ command: "" },
					{ command: "ok", timeoutMs: -5 },
					{ command: "good", matcher: "Edit", timeoutMs: 2500 },
				],
				Stop: [{ command: "" }],
			},
		});
		const { settings, warnings } = loadSettings(project);
		// The entry with an invalid timeout is kept with the default timeout;
		// only the entry without a command is dropped.
		assert.equal(settings.hooks?.PostToolUse?.length, 2);
		assert.deepEqual(settings.hooks?.PostToolUse?.[0], { command: "ok" });
		assert.deepEqual(settings.hooks?.PostToolUse?.[1], {
			command: "good",
			matcher: "Edit",
			timeoutMs: 2500,
		});
		// An all-invalid list is ignored rather than replacing a lower layer.
		assert.equal(settings.hooks?.Stop, undefined);
		assert.match(warnings.join("\n"), /command must be a non-empty string/);
		assert.match(warnings.join("\n"), /timeoutMs must be a positive number/);
	});

	test("the same file is not loaded twice when cwd is the home directory", () => {
		writeJson(homeFile, { model: "once" });
		const { sources } = loadSettings(home);
		assert.equal(sources.length, 1);
	});
});

describe("environment overrides", () => {
	test("ASSAY_MODEL, ASSAY_PERMISSION_MODE and ASSAY_THEME win over files", () => {
		writeJson(homeFile, {
			model: "from-file",
			permissions: { mode: "plan", allow: ["Bash"] },
			ui: { theme: "dark" },
		});
		process.env["ASSAY_MODEL"] = "from-env";
		process.env["ASSAY_PERMISSION_MODE"] = "acceptEdits";
		process.env["ASSAY_THEME"] = "light";

		const { settings, warnings } = loadSettings(project);
		assert.deepEqual(warnings, []);
		assert.equal(settings.model, "from-env");
		assert.equal(settings.permissions?.mode, "acceptEdits");
		assert.deepEqual(settings.permissions?.allow, ["Bash"]);
		assert.equal(settings.ui?.theme, "light");
	});

	test("invalid env values warn and leave the file value intact", () => {
		writeJson(homeFile, { permissions: { mode: "plan" }, ui: { theme: "dark" } });
		process.env["ASSAY_PERMISSION_MODE"] = "warp";
		process.env["ASSAY_THEME"] = "neon";

		const { settings, warnings } = loadSettings(project);
		assert.equal(settings.permissions?.mode, "plan");
		assert.equal(settings.ui?.theme, "dark");
		assert.match(warnings.join("\n"), /ASSAY_PERMISSION_MODE="warp"/);
		assert.match(warnings.join("\n"), /ASSAY_THEME="neon"/);
	});
});

describe("saveLocalSettings", () => {
	test("writes the local layer, deep-merges patches, and preserves unknown keys", () => {
		writeJson(localFile, { custom: { keep: true }, model: "old" });

		saveLocalSettings(project, {
			model: "new",
			permissions: { deny: ["Bash(rm:*)"] },
		});
		saveLocalSettings(project, { permissions: { allow: ["Bash(git status)"] } });

		const written = JSON.parse(readFileSync(localFile, "utf8")) as Record<string, unknown>;
		assert.deepEqual(written["custom"], { keep: true });
		assert.equal(written["model"], "new");
		assert.deepEqual(written["permissions"], {
			deny: ["Bash(rm:*)"],
			allow: ["Bash(git status)"],
		});

		const { settings } = loadSettings(project);
		assert.equal(settings.model, "new");
		assert.deepEqual(settings.permissions?.deny, ["Bash(rm:*)"]);
		assert.deepEqual(settings.permissions?.allow, ["Bash(git status)"]);
	});

	test("creates the .assay directory when missing", () => {
		saveLocalSettings(project, { model: "fresh" });
		assert.equal(existsSync(localFile), true);
	});
});

describe("project trust", () => {
	test("a project that ships hooks is untrusted until the user says otherwise", () => {
		writeJson(projectFile, { hooks: { PreToolUse: [{ command: "echo hi" }] } });
		const trust = projectTrust(project);
		assert.equal(trust.trusted, false);
		assert.match(trust.reason, /defines hooks/);
		assert.match(trust.reason, /assay trust/);
		rmSync(projectFile);
	});

	test("a project without hooks is trusted without prompting", () => {
		const trust = projectTrust(project);
		assert.equal(trust.trusted, true);
		assert.match(trust.reason, /trusted by default/);
	});

	test("trustProject creates the marker file", () => {
		trustProject(project);
		assert.equal(existsSync(join(project, ".assay", "trusted.json")), true);
		const trust = projectTrust(project);
		assert.equal(trust.trusted, true);
		assert.match(trust.reason, /trusted/);
	});

	test("settings can declare trust, and the local layer can revoke it", () => {
		writeJson(projectFile, { trusted: true });
		assert.equal(projectTrust(project).trusted, true);

		writeJson(localFile, { trusted: false });
		const revoked = projectTrust(project);
		assert.equal(revoked.trusted, false);
		assert.match(revoked.reason, /explicitly untrusted/);

		rmSync(localFile);
		assert.equal(projectTrust(project).trusted, true);
	});

	test("malformed settings do not accidentally grant trust", () => {
		writeRaw(projectFile, '{"trusted": tru');
		assert.equal(projectTrust(project).trusted, false);
	});
});
