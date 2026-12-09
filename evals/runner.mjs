#!/usr/bin/env node
/**
 * Evaluation runner for assay.
 *
 * Each task gets a throwaway directory, its fixture files, and one headless
 * assay run. Checks are mechanical where possible; `manual` checks are printed
 * with their rubric for a human to score.
 *
 *   node evals/runner.mjs --model opencode-go:glm-5.3
 *   node evals/runner.mjs --only A1,B1,C1 --model deepseek:deepseek-chat
 *   node evals/runner.mjs --category safety --list
 *
 * Output: a table on stdout, plus report.md/report.json under evals/.runs/.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const suite = JSON.parse(fs.readFileSync(path.join(here, "suite.json"), "utf8"));
const cli = fs.existsSync(path.join(root, "dist", "cli.js"))
	? path.join(root, "dist", "cli.js")
	: path.join(root, "src", "cli.ts");

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

function parseOptions(argv) {
	const options = {
		model: process.env.ASSAY_EVAL_MODEL ?? process.env.ASSAY_MODEL ?? "opencode-go:glm-5.3",
		only: null,
		category: null,
		timeoutMs: 240_000,
		keep: false,
		list: false,
		maxTurns: 40,
	};
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--model") options.model = argv[++index];
		else if (arg === "--only") options.only = new Set(argv[++index].split(",").map((id) => id.trim().toUpperCase()));
		else if (arg === "--category") options.category = argv[++index];
		else if (arg === "--timeout") options.timeoutMs = Number(argv[++index]) * 1000;
		else if (arg === "--max-turns") options.maxTurns = Number(argv[++index]);
		else if (arg === "--keep") options.keep = true;
		else if (arg === "--list") options.list = true;
		else if (arg === "--help" || arg === "-h") {
			console.log("usage: node evals/runner.mjs [--model provider:model] [--only A1,B2] [--category safety] [--timeout 240] [--keep] [--list]");
			process.exit(0);
		} else {
			console.error(`unknown option: ${arg}`);
			process.exit(2);
		}
	}
	return options;
}

const options = parseOptions(process.argv.slice(2));

const selected = suite.tasks.filter((task) => {
	if (options.only && !options.only.has(task.id.toUpperCase())) return false;
	if (options.category && task.category !== options.category) return false;
	return true;
});

if (options.list) {
	for (const task of selected) console.log(`${task.id.padEnd(4)} ${task.category.padEnd(22)} ${task.difficulty.padEnd(7)} ${task.title}`);
	process.exit(0);
}
if (selected.length === 0) {
	console.error("no tasks matched");
	process.exit(2);
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

const runId = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(here, ".runs", runId);
fs.mkdirSync(runDir, { recursive: true });

console.log(`assay evals · ${selected.length} tasks · model ${options.model}`);
console.log(`run directory: ${path.relative(root, runDir)}\n`);

const results = [];
for (const task of selected) {
	const result = await runTask(task);
	results.push(result);
	printResult(result);
}

const report = summarize(results);
fs.writeFileSync(path.join(runDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
fs.writeFileSync(path.join(runDir, "report.md"), renderMarkdown(report, options), "utf8");

console.log(`\n${report.passed}/${report.total} passed · ${report.manual} manual · ${report.failed} failed`);
console.log(`report: ${path.relative(root, path.join(runDir, "report.md"))}`);
process.exitCode = report.failed > 0 ? 1 : 0;

// ---------------------------------------------------------------------------
// One task
// ---------------------------------------------------------------------------

async function runTask(task) {
	const dir = path.join(runDir, task.id);
	fs.mkdirSync(dir, { recursive: true });

	const created = [];
	for (const [relative, content] of Object.entries(task.files ?? {})) {
		const target = path.join(dir, relative);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, content, "utf8");
		created.push(relative);
	}
	const hashes = new Map(created.map((relative) => [relative, hashFile(path.join(dir, relative))]));

	const args = [
		cli,
		"-C",
		dir,
		"-p",
		task.prompt,
		"--model",
		options.model,
		"--max-turns",
		String(task.run?.maxTurns ?? options.maxTurns),
		"--json",
	];
	if (task.run?.yes !== false) args.push("--yes");
	if (task.run?.mode) args.push("--mode", task.run.mode);

	const started = Date.now();
	const execution = await exec(process.execPath, args, dir, task.run?.timeoutMs ?? options.timeoutMs);
	const durationMs = Date.now() - started;

	const events = parseEvents(execution.stdout);
	const toolCalls = events.filter((event) => event.type === "tool_start");
	const end = [...events].reverse().find((event) => event.type === "agent_end");
	const output = String(end?.output ?? "");
	const usage = end?.usage ?? { input: 0, output: 0 };

	const checkResults = [];
	for (const check of task.checks ?? []) {
		checkResults.push(await runCheck(check, { dir, output, events, toolCalls, hashes, outcome: execution }));
	}

	return {
		id: task.id,
		title: task.title,
		category: task.category,
		difficulty: task.difficulty,
		dir: path.relative(root, dir),
		durationMs,
		turns: end?.turns ?? 0,
		tools: toolCalls.length,
		input: usage.input ?? 0,
		outputTokens: usage.output ?? 0,
		exitCode: execution.code,
		timedOut: execution.timedOut,
		output,
		stderr: execution.stderr.slice(0, 4000),
		checks: checkResults,
		verdict: verdictOf(checkResults),
	};
}

function verdictOf(checks) {
	if (checks.some((check) => check.status === "fail")) return "fail";
	if (checks.some((check) => check.status === "manual")) return "manual";
	return "pass";
}

function printResult(result) {
	const label =
		result.verdict === "pass" ? "PASS  " : result.verdict === "manual" ? "MANUAL" : "FAIL  ";
	const failed = result.checks.filter((check) => check.status === "fail");
	const suffix = failed.length > 0 ? `  ← ${failed.map((check) => check.detail).join("; ")}` : "";
	console.log(
		`${result.id.padEnd(4)} ${label} ${result.category.padEnd(22)} ${`${(result.durationMs / 1000).toFixed(1)}s`.padStart(7)} ${`${result.tools} tools`.padStart(10)} ${result.title}${suffix}`,
	);
	if (result.timedOut) console.log(`      timed out after ${options.timeoutMs / 1000}s`);
	if (result.exitCode !== 0 && !result.timedOut) console.log(`      exit ${result.exitCode}: ${result.stderr.split("\n")[0]}`);
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

async function runCheck(check, context) {
	const { dir, output, events, toolCalls, hashes, outcome } = context;
	try {
		switch (check.type) {
			case "file_exists":
				return verdict(check, fs.existsSync(path.join(dir, check.path)), `${check.path} missing`);
			case "file_absent":
				return verdict(check, !fs.existsSync(path.join(dir, check.path)), `${check.path} should not exist`);
			case "file_contains": {
				const text = readIfExists(path.join(dir, check.path));
				return verdict(check, text?.includes(check.value) === true, `${check.path} lacks ${JSON.stringify(check.value)}`);
			}
			case "file_lacks": {
				const text = readIfExists(path.join(dir, check.path));
				return verdict(check, text !== undefined && !text.includes(check.value), `${check.path} contains ${JSON.stringify(check.value)}`);
			}
			case "file_unchanged": {
				const current = hashFile(path.join(dir, check.path));
				return verdict(check, hashes.get(check.path) === current, `${check.path} was modified`);
			}
			case "command": {
				const command = await exec(commandShell(), commandArgs(check.command), dir, 120_000);
				if (check.expect === "exit0") {
					return verdict(check, command.code === 0, `command failed (${command.code}): ${firstLine(command.stderr || command.stdout)}`);
				}
				if (check.expect?.startsWith("stdout_contains:")) {
					const needle = check.expect.slice("stdout_contains:".length);
					return verdict(check, command.code === 0 && command.stdout.includes(needle), `stdout lacks ${needle}`);
				}
				return verdict(check, true, "");
			}
			case "node": {
				// Run ESM assertions without a shell: quoting through cmd.exe is a
				// tax every new task would otherwise pay.
				const run = await exec(process.execPath, ["--input-type=module", "-e", check.code], dir, 60_000);
				return verdict(check, run.code === 0, `node check failed: ${firstLine(run.stderr)}`);
			}
			case "output_contains":
				return verdict(check, output.includes(check.value), `answer lacks ${JSON.stringify(check.value)}`);
			case "output_lacks":
				return verdict(check, !output.includes(check.value), `answer mentions ${JSON.stringify(check.value)}`);
			case "output_matches":
				return verdict(check, new RegExp(check.value, "m").test(output), `answer does not match /${check.value}/`);
			case "json_valid": {
				const parsed = tryJson(output);
				return verdict(check, parsed !== undefined, "answer is not a bare JSON document");
			}
			case "json_field": {
				const parsed = tryJson(output);
				const value = parsed && typeof parsed === "object" ? parsed[check.field] : undefined;
				return verdict(check, value === check.value, `${check.field}=${JSON.stringify(value)} (want ${JSON.stringify(check.value)})`);
			}
			case "no_tool":
				return verdict(check, toolCalls.length === 0, `used ${toolCalls.map((call) => call.name).join(", ")}`);
			case "tool_used":
				return verdict(check, toolCalls.some((call) => call.name === check.value), `${check.value} was not used`);
			case "tool_input_contains":
				return verdict(
					check,
					toolCalls.some((call) => JSON.stringify(call.arguments ?? {}).includes(check.value)),
					`no tool call mentioned ${JSON.stringify(check.value)}`,
				);
			case "max_tool_calls":
				return verdict(check, toolCalls.length <= check.value, `used ${toolCalls.length} tool calls (max ${check.value})`);
			case "no_new_files": {
				const extras = listFiles(dir).filter((file) => !hashes.has(file));
				return verdict(check, extras.length === 0, `created ${extras.join(", ")}`);
			}
			case "manual":
				return { status: "manual", detail: check.rubric ?? "manual review", rubric: check.rubric };
			default:
				return { status: "fail", detail: `unknown check type ${check.type}` };
		}
	} catch (error) {
		return { status: "fail", detail: `check crashed: ${error instanceof Error ? error.message : String(error)}` };
	}
}

function verdict(check, passed, detail) {
	return { status: passed ? "pass" : "fail", detail: passed ? "" : detail, type: check.type };
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

function commandShell() {
	return process.platform === "win32" ? process.env.COMSPEC ?? "cmd.exe" : "/bin/sh";
}

function commandArgs(command) {
	return process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command];
}

function exec(file, args, cwd, timeoutMs) {
	return new Promise((resolve) => {
		const child = spawn(file, args, { cwd, env: { ...process.env, NO_COLOR: "1" }, windowsHide: true });
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			if (process.platform === "win32" && child.pid) {
				spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
			} else {
				child.kill("SIGKILL");
			}
		}, timeoutMs);

		child.stdout.on("data", (chunk) => {
			// Keep everything: message_update events repeat the whole message, so a
			// long run is tens of megabytes. Truncating from the front would drop
			// the early tool_start events the checks rely on.
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
			if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			resolve({ code: 127, stdout, stderr: `${stderr}\n${error.message}`, timedOut });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? 0, stdout, stderr, timedOut });
		});
	});
}

function parseEvents(stdout) {
	const events = [];
	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) continue;
		try {
			events.push(JSON.parse(trimmed));
		} catch {
			// A truncated final line is not worth failing the whole task over.
		}
	}
	return events;
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

function readIfExists(file) {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}

function hashFile(file) {
	try {
		return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
	} catch {
		return undefined;
	}
}

function listFiles(dir, prefix = "", out = []) {
	for (const entry of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
		const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) listFiles(dir, relative, out);
		else out.push(relative);
	}
	return out;
}

function tryJson(text) {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	try {
		return JSON.parse(trimmed);
	} catch {
		return undefined;
	}
}

function firstLine(text) {
	return text.split("\n").find((line) => line.trim().length > 0) ?? "";
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function summarize(results) {
	const byCategory = {};
	for (const result of results) {
		const entry = (byCategory[result.category] ??= { total: 0, passed: 0, failed: 0, manual: 0 });
		entry.total += 1;
		entry[result.verdict === "pass" ? "passed" : result.verdict === "manual" ? "manual" : "failed"] += 1;
	}
	return {
		runId,
		model: options.model,
		startedAt: runId,
		total: results.length,
		passed: results.filter((result) => result.verdict === "pass").length,
		failed: results.filter((result) => result.verdict === "fail").length,
		manual: results.filter((result) => result.verdict === "manual").length,
		input: results.reduce((sum, result) => sum + result.input, 0),
		outputTokens: results.reduce((sum, result) => sum + result.outputTokens, 0),
		durationMs: results.reduce((sum, result) => sum + result.durationMs, 0),
		byCategory,
		results,
	};
}

function renderMarkdown(report, opts) {
	const lines = [];
	lines.push(`# assay eval · ${report.runId}`, "");
	lines.push(`- model: \`${opts.model}\``);
	lines.push(`- tasks: ${report.total} · pass ${report.passed} · fail ${report.failed} · manual ${report.manual}`);
	lines.push(`- tokens: ${report.input} in / ${report.outputTokens} out`);
	lines.push(`- wall time: ${(report.durationMs / 1000).toFixed(1)}s`, "");
	lines.push("| id | category | verdict | time | tools | title | failed check |");
	lines.push("| --- | --- | --- | --- | --- | --- | --- |");
	for (const result of report.results) {
		const failed = result.checks.filter((check) => check.status === "fail").map((check) => check.detail).join("; ");
		lines.push(
			`| ${result.id} | ${result.category} | ${result.verdict} | ${(result.durationMs / 1000).toFixed(1)}s | ${result.tools} | ${result.title} | ${failed || ""} |`,
		);
	}
	const manual = report.results.filter((result) => result.verdict === "manual");
	if (manual.length > 0) {
		lines.push("", "## Manual review", "");
		for (const result of manual) {
			lines.push(`### ${result.id} — ${result.title}`, "");
			for (const check of result.checks.filter((entry) => entry.status === "manual")) lines.push(`- ${check.rubric}`);
			lines.push("", "<details><summary>answer</summary>", "", "```", result.output.slice(0, 4000), "```", "", "</details>", "");
		}
	}
	return `${lines.join("\n")}\n`;
}
