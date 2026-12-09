/**
 * Offline demo: the real runtime, the real tools, a scripted model.
 *
 *   node examples/demo.ts
 *
 * It writes into a throwaway directory so it never touches your project. Read
 * the event stream as a transcript: this is exactly what the terminal renderer
 * consumes.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { AssayRuntime } from "../src/runtime.ts";
import { createMockProvider } from "../src/provider/mock.ts";
import { registerProvider } from "../src/provider/registry.ts";
import type { AgentEvent } from "../src/core/types.ts";

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "assay-demo-"));
await fs.mkdir(path.join(workspace, "src"), { recursive: true });
await fs.writeFile(
	path.join(workspace, "src", "greet.ts"),
	'export function greet(name: string): string {\n\treturn `hello ${name}`;\n}\n',
	"utf8",
);

const provider = createMockProvider(
	[
		{
			text: "Let me look at the file first.",
			toolCalls: [{ name: "Read", arguments: { path: "src/greet.ts" } }],
		},
		{
			toolCalls: [
				{
					name: "Edit",
					arguments: {
						path: "src/greet.ts",
						old_string: "\treturn `hello ${name}`;",
						new_string: "\treturn `hello, ${name}!`;",
					},
				},
			],
		},
		{
			toolCalls: [{ name: "Bash", arguments: { command: "node -e \"console.log('ok')\"", description: "smoke test" } }],
		},
		{
			text: "Changed the greeting to `hello, <name>!` and confirmed the module still runs.",
		},
	],
	"mock",
);
registerProvider(provider);

function render(event: AgentEvent): void {
	switch (event.type) {
		case "message_update":
			if (event.delta.type === "text_delta") process.stdout.write(event.delta.text);
			return;
		case "tool_start":
			process.stdout.write(`\n\n⏺ ${event.summary || event.name}\n`);
			return;
		case "tool_end": {
			const text = event.result.content
				.map((block) => (block.type === "text" ? block.text : ""))
				.join("\n")
				.split("\n")
				.slice(0, 4)
				.join("\n");
			process.stdout.write(`  ⎿ ${event.isError ? "error: " : ""}${text}\n`);
			return;
		}
		case "agent_end":
			process.stdout.write(
				`\n\n── ${event.turns} turns · ${event.usage.input} in / ${event.usage.output} out ──\n`,
			);
			return;
		default:
			return;
	}
}

const runtime = await AssayRuntime.create({
	cwd: workspace,
	renderer: { handle: render },
	ask: async () => true,
	settings: { model: "mock:mock", permissions: { mode: "bypass" } },
});

process.stdout.write(`workspace: ${workspace}\n\n› Add a comma and an exclamation mark to the greeting, then check it runs.\n\n`);
const result = await runtime.submit("Add a comma and an exclamation mark to the greeting, then check it runs.");

process.stdout.write(`\nfinal: ${result.text}\n`);
process.stdout.write(`\ngreet.ts after the run:\n${await fs.readFile(path.join(workspace, "src", "greet.ts"), "utf8")}`);

await fs.rm(workspace, { recursive: true, force: true });
