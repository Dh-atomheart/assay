/**
 * Filesystem primitives shared by the tools: the read-before-edit tracker,
 * content hashing, atomic writes, and a bounded directory walker.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { FileTracker } from "../core/types.ts";

export interface FileVersion {
	mtimeMs: number;
	size: number;
	hash: string;
}

/** SHA-256 hex digest of a string or byte buffer. */
export function sha256(data: string | Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

function trackerKey(path: string): string {
	const absolute = join(path);
	return process.platform === "win32" || process.platform === "darwin" ? absolute.toLowerCase() : absolute;
}

/**
 * In-memory `FileTracker`.
 *
 * A file counts as read only after `markRead` records its version. `isStale`
 * compares the recorded mtime and size with the current stat; a missing file
 * counts as stale because the version the model saw can no longer be edited.
 */
export function createFileTracker(): FileTracker {
	const versions = new Map<string, FileVersion>();
	return {
		markRead(path, meta) {
			versions.set(trackerKey(path), { mtimeMs: meta.mtimeMs, size: meta.size, hash: meta.hash });
		},
		get(path) {
			const recorded = versions.get(trackerKey(path));
			return recorded ? { ...recorded } : undefined;
		},
		async isStale(path) {
			const recorded = versions.get(trackerKey(path));
			if (!recorded) return true;
			try {
				const info = await stat(path);
				if (!info.isFile()) return true;
				return info.mtimeMs !== recorded.mtimeMs || info.size !== recorded.size;
			} catch {
				return true;
			}
		},
	};
}

/**
 * Replace a file by writing a sibling temp file and renaming it over the
 * target. A crash or abort leaves either the old file or the new one, never
 * half of both. The caller creates missing parent directories.
 */
export async function writeFileAtomic(target: string, data: string | Uint8Array): Promise<void> {
	const temp = join(dirname(target), `.${basename(target)}.assay-${process.pid}-${randomUUID().slice(0, 8)}.tmp`);
	try {
		await writeFile(temp, data);
		await rename(temp, target);
	} finally {
		await rm(temp, { force: true }).catch(() => undefined);
	}
}

/** Narrow an unknown thrown value to an errno-style exception. */
export function isErrnoException(error: unknown, code?: string): error is NodeJS.ErrnoException {
	if (typeof error !== "object" || error === null || !("code" in error)) return false;
	return code === undefined || (error as { code?: unknown }).code === code;
}

/** Directory names the default walk never enters. */
export const DEFAULT_IGNORED_DIRS: readonly string[] = ["node_modules", ".git", "dist", "build"];

export interface WalkEntry {
	/** Absolute path of the file. */
	path: string;
	/** Path relative to the walk root, always using forward slashes. */
	rel: string;
}

export interface WalkStats {
	visited: number;
	limited: boolean;
}

export interface WalkOptions {
	/** Extra directory names to skip, matched case-insensitively on Windows/macOS. */
	ignoreDirs?: Iterable<string>;
	/** Stop after visiting this many filesystem entries. Default: 50000. */
	maxEntries?: number;
	/** Stop descending after this many levels. Default: 30. */
	maxDepth?: number;
	signal?: AbortSignal;
	/** Optional caller-owned counters so the tool can report a bounded scan. */
	stats?: WalkStats;
}

/**
 * Walk files under `root`, skipping ignored directories, symlinks (which can
 * form cycles), and anything beyond the entry/depth budgets. Directory
 * entries are visited in sorted order so results are deterministic.
 */
export async function* walkFiles(root: string, options: WalkOptions = {}): AsyncGenerator<WalkEntry> {
	const insensitive = process.platform === "win32" || process.platform === "darwin";
	const ignore = new Set<string>([...DEFAULT_IGNORED_DIRS, ...(options.ignoreDirs ?? [])]);
	const maxEntries = options.maxEntries ?? 50_000;
	const maxDepth = options.maxDepth ?? 30;
	const stats = options.stats ?? { visited: 0, limited: false };
	const stack: Array<{ dir: string; rel: string; depth: number }> = [{ dir: root, rel: "", depth: 0 }];

	while (stack.length > 0) {
		if (options.signal?.aborted) return;
		const current = stack.pop()!;
		let entries;
		try {
			entries = await readdir(current.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		entries.sort((left, right) => left.name.localeCompare(right.name));

		const subdirectories: Array<{ dir: string; rel: string; depth: number }> = [];
		for (const entry of entries) {
			if (options.signal?.aborted) return;
			if (stats.visited >= maxEntries) {
				stats.limited = true;
				return;
			}
			stats.visited += 1;

			const name = insensitive ? entry.name.toLowerCase() : entry.name;
			if (entry.isSymbolicLink()) continue;
			const rel = current.rel === "" ? entry.name : `${current.rel}/${entry.name}`;
			const absolute = join(current.dir, entry.name);

			if (entry.isDirectory()) {
				if (ignore.has(name)) continue;
				if (current.depth + 1 > maxDepth) {
					stats.limited = true;
					continue;
				}
				subdirectories.push({ dir: absolute, rel, depth: current.depth + 1 });
			} else if (entry.isFile()) {
				yield { path: absolute, rel };
			}
		}

		// Reverse push so the alphabetically first directory is explored first.
		for (let index = subdirectories.length - 1; index >= 0; index -= 1) {
			stack.push(subdirectories[index]!);
		}
	}
}

/** Create a directory tree, ignoring the "already exists" race. */
export async function ensureDirectory(path: string): Promise<void> {
	await mkdir(path, { recursive: true });
}
