# Contributing

Thanks for taking the time to improve Assay. This file covers what the project
expects; the design rules live in [AGENTS.md](AGENTS.md).

## Set up

Development needs **Node 22.18+** because the tests run the TypeScript sources
directly.

```bash
git clone https://github.com/Dh-atomheart/assay
cd assay
npm ci          # installs dev types and builds dist/ via prepare
npm test
npm run typecheck
```

`npm test` uses `node:test` and must stay green. Tests never touch the network:
provider tests use `src/provider/mock.ts` or an injected `fetch`.

## What a good change looks like

- **Respect the layers.** `src/core` knows nothing about tools, providers or the
  app. `src/provider` translates wire formats and never imports tools. Tools
  implement `Tool` from `src/core/types.ts` and never import `app/`. New
  cross-layer needs go through an interface in `core/types.ts`.
- **No runtime dependencies.** If a feature seems to need a library, write the
  small version or explain in the PR why not.
- **TypeScript, strict.** `npm run typecheck` must be clean. Public APIs use
  `unknown` plus narrowing, not `any`.
- **Windows is first-class.** Use `node:path`, quote shell arguments, and test
  abort paths on Windows.
- **Tests for behaviour.** Every module keeps at least one failure-path test; a
  bug fix gets a regression test named after the behaviour.
- **The prompt is code.** It lives in `src/core/context.ts` in named sections
  and stays under roughly 4k tokens.
- **Do not commit `study/`.** It holds private design notes and research
  material; it is ignored on purpose.

## Commits and pull requests

Small, focused commits are easiest to review. In the PR description, say what
changed and how you verified it (`npm test`, `npm run typecheck`, a manual run
on Windows, and so on). CI runs both Linux and Windows, plus a Node 20 smoke
test of the compiled build.

If your change updates the Markdown in `docs/`, run `npm run docs` and commit
the regenerated HTML; CI checks that the generated pages match.

## Security

Do not open a public issue for a vulnerability. Follow [SECURITY.md](SECURITY.md).
