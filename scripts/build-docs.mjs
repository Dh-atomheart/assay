/**
 * Build docs/index.html from the Markdown in docs/.
 *
 * No dependencies: a small Markdown subset (headings, fences, tables, lists,
 * quotes, rules, links, inline code/emphasis) is enough for these documents,
 * and a self-contained page means the docs render offline and in the app's
 * Preview tab without a server.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const docsDir = path.join(root, "docs");
const output = path.join(docsDir, "index.html");

const ORDER = [
	"README.md",
	"getting-started.md",
	"providers.md",
];

const TITLES = { "README.md": "Overview" };

function escapeHtml(text) {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function slugify(text) {
	return text
		.toLowerCase()
		.replace(/`/g, "")
		.replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

function docSlug(file) {
	return slugify(file.replace(/\.md$/, ""));
}

function linkTarget(href) {
	const match = /^([\w-]+)\.md(#.*)?$/.exec(href);
	if (match) return `#doc-${slugify(match[1])}${match[2] ?? ""}`;
	if (href.startsWith("http")) return href;
	return href;
}

function inline(text) {
	// Protect code spans first: emphasis may wrap around them
	// (`**`node` is not a shell**`), and splitting on backticks would leave the
	// opening and closing markers in different pieces.
	const codes = [];
	const protectedText = text.replace(/`([^`]+)`/g, (_all, code) => {
		codes.push(code);
		return `\u0000${codes.length - 1}\u0000`;
	});

	let value = escapeHtml(protectedText);
	value = value.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
	value = value.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
	value = value.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_all, label, href) => {
		const target = linkTarget(href.replace(/&amp;/g, "&"));
		const external = /^https?:/.test(target) ? ' target="_blank" rel="noreferrer"' : "";
		return `<a href="${escapeHtml(target)}"${external}>${label}</a>`;
	});

	return value.replace(/\u0000(\d+)\u0000/g, (_all, index) => `<code>${escapeHtml(codes[Number(index)] ?? "")}</code>`);
}

function splitRow(line) {
	return line
		.trim()
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split("|")
		.map((cell) => cell.trim());
}

function renderTable(lines) {
	const head = splitRow(lines[0]);
	const align = splitRow(lines[1]).map((cell) => {
		if (/^:-+:$/.test(cell)) return "center";
		if (/^-+:$/.test(cell)) return "right";
		return "left";
	});
	const body = lines.slice(2).map(splitRow);
	const cell = (tag, value, index) =>
		`<${tag} style="text-align:${align[index] ?? "left"}">${inline(value)}</${tag}>`;
	const headHtml = `<thead><tr>${head.map((value, index) => cell("th", value, index)).join("")}</tr></thead>`;
	const bodyHtml = body.length
		? `<tbody>${body
				.map((row) => `<tr>${row.map((value, index) => cell("td", value, index)).join("")}</tr>`)
				.join("")}</tbody>`
		: "";
	return `<div class="table-wrap"><table>${headHtml}${bodyHtml}</table></div>`;
}

function renderList(lines, ordered) {
	const items = [];
	for (const line of lines) {
		const match = /^(\s*)(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
		if (!match) continue;
		const depth = Math.floor((match[1] ?? "").length / 2);
		const content = match[2] ?? "";
		if (depth > 0 && items.length > 0) {
			const last = items[items.length - 1];
			last.children.push(content);
		} else {
			items.push({ text: content, children: [] });
		}
	}
	const tag = ordered ? "ol" : "ul";
	const html = items
		.map((item) => {
			const children =
				item.children.length > 0
					? `<ul>${item.children.map((child) => `<li>${inline(child)}</li>`).join("")}</ul>`
					: "";
			return `<li>${inline(item.text)}${children}</li>`;
		})
		.join("");
	return `<${tag}>${html}</${tag}>`;
}

function startsBlock(line) {
	return (
		/^#{1,4}\s/.test(line) ||
		/^```/.test(line) ||
		/^\s*[-*]\s+/.test(line) ||
		/^\s*\d+\.\s+/.test(line) ||
		/^>\s?/.test(line) ||
		/^---+$/.test(line) ||
		/^\|/.test(line)
	);
}

function renderMarkdown(markdown) {
	const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
	const html = [];
	const headings = [];
	let index = 0;

	while (index < lines.length) {
		const line = lines[index];

		if (/^```/.test(line)) {
			const language = line.slice(3).trim();
			const buffer = [];
			index += 1;
			while (index < lines.length && !/^```/.test(lines[index])) {
				buffer.push(lines[index]);
				index += 1;
			}
			index += 1;
			html.push(
				`<div class="code-block"${language ? ` data-lang="${escapeHtml(language)}"` : ""}><pre><code>${escapeHtml(
					buffer.join("\n"),
				)}</code></pre></div>`,
			);
			continue;
		}

		const heading = /^(#{1,4})\s+(.*)$/.exec(line);
		if (heading) {
			const level = heading[1].length;
			const text = heading[2].trim();
			const id = slugify(text);
			if (level === 1) {
				html.push(`<h1 id="${id}">${inline(text)}</h1>`);
			} else {
				html.push(`<h${level} id="${id}">${inline(text)}<a class="anchor" href="#${id}">#</a></h${level}>`);
			}
			if (level === 2) headings.push({ id, text: text.replace(/`/g, "") });
			index += 1;
			continue;
		}

		if (/^---+$/.test(line.trim())) {
			html.push("<hr />");
			index += 1;
			continue;
		}

		if (line.startsWith("|")) {
			const block = [];
			while (index < lines.length && lines[index].startsWith("|")) {
				block.push(lines[index]);
				index += 1;
			}
			html.push(renderTable(block));
			continue;
		}

		if (/^\s*[-*]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
			const ordered = /^\s*\d+\./.test(line);
			const block = [];
			while (
				index < lines.length &&
				(/^\s*[-*]\s+/.test(lines[index]) || /^\s*\d+\.\s+/.test(lines[index]) || lines[index].trim() === "")
			) {
				if (lines[index].trim() !== "") block.push(lines[index]);
				index += 1;
			}
			html.push(renderList(block, ordered));
			continue;
		}

		if (line.startsWith(">")) {
			const block = [];
			while (index < lines.length && lines[index].startsWith(">")) {
				block.push(lines[index].replace(/^>\s?/, ""));
				index += 1;
			}
			html.push(`<blockquote><p>${inline(block.join(" "))}</p></blockquote>`);
			continue;
		}

		if (line.trim() === "") {
			index += 1;
			continue;
		}

		const paragraph = [];
		while (index < lines.length && lines[index].trim() !== "" && !startsBlock(lines[index])) {
			paragraph.push(lines[index].trim());
			index += 1;
		}
		html.push(`<p>${inline(paragraph.join(" "))}</p>`);
	}

	return { html: html.join("\n"), headings };
}

const LANGS = [
	{
		code: "en",
		dir: docsDir,
		output: path.join(docsDir, "index.html"),
		switchHref: "zh/index.html",
		switchLabel: "中文",
		labels: {
			home: "Documentation",
			generated: "Generated from Markdown",
			title: "Assay — documentation",
			description: "Assay: install, providers, and day-to-day use of the terminal coding agent.",
			eyebrow: "Assay",
			hero: "A coding agent you can read.",
			lede: "Pi's small kernel, Claude Code's craft: one loop, twelve tools, six permission modes, and a transcript you can open in a text editor.",
			quick: [
				["Get started", "#doc-getting-started"],
				["Providers", "#doc-providers"],
			],
			footerLeft: "Assay 0.1 · MIT · DorianYu",
			footerRight: "Markdown sources in <code>docs/</code> · rebuild with <code>npm run docs</code>",
		},
	},
	{
		code: "zh",
		dir: path.join(docsDir, "zh"),
		output: path.join(docsDir, "zh", "index.html"),
		switchHref: "../index.html",
		switchLabel: "English",
		labels: {
			home: "文档",
			generated: "由 Markdown 生成",
			title: "Assay — 文档",
			description: "Assay：安装、模型提供商，以及这个终端编码 agent 的日常用法。",
			eyebrow: "Assay",
			hero: "一个能读懂的编码 agent。",
			lede: "Pi 的小内核，Claude Code 的手艺：一个循环、十二个工具、六种权限模式，以及一份能用文本编辑器打开的 transcript。",
			quick: [
				["快速开始", "#doc-getting-started"],
				["模型提供商", "#doc-providers"],
			],
			footerLeft: "Assay 0.1 · MIT · DorianYu",
			footerRight: "Markdown 源在 <code>docs/zh/</code> · 用 <code>npm run docs</code> 重建",
		},
	},
];

function build(lang) {
	const docs = ORDER.filter((file) => fs.existsSync(path.join(lang.dir, file)));
	const rendered = docs.map((file) => {
		const markdown = fs.readFileSync(path.join(lang.dir, file), "utf8");
		const { html, headings } = renderMarkdown(markdown);
		const firstHeading = /^#\s+(.*)$/m.exec(markdown);
		const title = (lang.code === "en" ? TITLES[file] : undefined) ?? firstHeading?.[1]?.trim() ?? file;
		return { file, slug: docSlug(file), title, html, headings };
	});

	// Prefix heading ids per document so links never collide across documents.
	for (const doc of rendered) {
		for (const heading of doc.headings) {
			const from = `id="${heading.id}"`;
			const to = `id="${doc.slug}-${heading.id}"`;
			doc.html = doc.html.split(from).join(to).split(`href="#${heading.id}"`).join(`href="#${doc.slug}-${heading.id}"`);
		}
	}

	const nav = rendered
		.map(
			(doc) => `<div class="nav-group" data-doc="${doc.slug}">
  <a class="nav-doc" href="#doc-${doc.slug}">${escapeHtml(doc.title)}</a>
  ${doc.headings
		.map((heading) => `<a class="nav-sub" href="#${doc.slug}-${heading.id}">${escapeHtml(heading.text)}</a>`)
		.join("\n  ")}
</div>`,
		)
		.join("\n");

	const sections = rendered
		.map(
			(doc) => `<section class="doc" id="doc-${doc.slug}" data-doc="${doc.slug}">
<h2 class="doc-title">${escapeHtml(doc.title)}</h2>
${doc.html}
</section>`,
		)
		.join("\n");

	const quick = lang.labels.quick.map(([label, href]) => `<a href="${href}">${escapeHtml(label)}</a>`).join("\n        ");
	const page = `<!doctype html>
<html lang="${lang.code}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(lang.labels.title)}</title>
<meta name="description" content="${escapeHtml(lang.labels.description)}" />
<style>${STYLE}</style>
</head>
<body>
<header class="topbar">
  <div class="brand">
    <span class="mark">◈</span>
    <span class="name">assay</span>
    <span class="ver">docs</span>
  </div>
  <div class="tools">
    <input id="filter" type="search" placeholder="${lang.code === "zh" ? "过滤文档…  （按 /）" : "Filter docs…  (press /)"}" autocomplete="off" aria-label="Filter documentation" />
    <a class="lang" href="${lang.switchHref}">${lang.switchLabel}</a>
    <button id="theme" type="button" title="Toggle theme" aria-label="Toggle theme">◐</button>
  </div>
</header>
<div class="shell">
  <nav id="sidebar" aria-label="Documentation">
    <a class="nav-home" href="#top">${escapeHtml(lang.labels.home)}</a>
    ${nav}
    <p class="nav-foot">${escapeHtml(lang.labels.generated)}</p>
  </nav>
  <main id="content">
    <div id="top" class="hero">
      <p class="eyebrow">${escapeHtml(lang.labels.eyebrow)}</p>
      <h1>${escapeHtml(lang.labels.hero)}</h1>
      <p class="lede">${escapeHtml(lang.labels.lede)}</p>
      <div class="quick">
        ${quick}
      </div>
    </div>
    ${sections}
    <footer class="foot">
      <span>${lang.labels.footerLeft}</span>
      <span>${lang.labels.footerRight}</span>
    </footer>
  </main>
</div>
<script>${SCRIPT}</script>
</body>
</html>
`;

	fs.writeFileSync(lang.output, page, "utf8");
	console.log(
		`docs: wrote ${path.relative(root, lang.output)} (${docs.length} documents, ${(page.length / 1024).toFixed(1)} KB)`,
	);
}

const STYLE = `
:root {
  --bg: #fbfaf7;
  --surface: #ffffff;
  --ink: #1d1c1a;
  --muted: #6b6862;
  --line: #e4e0d8;
  --accent: #b4530a;
  --accent-soft: #f6e9dc;
  --code-bg: #f4f1ea;
  --sidebar: #f6f3ec;
  --shadow: 0 1px 2px rgba(30, 25, 15, .06), 0 8px 24px rgba(30, 25, 15, .04);
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #14130f;
    --surface: #1a1915;
    --ink: #ece7dc;
    --muted: #9c958a;
    --line: #2d2b24;
    --accent: #e8a15c;
    --accent-soft: #2a2016;
    --code-bg: #211f19;
    --sidebar: #171610;
    --shadow: none;
  }
}
html[data-theme="light"] { --bg:#fbfaf7; --surface:#fff; --ink:#1d1c1a; --muted:#6b6862; --line:#e4e0d8; --accent:#b4530a; --accent-soft:#f6e9dc; --code-bg:#f4f1ea; --sidebar:#f6f3ec; }
html[data-theme="dark"] { --bg:#14130f; --surface:#1a1915; --ink:#ece7dc; --muted:#9c958a; --line:#2d2b24; --accent:#e8a15c; --accent-soft:#2a2016; --code-bg:#211f19; --sidebar:#171610; }
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0; background: var(--bg); color: var(--ink);
  font: 16px/1.65 ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
  -webkit-font-smoothing: antialiased;
}
code, pre { font-family: ui-monospace, "SFMono-Regular", "Cascadia Code", Consolas, monospace; font-size: 13.5px; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; text-underline-offset: 3px; }

.topbar {
  position: sticky; top: 0; z-index: 20;
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
  padding: 10px 22px; background: color-mix(in srgb, var(--bg) 88%, transparent);
  border-bottom: 1px solid var(--line); backdrop-filter: blur(10px);
}
.brand { display: flex; align-items: baseline; gap: 8px; }
.mark { color: var(--accent); }
.name { font-weight: 700; letter-spacing: .02em; }
.ver { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: .12em; }
.tools { display: flex; gap: 8px; }
#filter {
  width: 260px; max-width: 40vw; padding: 7px 11px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--surface); color: var(--ink); font: inherit; font-size: 14px;
}
#filter:focus { outline: 2px solid var(--accent-soft); border-color: var(--accent); }
#theme {
  width: 34px; height: 34px; border-radius: 8px; border: 1px solid var(--line);
  background: var(--surface); color: var(--ink); cursor: pointer; font-size: 15px;
}

.shell { display: grid; grid-template-columns: 268px minmax(0, 1fr); max-width: 1180px; margin: 0 auto; }
#sidebar {
  position: sticky; top: 55px; align-self: start; max-height: calc(100vh - 55px); overflow-y: auto;
  padding: 22px 14px 30px 22px; border-right: 1px solid var(--line);
}
.nav-home { display: block; font-weight: 700; margin-bottom: 10px; color: var(--ink); }
.nav-group { margin: 0 0 12px; }
.nav-doc { display: block; font-weight: 600; color: var(--ink); padding: 3px 0; }
.nav-sub { display: block; color: var(--muted); font-size: 13px; padding: 1px 0 1px 12px; border-left: 1px solid transparent; }
.nav-sub:hover { color: var(--accent); border-left-color: var(--accent); text-decoration: none; }
.nav-foot { color: var(--muted); font-size: 11px; margin-top: 22px; }
.nav-group.hidden { display: none; }

main { padding: 30px 40px 80px; min-width: 0; }
.hero { padding: 18px 0 6px; border-bottom: 1px solid var(--line); margin-bottom: 26px; }
.eyebrow { margin: 0 0 6px; color: var(--accent); font-size: 12px; letter-spacing: .16em; text-transform: uppercase; font-weight: 700; }
.hero h1 { margin: 0; font-size: 34px; line-height: 1.2; letter-spacing: -.02em; }
.lede { color: var(--muted); font-size: 16.5px; max-width: 62ch; margin: 12px 0 16px; }
.quick { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 18px; }
.quick a {
  padding: 6px 11px; border: 1px solid var(--line); border-radius: 999px;
  background: var(--surface); font-size: 13.5px; color: var(--ink);
}
.quick a:hover { border-color: var(--accent); color: var(--accent); text-decoration: none; }

.doc { padding-bottom: 10px; }
.doc + .doc { border-top: 1px solid var(--line); margin-top: 34px; }
.doc-title {
  font-size: 13px; text-transform: uppercase; letter-spacing: .14em; color: var(--muted);
  margin: 26px 0 6px; font-weight: 700;
}
h1 { font-size: 28px; line-height: 1.25; margin: 10px 0 14px; letter-spacing: -.01em; }
h2 { font-size: 21px; margin: 30px 0 10px; letter-spacing: -.01em; }
h3 { font-size: 17px; margin: 22px 0 8px; }
h4 { font-size: 15px; margin: 18px 0 6px; }
h2 .anchor, h3 .anchor, h4 .anchor { opacity: 0; margin-left: 8px; font-weight: 400; color: var(--muted); }
h2:hover .anchor, h3:hover .anchor, h4:hover .anchor { opacity: 1; }
p { margin: 10px 0; }
p, li, td, th, h1, h2, h3 { overflow-wrap: anywhere; }
code { overflow-wrap: anywhere; }
.code-block code { overflow-wrap: normal; }
ul, ol { padding-left: 22px; margin: 10px 0; }
li { margin: 3px 0; }
li > ul { margin: 3px 0; }
blockquote { margin: 12px 0; padding: 8px 14px; border-left: 3px solid var(--accent); background: var(--accent-soft); border-radius: 0 6px 6px 0; color: var(--ink); }
blockquote p { margin: 0; }
hr { border: 0; border-top: 1px solid var(--line); margin: 22px 0; }

code { background: var(--code-bg); padding: 1.5px 5px; border-radius: 4px; }
.code-block { position: relative; margin: 14px 0; }
.code-block pre {
  background: var(--code-bg); border: 1px solid var(--line); border-radius: 10px;
  padding: 14px 16px; overflow-x: auto; line-height: 1.55; margin: 0;
}
.code-block code { background: none; padding: 0; }
.code-block::after {
  content: attr(data-lang); position: absolute; top: 8px; right: 12px;
  color: var(--muted); font: 11px/1 ui-monospace, monospace; text-transform: uppercase; letter-spacing: .08em;
}
.copy {
  position: absolute; top: 6px; right: 8px; border: 1px solid var(--line); background: var(--surface);
  color: var(--muted); border-radius: 6px; font-size: 11px; padding: 3px 7px; cursor: pointer; opacity: 0;
  transition: opacity .15s;
}
.code-block:hover .copy { opacity: 1; }
.copy.done { color: var(--accent); }

.table-wrap { overflow-x: auto; margin: 14px 0; border: 1px solid var(--line); border-radius: 10px; }
table { border-collapse: collapse; width: 100%; font-size: 14px; background: var(--surface); }
th, td { padding: 8px 12px; border-bottom: 1px solid var(--line); vertical-align: top; }
th { background: var(--sidebar); font-weight: 600; white-space: nowrap; }
tr:last-child td { border-bottom: 0; }

.foot { margin-top: 50px; padding-top: 16px; border-top: 1px solid var(--line); color: var(--muted); font-size: 12.5px; display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; }

@media (max-width: 560px) {
  .topbar { padding: 8px 12px; gap: 8px; }
  .ver { display: none; }
  #filter { width: 108px; }
  .lang { padding: 0 8px; }
  .brand { gap: 5px; }
}
@media (max-width: 860px) {
  .shell { grid-template-columns: 1fr; }
  #sidebar { position: static; max-height: none; border-right: 0; border-bottom: 1px solid var(--line); padding: 16px 20px; }
  .nav-sub { display: none; }
  main { padding: 22px 20px 60px; }
  .hero h1 { font-size: 27px; }
  #filter { width: 150px; }
}

.lang {
  display: inline-flex; align-items: center; padding: 0 12px; height: 34px;
  border: 1px solid var(--line); border-radius: 8px; background: var(--surface);
  color: var(--ink); font-size: 13px;
}
.lang:hover { border-color: var(--accent); color: var(--accent); text-decoration: none; }
`;

const SCRIPT = `
const filter = document.getElementById("filter");
const groups = Array.from(document.querySelectorAll(".nav-group"));
filter.addEventListener("input", () => {
  const query = filter.value.trim().toLowerCase();
  for (const group of groups) {
    const text = group.textContent.toLowerCase();
    group.classList.toggle("hidden", query.length > 0 && !text.includes(query));
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key === "/" && document.activeElement !== filter) {
    event.preventDefault();
    filter.focus();
  }
});

const theme = document.getElementById("theme");
const saved = localStorage.getItem("assay-docs-theme");
if (saved) document.documentElement.dataset.theme = saved;
theme.addEventListener("click", () => {
  const dark = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim() === "#14130f";
  const next = dark ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("assay-docs-theme", next);
});

for (const block of document.querySelectorAll(".code-block")) {
  const button = document.createElement("button");
  button.className = "copy";
  button.textContent = "copy";
  button.addEventListener("click", async () => {
    const text = block.querySelector("code").innerText;
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = "copied";
      button.classList.add("done");
      setTimeout(() => { button.textContent = "copy"; button.classList.remove("done"); }, 1200);
    } catch {
      button.textContent = "failed";
    }
  });
  block.appendChild(button);
}
`;

for (const lang of LANGS) build(lang);
