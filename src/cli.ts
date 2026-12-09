#!/usr/bin/env node
/**
 * Entry point. Keep it boring: parse, dispatch, report, exit.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { HELP, parseArgs } from "./app/args.ts";
import type { CliArgs } from "./app/args.ts";
import { runPrint } from "./app/print.ts";
import { runRepl } from "./app/repl.ts";
import { globalSettingsPath, loadSettings, saveSettingsFile, trustProject } from "./config/index.ts";
import type { AssaySettings } from "./config/index.ts";
import { SessionStore } from "./session/index.ts";
import { ensureMemoryFile } from "./memory/index.ts";
import { detectShell } from "./util/shell.ts";
import { gitInfo } from "./util/git.ts";
import { listModels, listProviderDefinitions, providerStatus, resolveModel } from "./provider/index.ts";

const VERSION = "0.1.0";

async function main(argv: string[]): Promise<number> {
	// A closed pipe is a normal way for a CLI to lose its reader; it is not a
	// crash. On Windows this surfaces as EPIPE on stdout.
	process.stdout.on("error", (error: NodeJS.ErrnoException) => {
		if (error.code === "EPIPE") process.exit(0);
	});
	process.stderr.on("error", () => {});

	let args: CliArgs;
	try {
		args = parseArgs(argv);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
		return 2;
	}

	// A typo in -C should fail here, not inside the first tool call.
	const cwdStat = fs.statSync(args.cwd, { throwIfNoEntry: false });
	if (!cwdStat?.isDirectory()) {
		process.stderr.write(`Working directory not found: ${args.cwd}
`);
		return 2;
	}

	switch (args.command) {
		case "help":
			process.stdout.write(HELP);
			return 0;
		case "version":
			process.stdout.write(`assay ${VERSION}\n`);
			return 0;
		case "sessions":
			return listSessions(args);
		case "config":
			return showConfig(args);
		case "init":
			return initProject(args);
		case "doctor":
			return doctor(args);
		case "providers":
			return listProvidersCommand();
		case "models":
			return listModelsCommand(args);
		case "trust":
			trustProject(args.cwd);
			process.stdout.write(`Trusted ${args.cwd}. Hooks in .assay/settings.json may now run.\n`);
			return 0;
		case "run":
			return runPrint(args);
		case "repl":
		default:
			if (!process.stdin.isTTY) {
				// Piped input without -p still means "answer this".
				return runPrint({ ...args, print: true });
			}
			if (!process.stdout.isTTY) {
				process.stderr.write(
					'Interactive mode needs a terminal on stdout.\nUse `assay -p "..."` when redirecting output.\n',
				);
				return 2;
			}
			return runRepl(args);
	}
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

function listSessions(args: CliArgs): number {
	const sessions = SessionStore.list(args.cwd);
	if (sessions.length === 0) {
		process.stdout.write("No sessions for this directory.\n");
		return 0;
	}
	for (const session of sessions.slice(0, 30)) {
		const when = new Date(session.updatedAt).toISOString().replace("T", " ").slice(0, 16);
		process.stdout.write(`${session.id}  ${when}  ${String(session.messageCount).padStart(3)} msgs  ${session.title}\n`);
	}
	return 0;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function showConfig(args: CliArgs): number {
	const [action, key, ...tail] = args.rest;
	const value = tail.join(" ").trim();

	if (action === "set") return setSetting(args, key, value);
	if (action === "get") return getSetting(args, key);
	if (action === "path") return configPaths(args);

	const { settings, sources, warnings } = loadSettings(args.cwd);
	process.stdout.write(`working directory: ${args.cwd}\n\n`);
	process.stdout.write(`sources:\n${sources.length ? sources.map((source) => `  ${source}`).join("\n") : "  (defaults only)"}\n\n`);
	if (Object.keys(settings).length === 0) {
		process.stdout.write("No overrides. Defaults: mode=default, compactAt=0.8, theme=auto, showCost=true.\n");
	} else {
		process.stdout.write("overrides:\n");
		process.stdout.write(`${JSON.stringify(settings, null, 2)}\n`);
	}
	process.stdout.write("\nWrite one with: assay config set model deepseek:deepseek-chat [--global]\n");
	for (const warning of warnings) process.stderr.write(`warning: ${warning}\n`);
	return 0;
}

function configPaths(args: CliArgs): number {
	const { sources } = loadSettings(args.cwd);
	process.stdout.write(`global:  ${globalSettingsPath()}\n`);
	process.stdout.write(`project: ${path.join(args.cwd, ".assay", "settings.json")}\n`);
	process.stdout.write(`local:   ${path.join(args.cwd, ".assay", "settings.local.json")}\n\n`);
	process.stdout.write(sources.length ? `active:\n${sources.map((source) => `  ${source}`).join("\n")}\n` : "active: defaults only\n");
	return 0;
}

const SETTABLE_KEYS = new Set([
	"model",
	"permissions.mode",
	"permissions.allow",
	"permissions.deny",
	"permissions.ask",
	"ui.theme",
	"ui.showCost",
	"ui.showThinking",
	"ui.color",
	"context.compactAt",
]);

function coerceSetting(key: string, raw: string): unknown {
	if (key === "permissions.allow" || key === "permissions.deny" || key === "permissions.ask") {
		return raw
			.split(",")
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0);
	}
	if (key === "ui.color") {
		if (raw !== "auto" && raw !== "always" && raw !== "never") {
			throw new Error("ui.color must be auto, always or never.");
		}
		return raw;
	}
	if (raw === "true") return true;
	if (raw === "false") return false;
	if (key === "context.compactAt") {
		const parsed = Number(raw);
		if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= 1) {
			throw new Error("compactAt must be between 0 and 1.");
		}
		return parsed;
	}
	return raw;
}

function setSetting(args: CliArgs, key: string | undefined, raw: string): number {
	if (!key) {
		process.stderr.write(`Usage: assay config set <key> <value>\nKeys: ${[...SETTABLE_KEYS].join(", ")}\n`);
		return 2;
	}
	if (!SETTABLE_KEYS.has(key)) {
		process.stderr.write(`Unknown setting "${key}". Keys: ${[...SETTABLE_KEYS].join(", ")}\n`);
		return 2;
	}
	if (raw.length === 0) {
		process.stderr.write(`Missing value for ${key}.\n`);
		return 2;
	}

	let value: unknown;
	try {
		value = coerceSetting(key, raw);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		return 2;
	}

	if (key === "model") {
		try {
			const resolved = resolveModel(String(value));
			value = `${resolved.model.provider}:${resolved.model.id}`;
		} catch (error) {
			// Gateways accept ids the catalog cannot know; only reject bad providers.
			if (!/Unknown provider/.test(error instanceof Error ? error.message : "")) {
				process.stderr.write(`assay: ${error instanceof Error ? error.message : String(error)}\n`);
				return 2;
			}
		}
	}

	const file = args.global ? globalSettingsPath() : path.join(args.cwd, ".assay", "settings.local.json");
	saveSettingsFile(file, buildPatch(key, value));
	process.stdout.write(`${key} = ${JSON.stringify(value)}\n`);
	process.stdout.write(`written to ${file}\n`);
	return 0;
}

function getSetting(args: CliArgs, key: string | undefined): number {
	if (!key) {
		process.stderr.write("Usage: assay config get <key>\n");
		return 2;
	}
	const { settings } = loadSettings(args.cwd);
	const value = key.split(".").reduce<unknown>((current, part) => {
		if (typeof current !== "object" || current === null) return undefined;
		return (current as Record<string, unknown>)[part];
	}, settings);
	process.stdout.write(`${value === undefined ? "(unset)" : JSON.stringify(value)}\n`);
	return 0;
}

function buildPatch(key: string, value: unknown): Partial<AssaySettings> {
	const patch: Record<string, unknown> = {};
	const parts = key.split(".");
	let cursor = patch;
	for (const part of parts.slice(0, -1)) {
		const next: Record<string, unknown> = {};
		cursor[part] = next;
		cursor = next;
	}
	cursor[parts[parts.length - 1]!] = value;
	return patch as Partial<AssaySettings>;
}

// ---------------------------------------------------------------------------
// Providers and models
// ---------------------------------------------------------------------------

function listProvidersCommand(): number {
	const statuses = providerStatus();
	const idWidth = Math.max(4, ...statuses.map((status) => status.id.length)) + 2;
	const apiWidth = Math.max(3, ...statuses.map((status) => status.api.length)) + 2;

	process.stdout.write(`${"PROVIDER".padEnd(idWidth)}${"API".padEnd(apiWidth)}${"MODELS".padStart(6)}  STATUS\n`);
	for (const status of statuses) {
		const state = status.configured
			? status.keySource === "config" || status.keySource === undefined
				? "local / no key needed"
				: status.keySource
			: `missing ${status.missingKey ?? "key"}`;
		process.stdout.write(
			`${status.id.padEnd(idWidth)}${status.api.padEnd(apiWidth)}${String(status.models).padStart(6)}  ${state}\n`,
		);
	}

	const configured = statuses.filter((status) => status.configured).length;
	process.stdout.write(`\n${statuses.length} providers · ${configured} configured\n`);
	process.stdout.write("Set a key with its environment variable, then pick a model: assay --model <provider>:<model>\n");
	for (const status of statuses) {
		if (status.note) process.stdout.write(`  ${status.id}: ${status.note}\n`);
	}
	return 0;
}

function listModelsCommand(args: CliArgs): number {
	const positional = args.rest.filter((entry) => !entry.startsWith("--"));
	const requested = positional[0];
	const definitions = listProviderDefinitions();
	if (requested && !definitions.some((definition) => definition.id === requested)) {
		process.stderr.write(`Unknown provider "${requested}". Known: ${definitions.map((d) => d.id).join(", ")}\n`);
		return 1;
	}

	for (const definition of definitions) {
		if (requested && definition.id !== requested) continue;
		const models = listModels(definition.id, { all: args.rest.includes("--all") });
		if (models.length === 0) continue;
		process.stdout.write(`\n${definition.label}  (${definition.id} · ${definition.api})\n`);
		for (const model of models) {
			const context = `${Math.round(model.contextWindow / 1000)}k`.padStart(5);
			const output = `${Math.round(model.maxOutput / 1000)}k`.padStart(4);
			const price = model.pricing ? `$${model.pricing.input}/${model.pricing.output}` : "—";
			process.stdout.write(`  ${model.id.padEnd(42)} ${context} ctx ${output} out  ${price} per Mtok\n`);
		}
	}
	process.stdout.write("\nUsage: assay --model <provider>:<model>\n");
	return 0;
}

// ---------------------------------------------------------------------------
// Init and doctor
// ---------------------------------------------------------------------------

function initProject(args: CliArgs): number {
	const file = ensureMemoryFile(args.cwd);
	process.stdout.write(`Created ${file}\n`);
	process.stdout.write("Add project conventions there; assay reads it every session.\n");
	return 0;
}

async function doctor(args: CliArgs): Promise<number> {
	const checks: Array<{ label: string; ok: boolean; detail: string }> = [];

	const [major, minor] = process.versions.node.split(".").map(Number);
	const canRunSource =
		(major ?? 0) > 22 || ((major ?? 0) === 22 && (minor ?? 0) >= 18) || Boolean(process.features.typescript);
	const hasBuild = fs.existsSync(new URL("../dist/cli.js", import.meta.url));
	checks.push({
		label: "node",
		ok: canRunSource || hasBuild,
		detail: `${process.version}${canRunSource ? "" : hasBuild ? " (using the compiled build)" : " (need >= 22.18 or a build)"}`,
	});

	const shell = detectShell();
	checks.push({ label: "shell", ok: true, detail: `${shell.command} -lc` });

	const git = await gitInfo(args.cwd);
	checks.push({ label: "git", ok: true, detail: git.isRepo ? `repo · ${git.branch}${git.dirty ? " (dirty)" : ""}` : "not a repository" });

	const statuses = providerStatus();
	const configured = statuses.filter((status) => status.configured);
	checks.push({
		label: "providers",
		ok: configured.length > 0,
		detail: `${configured.length}/${statuses.length} configured${configured.length ? ` · ${configured.map((status) => status.id).join(", ")}` : ""}`,
	});

	const { warnings } = loadSettings(args.cwd);
	checks.push({ label: "settings", ok: warnings.length === 0, detail: warnings.length ? `${warnings.length} warning(s)` : "ok" });

	const home = path.join(os.homedir(), ".assay");
	checks.push({
		label: "state dir",
		ok: fs.existsSync(home),
		detail: fs.existsSync(home) ? home : `${home} (created on first run)`,
	});

	process.stdout.write("assay doctor\n\n");
	for (const check of checks) {
		process.stdout.write(`${check.ok ? "  ok  " : "  !!  "} ${check.label.padEnd(12)} ${check.detail}\n`);
	}
	for (const warning of warnings) process.stdout.write(`\n  warning: ${warning}\n`);
	const failed = checks.filter((check) => !check.ok).length;
	process.stdout.write(failed === 0 ? "\nAll checks passed.\n" : `\n${failed} check(s) need attention.\n`);
	return failed === 0 ? 0 : 1;
}

main(process.argv.slice(2))
	.then((code) => {
		process.exitCode = code;
	})
	.catch((error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		process.stderr.write(`assay: ${message}\n`);
		if (process.env.ASSAY_DEBUG === "1" && error instanceof Error && error.stack) {
			process.stderr.write(`${error.stack}\n`);
		}
		process.exitCode = 1;
	});
