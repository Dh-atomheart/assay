# Assay documentation

Assay is a coding agent for the terminal: a small kernel, twelve tools, and a
transcript you can open in a text editor. These pages cover what you need to
install it and point it at a model.

| Document | Answers |
| --- | --- |
| [Getting started](getting-started.md) | Install, first run, providers, modes, sessions |
| [Providers](providers.md) | The 32 built-in providers, protocol adapters, quirks |

The project [README](https://github.com/Dh-atomheart/assay/blob/main/README.en.md)
covers the design overview, permission modes, tools and the evaluation suite.
The deeper design notes are not part of the public repository.

## Building the site

`docs/index.html` and `docs/zh/index.html` are generated from this Markdown by
a small in-tree converter, so the docs have no build dependency:

```bash
npm run docs        # regenerate docs/index.html and docs/zh/index.html
```

Open the page directly in a browser. It is self-contained: no network requests,
no external fonts, no scripts beyond a sidebar filter and a copy button.
