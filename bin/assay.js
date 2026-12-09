#!/usr/bin/env node
// Launcher.
//
// Modern Node (>= 22.18) runs the TypeScript sources directly, which is what a
// checkout should do — edits take effect immediately. Older Node cannot strip
// types, so it runs the compiled `dist/` build instead, with a note when that
// build is older than the sources.
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const built = path.join(root, "dist", "cli.js");
const source = path.join(root, "src", "cli.ts");

const [major, minor] = process.versions.node.split(".").map(Number);
const canRunTypeScript =
	(major ?? 0) > 22 || ((major ?? 0) === 22 && (minor ?? 0) >= 18) || Boolean(process.features?.typescript);

if (canRunTypeScript || !existsSync(built)) {
	if (!canRunTypeScript && !existsSync(built)) {
		process.stderr.write(
			`assay needs a build for Node ${process.version}.\n\n` +
				`  Native TypeScript support requires Node >= 22.18.\n` +
				`  Either upgrade Node, or build once with a newer Node:\n` +
				`    cd ${root} && npm run build\n\n`,
		);
		process.exit(1);
	}
	await import(pathToFileURL(source).href);
} else {
	// Older Node: the build is the only option. Warn when it lags the sources so
	// a local edit never fails silently.
	try {
		if (statSync(source).mtimeMs > statSync(built).mtimeMs) {
			process.stderr.write("assay: using dist/ which is older than src/; run `npm run build` to refresh.\n");
		}
	} catch {
		// mtime is advisory only
	}
	await import(pathToFileURL(built).href);
}
