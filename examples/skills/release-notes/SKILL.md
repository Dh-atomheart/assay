---
name: release-notes
description: Turn a git range into user-facing release notes with a consistent voice. Use when the user asks for changelog, release notes, or "what changed since vX".
---

# Release notes

Work from evidence, never from memory. The repository is the source of truth.

1. Determine the range. If the user named two refs, use them. Otherwise use
   `git describe --tags --abbrev=0..HEAD` and fall back to the last 30 commits.
2. Read the actual diff, not only the commit subjects:
   `git log --no-merges --pretty=format:'%h %s' <range>` then
   `git diff --stat <range>`.
3. Group changes into: **Added**, **Changed**, **Fixed**, **Removed**. Skip
   internal churn (formatting, dependency bumps) unless it changes behaviour.
4. Write for the person using the product, not the person who wrote the commit.
   Name the user-visible outcome. One line per item, present tense.
5. If a change is breaking, say so first, under its own heading, with the
   migration step.
6. Never invent a PR number, author, or date. If a fact is not in the git
   output, leave it out.

Output format:

```markdown
## <version> — <date>

### Breaking
- …

### Added
- …

### Fixed
- …
```
