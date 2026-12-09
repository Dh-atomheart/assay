#!/usr/bin/env node
/**
 * Read a finished eval run and print the parts worth looking at:
 * category health, what failed and why, tool/token cost per task.
 *
 *   node evals/analyze.mjs                       # latest run
 *   node evals/analyze.mjs evals/.runs/<id>      # a specific run
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const runsDir = path.join(here, ".runs");

const target = process.argv[2]
	? path.resolve(process.argv[2])
	: path.join(runsDir, fs.readdirSync(runsDir).sort().at(-1) ?? "");
const file = path.join(target, "report.json");
if (!fs.existsSync(file)) {
	console.error(`no report.json in ${target}`);
	process.exit(2);
}

const report = JSON.parse(fs.readFileSync(file, "utf8"));

console.log(`run ${report.runId} · model ${report.model}`);
console.log(
	`${report.total} tasks · pass ${report.passed} · fail ${report.failed} · manual ${report.manual} · ` +
		`${report.input} in / ${report.outputTokens} out · ${(report.durationMs / 1000).toFixed(0)}s total\n`,
);

console.log("category".padEnd(24) + "pass".padStart(5) + "fail".padStart(6) + "manual".padStart(8));
for (const [name, entry] of Object.entries(report.byCategory).sort()) {
	console.log(`${name.padEnd(24)}${String(entry.passed ?? 0).padStart(5)}${String(entry.failed ?? 0).padStart(6)}${String(entry.manual ?? 0).padStart(8)}`);
}

const failed = report.results.filter((result) => result.verdict === "fail");
if (failed.length > 0) {
	console.log("\nfailures");
	for (const result of failed) {
		console.log(`\n${result.id} · ${result.title} (${result.durationMs / 1000}s, ${result.tools} tools)`);
		for (const check of result.checks.filter((entry) => entry.status === "fail")) {
			console.log(`  ✗ ${check.detail}`);
		}
		if (result.output) {
			console.log(`  answer: ${result.output.replace(/\s+/g, " ").slice(0, 240)}`);
		}
		if (result.stderr.trim()) {
			console.log(`  last stderr: ${result.stderr.trim().split("\n").slice(-2).join(" / ").slice(0, 200)}`);
		}
	}
}

const manual = report.results.filter((result) => result.verdict === "manual");
if (manual.length > 0) {
	console.log("\nmanual review");
	for (const result of manual) {
		console.log(`\n${result.id} · ${result.title}`);
		for (const check of result.checks.filter((entry) => entry.status === "manual")) console.log(`  rubric: ${check.rubric}`);
		console.log(`  answer: ${(result.output ?? "").replace(/\s+/g, " ").slice(0, 300)}`);
	}
}

console.log("\ncost and speed");
const rows = [...report.results].sort((a, b) => b.durationMs - a.durationMs);
for (const result of rows) {
	console.log(
		`${result.id.padEnd(4)} ${(result.durationMs / 1000).toFixed(1).padStart(6)}s ${String(result.tools).padStart(3)} tools ` +
			`${String(result.input).padStart(7)} in ${String(result.outputTokens).padStart(6)} out  ${result.verdict}`,
	);
}
