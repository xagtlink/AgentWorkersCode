# ACP Worker

The adapter uses ACP v1 over standard input/output. Each configured provider has a separate engine ID and native session namespace. The Grok Build desktop integration continues to use its own native Daemon.

## Host configuration

Create `~/.agent-gateway/acp-providers.json` on the computer that owns the Agent. The file contains executable paths, argument arrays and the authorized initial workspace. Credentials stay in the Agent's existing login or its normal host environment.

```json
{
  "providers": [
    {
      "id": "acp-grok-cli",
      "displayName": "Grok CLI",
      "command": "/absolute/path/to/grok",
      "args": ["agent", "stdio"],
      "workspace": "/absolute/path/to/project"
    }
  ]
}
```

The executable must already be installed. Choose a unique `acp-` ID. For another vendor, use its documented ACP stdio command and the workspace it may access. Complete the Agent's normal login and workspace trust setup on the host before enabling it. The Worker launches the exact argument array without a shell and adds no approval-bypass or workspace-trust flags.

```sh
node cli-bridge/host.mjs detect
```

Agent Link discovers configured providers at service startup and registers the chosen workspace under the existing registration and device-grant flow. A standalone Worker can use `serve --engine acp-grok-cli` with the existing `--state`, `--project` and `--port` parameters and local Worker token.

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
