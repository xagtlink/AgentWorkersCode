# ACP Worker

The adapter uses ACP v1 over standard input/output. Each configured provider has a separate engine ID and native session namespace. The Grok Build desktop integration continues to use its own native Daemon.

## Discover and enable in XAGT Link

The bundled detector finds installed Cursor Agent, Gemini CLI and Grok CLI
executables in the host PATH and common local installation directories. It
does not launch an agent or install software while scanning. Grok Build
retains its independent desktop Daemon integration.

Open the Agent menu in XAGT Link and enable the ACP entry for the installed
CLI, selecting the workspace to share. The existing device directory grants
control phone access. Use the engine test to verify real model access.
Cursor receives its workspace trust flag only for the exact registered
directory. Complete vendor login on the host when required. Pause or remove
the workspace in the existing Agent menu.

Cursor may persist model changes in its own CLI preferences. Model IDs are
preserved verbatim, including vendor parameter suffixes. ACP session resume
depends on vendor capabilities. Explicit JSON profiles remain available for
standalone Worker testing.

## Supported capabilities

- Native session creation, `session/list` when advertised, and restore via `session/load` or `session/resume` when supported. Local session metadata covers providers without listing. History replay comes from `session/load`, with a local history cache for sessions the Worker created when replay is unavailable.
- Live assistant text, tool activity, model selection, reasoning levels, and `session/cancel`. Model selectors are taken from the Agent's configuration or model inventory; unavailable choices fail before a prompt is sent.
- Permission requests become the existing phone input cards for the active task. Unavailable or cancelled cards return a cancelled ACP permission outcome. Side questions have no permission responder. Client-side file and terminal operations are not advertised. The Agent continues to enforce its own sandbox and host permissions.
- Side questions use a separate native session and source transcript. A handoff creates an independent session with the existing transcript handoff mechanism. Native continuation preserves the original session ID.

The adapter negotiates ACP v1 and rejects an incompatible version. Individual providers may expose different capabilities; native history, models and resume depend on what they implement. Desktop-only conversations continue to use the vendor’s native desktop interface.

## Regression tests

```sh
node --test cli-bridge/test/acp-adapter.test.mjs
```

The fixture runs a real stdio JSON-RPC subprocess, with two independently configured providers, durable native sessions, model/effort updates, permission requests, cancellation, history replay, side questions and handoff. No external model account is required to run these tests.
