// Make the compiled entry point executable and keep the shebang intact.
import { chmod, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const entry = path.resolve("dist", "cli.js");
const source = await readFile(entry, "utf8");
if (!source.startsWith("#!")) {
	await writeFile(entry, `#!/usr/bin/env node\n${source}`);
}
try {
	await chmod(entry, 0o755);
} catch {
	// Windows has no executable bit; harmless.
}
