import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { discoverSkills, loadSkill, parseFrontmatter } from "../src/skills/index.ts";

const roots: string[] = [];
const homeRoot = mkdtempSync(join(tmpdir(), "assay-skills-home-"));
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
process.env.HOME = homeRoot;
process.env.USERPROFILE = homeRoot;

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "assay-skills-"));
	roots.push(root);
	return root;
}

function write(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content, "utf8");
}

function writeSkill(directory: string, content: string): string {
	const path = join(directory, "SKILL.md");
	write(path, content);
	return path;
}

after(() => {
	process.env.HOME = originalHome;
	process.env.USERPROFILE = originalUserProfile;
	for (const root of roots) rmSync(root, { recursive: true, force: true });
	rmSync(homeRoot, { recursive: true, force: true });
});

describe("parseFrontmatter", () => {
	it("parses a normal block and keeps the body", () => {
		const parsed = parseFrontmatter("---\nname: deploy\ndescription: Ship the app\n---\n# Deploy\n\nRun it.");
		assert.deepEqual(parsed.data, { name: "deploy", description: "Ship the app" });
		assert.equal(parsed.body, "# Deploy\n\nRun it.");
	});

	it("handles CRLF, a BOM, and trailing spaces on the closing marker", () => {
		const parsed = parseFrontmatter("﻿---\r\nname: crlf\r\ndescription: windows\r\n---   \r\nBody");
		assert.deepEqual(parsed.data, { name: "crlf", description: "windows" });
		assert.equal(parsed.body, "Body");
	});

	it("returns the whole text when there is no frontmatter", () => {
		const parsed = parseFrontmatter("Just instructions.");
		assert.deepEqual(parsed.data, {});
		assert.equal(parsed.body, "Just instructions.");
	});

	it("returns the whole text when the block is unterminated", () => {
		const text = "---\nname: broken\nstill body";
		const parsed = parseFrontmatter(text);
		assert.deepEqual(parsed.data, {});
		assert.equal(parsed.body, text.trim());
	});

	it("accepts empty frontmatter", () => {
		const parsed = parseFrontmatter("---\n---\nBody only");
		assert.deepEqual(parsed.data, {});
		assert.equal(parsed.body, "Body only");
	});

	it("unquotes values, preserves colons, and strips comments", () => {
		const parsed = parseFrontmatter(
			[
				"---",
				'name: "deploy"',
				"description: 'Use when: shipping, it''s ready'",
				"tagline: Ship it # trailing comment",
				"homepage: https://example.com/#anchor",
				"---",
				"Body",
			].join("\n"),
		);
		assert.equal(parsed.data.name, "deploy");
		assert.equal(parsed.data.description, "Use when: shipping, it's ready");
		assert.equal(parsed.data.tagline, "Ship it");
		assert.equal(parsed.data.homepage, "https://example.com/#anchor");
	});

	it("unquotes a quoted value followed by a comment", () => {
		const parsed = parseFrontmatter(['---', 'description: "Ship it" # note', "---", ""].join("\n"));
		assert.equal(parsed.data.description, "Ship it");
	});

	it("parses literal and folded block scalars", () => {
		const literal = parseFrontmatter(
			["---", "description: |", "  First line.", "  Second line.", "name: x", "---", "Body"].join("\n"),
		);
		assert.equal(literal.data.description, "First line.\nSecond line.");
		assert.equal(literal.data.name, "x");

		const folded = parseFrontmatter(
			["---", "description: >", "  First line.", "  Second line.", "---", ""].join("\n"),
		);
		assert.equal(folded.data.description, "First line. Second line.");
	});

	it("ignores malformed lines and never promotes nested keys", () => {
		const parsed = parseFrontmatter(
			["---", "no colon here", ": no key", "nested:", "  child: value", "name: kept", "---", ""].join("\n"),
		);
		// A parent key with no inline value is kept as an empty string; its
		// indented children are not flattened into top-level keys.
		assert.deepEqual(parsed.data, { nested: "", name: "kept" });
	});
});

describe("discoverSkills", () => {
	it("finds project, legacy, and user skills and skips invalid ones", () => {
		const cwd = tempRoot();
		writeSkill(
			join(cwd, ".assay", "skills", "deploy"),
			"---\nname: deploy-it\ndescription: Ship the application.\n---\nDeploy steps.",
		);
		writeSkill(join(cwd, ".skills", "legacy"), "---\ndescription: Old project skill.\n---\nLegacy body.");
		writeSkill(join(cwd, ".assay", "skills", "broken"), "---\nname: broken\n---\nNo description.");
		writeSkill(join(homeRoot, ".assay", "skills", "user-skill"), "---\ndescription: A user skill.\n---\nUser body.");
		write(join(cwd, ".assay", "skills", "stray.md"), "not a directory");

		const skills = discoverSkills(cwd);
		assert.deepEqual(skills.map((skill) => skill.name), ["deploy-it", "legacy", "user-skill"]);
		assert.equal(skills[0]!.description, "Ship the application.");
		assert.equal(skills[0]!.path, resolve(cwd, ".assay", "skills", "deploy", "SKILL.md"));
		assert.equal(skills[0]!.dir, resolve(cwd, ".assay", "skills", "deploy"));
		// A missing name defaults to the directory name.
		assert.equal(skills[1]!.name, "legacy");
	});

	it("prefers project skills over user skills with the same name", () => {
		const cwd = tempRoot();
		writeSkill(join(cwd, ".assay", "skills", "review"), "---\nname: review\ndescription: Project review.\n---\nProject.");
		writeSkill(join(homeRoot, ".assay", "skills", "review"), "---\nname: review\ndescription: User review.\n---\nUser.");

		const skills = discoverSkills(cwd);
		const review = skills.find((skill) => skill.name === "review")!;
		assert.equal(review.description, "Project review.");
		assert.ok(review.path.startsWith(resolve(cwd)));
	});

	it("returns an empty list for a workspace with no skill directories", () => {
		const cwd = tempRoot();
		const skills = discoverSkills(cwd);
		// The fake home may still contain skills from earlier tests, so only
		// assert that nothing from this project was picked up.
		assert.deepEqual(skills.filter((skill) => skill.path.startsWith(resolve(cwd))), []);
	});

	it("loads a full skill body on demand", () => {
		const cwd = tempRoot();
		const path = writeSkill(
			join(cwd, ".assay", "skills", "deploy"),
			"---\nname: deploy\ndescription: Ship the app.\n---\n# Deploy\n\n1. Run tests.\n2. Publish.",
		);
		const [info] = discoverSkills(cwd);
		assert.ok(info);
		const loaded = loadSkill(info!);
		assert.equal(loaded.info.name, "deploy");
		assert.equal(loaded.info.path, path);
		assert.ok(loaded.body.startsWith("# Deploy"));
		assert.ok(loaded.body.includes("2. Publish."));
	});
});
