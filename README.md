# Native language Workers

Pi runs a TypeScript host with an embedded Pi SDK inside a managed Node child. Codex runs a Rust host controlling its own pinned app-server process. Neither ordinary execution path starts the Java Worker. ACS remains its existing Java runtime with a thin authenticated `worker-host/1` binding.

## Entry points

Use [AgentDesktopCode](https://github.com/xagtlink/AgentDesktopCode) for the gateway and desktop clients. Run native Pi and Codex tasks through these hosts. Existing Java ordinary-task wrappers are frozen. Shared protocols and enterprise stage providers retain their separate responsibilities. See [AGENTS.md](AGENTS.md) for build and contract tests.

Read the host-specific build instructions under [pi](pi/README.md) and [codex](codex/README.md). Node 24.16+ is required for Pi's SQLite API; Codex's executable and generated protocol schema must match its pin. The generic launcher is Windows PowerShell 5.1 compatible:

```powershell
# Configure a long-lived WORKER_LOCAL_TOKEN in the environment (min 24 chars).
# Inherit MODEL_NAME, MODEL_BASE_URL and MODEL_API_KEY from your environment.
.\Run-NativeWorker.ps1 -Engine pi -State C:\worker-state\pi `
  -Initialize -Project C:\src\my-git-project -ProjectId my-project -Port 18731
```

Use `-Engine codex` for the Rust host, with `-CodexExecutable`/`-CodexHostExecutable` when they are outside the usual build locations. Later starts use the same state directory without `-Initialize`. Do not initialize over an existing host's state with different bindings. Connect the loopback URL and control token through the existing client connection configuration.

For macOS, use [Run-NativeWorker.sh](Run-NativeWorker.sh) from a shell that has
loaded the approved model/control environment. Build the selected host first;
see its own README for fixed SDK/app-server inputs and measured platform limits.
The launcher inherits credentials and does not source a Windows path or write a
credential file:

```bash
./Run-NativeWorker.sh --engine pi --state /absolute/path/to/pi-state \
  --initialize --project /absolute/path/to/committed-project --project-id my-project
```

The Mac launcher selects Pi's explicit `macos-runner-v1` execution profile for
initialization and serving. File/question tools remain in the no-fork model
process; bash/run_command/run_build/run_tests route through the shared
[command Runner](command-runner/README.md). The old file-only
`--pi-execution-profile macos-in-process-v1` and native toolset
`--pi-execution-profile native` remain available. Existing state cannot silently
change its selected profile.

For Codex, also supply `--codex-executable` for the pinned Mac app-server and,
when needed, `--codex-host-executable` for the built Worker. Later starts omit
`--initialize`. This Mac launcher initializes Codex with the explicit
`macos-runner-v1` tool profile: native file edits plus host-mediated dynamic
run_command/run_build/run_tests tools. The model process retains no-fork rules;
the Runner executes the command. Its bundled path is passed at initialization
and content-bound along with the selected physical Node executable.
`--codex-tool-profile macos-in-process-v1` retains the former file-only profile.
Use `--codex-tool-profile native` only for the separately described native
toolset and its unproven-fork limits. The model ID remains unchanged; the fixed
tool metadata is bound and checked by the host. Port zero selects an ephemeral loopback port; the host prints
its actual `LOCAL_TASK_READY` address. OpenCode Go also requires a stable
conversation session header; the existing `LLM_HEADER_x_opencode_session`
environment reference supplies `x-opencode-session`. Real model credentials
and that header must be present in the approved calling environment.

macOS uses its own process ownership proof. Runner mode allows normal command
forks and explicitly proves registered-group cleanup while retaining arbitrary
escaped processes/remote effects as NOT_PROVEN. The native profile retains its
conservative UNKNOWN behavior after fork; file-only mode retains no-fork proof.

Check the [Pi](pi/README.md) and [Codex](codex/README.md) guides for profile-specific limits.
Each host requires an explicit model binding. Keep model keys, session headers and owner tokens in the environment.

## Contracts and maintenance

- [Worker host API and golden vectors](contracts/worker-host/v1/README.md)
- [CLI bridge adapter interface](contracts/worker-adapter/v1/README.md)
- [Local contract tests](contract/README.md)
- [Backup, upgrade and recovery](RELEASE.md)

## Configuration and licensing

Use `MODEL_NAME`, `MODEL_BASE_URL` and `MODEL_API_KEY` for native hosts. The legacy name `MODEL_DEFAULT_MODEL` is accepted when `MODEL_NAME` is absent. Launchers do not load machine-specific scripts. For Claude CLI and Claude Desktop, an unset `--skip-permissions` does not bypass approval. An explicit open task or `--skip-permissions on` can grant additional access subject to the active approval channel. Use a dedicated test workspace.

The repository uses the [MIT license](LICENSE) except where otherwise marked. The Rust host under `codex/` declares [Apache-2.0](codex/LICENSE) in its Cargo manifest. Third-party code and bundled resources retain their respective notices. Vendor CLIs, credentials and hosted services are not included.
