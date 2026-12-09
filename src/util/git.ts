import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface GitInfo {
	isRepo: boolean;
	branch?: string;
	dirty?: boolean;
	root?: string;
}

/**
 * Cheap git facts for the environment block. Never throws: a broken repo is a
 * missing fact, not a failed turn.
 */
export async function gitInfo(cwd: string): Promise<GitInfo> {
	try {
		const { stdout: root } = await run("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 3000 });
		const { stdout: branch } = await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeout: 3000 });
		const { stdout: status } = await run("git", ["status", "--porcelain"], { cwd, timeout: 3000 });
		return {
			isRepo: true,
			root: root.trim(),
			branch: branch.trim(),
			dirty: status.trim().length > 0,
		};
	} catch {
		return { isRepo: false };
	}
}
