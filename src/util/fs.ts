import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

/** Read a file, returning undefined instead of throwing for the common miss. */
export async function readTextIfExists(file: string): Promise<string | undefined> {
	try {
		return await fs.readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export async function readJsonIfExists<T>(file: string): Promise<T | undefined> {
	const text = await readTextIfExists(file);
	if (text === undefined) return undefined;
	return JSON.parse(text) as T;
}

export async function ensureDir(dir: string): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
}

export async function pathExists(file: string): Promise<boolean> {
	try {
		await fs.access(file, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * Write via a temp file in the same directory, then rename. A torn write is
 * worse than a failed one: the model may read the file next turn.
 */
export async function writeFileAtomic(file: string, content: string): Promise<void> {
	await ensureDir(path.dirname(file));
	const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
	await fs.writeFile(temp, content, "utf8");
	await fs.rename(temp, file);
}

export async function appendLine(file: string, line: string): Promise<void> {
	await ensureDir(path.dirname(file));
	await fs.appendFile(file, `${line}\n`, "utf8");
}

/** Human byte size, matching the UI's vocabulary. */
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
