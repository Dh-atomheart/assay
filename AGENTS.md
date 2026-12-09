# Working on assay

Assay is a coding agent that runs on its own source tree. These are the rules
that keep it honest. They are also the rules an agent should follow when
changing this repository.

## Shape

- `src/core/` is the kernel: loop, message types, prompt assembly, compaction.
  It must not import from `src/tools`, `src/app`, or `src/provider`.
- `src/provider/` translates wire formats. It must not import tools.
- `src/tools/` implements `Tool` from `core/types.ts`. No tool imports `app/`.
- `src/app/` and `src/cli.ts` wire everything. Business logic does not live here.
- `src/runtime.ts` is the only file allowed to know about all of the above.

If a change needs a new dependency between layers, the design is wrong — add an
interface to `core/types.ts` and inject it.

## Code

- TypeScript, strict, `erasableSyntaxOnly`. Sources import `./x.ts`.
- No runtime dependencies. If a feature needs a library, write the 80 lines or
  explain why not in the PR.
- One concept per file. Files may be long when the concept is; a second concept
  is the reason to split.
- Every exported function gets a one-line doc comment. Comments explain *why*
  (a cost, a race, a decided rule), never what the next line does.
- Public APIs do not use `any`. `unknown` plus narrowing at trust boundaries.
- Windows is a first-class platform: use `node:path`, never assume `/`, quote
  shell arguments, and test abort paths with `taskkill`.

## Tools

- A tool declares `readOnly` honestly. Read-only tools may run in parallel;
  everything else must serialize.
- Argument validation produces a message that tells the model how to fix the
  call, not just that it was wrong.
- Output is capped at the boundary with an explicit marker and a spill path.
- Mutating tools enforce read-before-edit and refuse stale files.

## Prompt

The system prompt is code. Change it in `src/core/context.ts`, in a named
section, and keep it under ~4k tokens. If a rule is not worth failing a review
over, it does not belong in the prompt.

## Tests

- `npm test` must stay green; every module has at least one failure-path test.
- `npm run typecheck` must be clean, no `@ts-expect-error` without a comment.
- No network in tests. Use `src/provider/mock.ts` or an injected `fetch`.
- A bug fix gets a regression test named after the behaviour, not the bug id.

## Never

- Never commit anything under `study/` — it holds private design notes and
  research material. Never modify anything under `reference/` when it exists —
  it is read-only source material.
- Never commit unless the user asks.
- Never add telemetry, analytics, or a phone-home call.
- Never make a tool silently succeed when it did nothing.
