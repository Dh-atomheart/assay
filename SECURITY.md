# Security policy

## Supported versions

Assay is pre-1.0. Security fixes land on `main` and are released as a patch
version; only the latest published release is supported.

## Reporting a vulnerability

Please report privately through GitHub's **Report a vulnerability** flow:

<https://github.com/Dh-atomheart/assay/security/advisories/new>

Do not open a public issue, and do not include working API keys or private
source code in a report. A useful report includes the affected version, the
platform, a minimal reproduction, and the impact you believe it has.

You can expect an acknowledgement within a few days. Once a fix is available,
the advisory is published with credit unless you ask to stay anonymous.

## Scope

Assay runs shell commands and edits files on your machine by design. The
permission modes, the bash classifier and the review mode are guardrails, not a
sandbox: running in `auto` or `bypass` grants the model the same access your
user has. Reports are in scope when a documented guardrail can be bypassed, or
when Assay leaks credentials, session data or telemetry it should not send.

Assay has no telemetry, analytics or phone-home call. The only network traffic
is what you ask for: provider requests and `WebFetch`.
