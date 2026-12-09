# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Assay is pre-1.0: minor releases may include breaking changes, which are called
out explicitly.

## [Unreleased]

## [0.1.0] - 2026-12-09

### Added

- Terminal coding agent with one streaming loop, eleven tools, and a resumable
  JSONL session tree.
- Six permission modes, ordered allow/deny rules, a bash classifier, and an
  optional model review.
- 32 providers over four protocol adapters (Anthropic, OpenAI Chat, OpenAI
  Responses, Google), including local Ollama, LM Studio, vLLM and llama.cpp.
- Hooks, project memory, skills, subagents, goals, structured compaction, and a
  dependency-free TUI with steering, history and completion.
- Headless `--print` and `--json` modes, plus a 26-task evaluation suite.
- English and Chinese documentation.

[Unreleased]: https://github.com/Dh-atomheart/assay/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Dh-atomheart/assay/releases/tag/v0.1.0
