# Shared local command and build Runner

Pi and Codex use the same Node 24.16+ service for shell commands, builds and
tests in their explicit `macos-runner-v1` profile. The POSIX service uses Node
alone. A build may use its own registered toolchain.

The standalone Windows x64 Runner uses Pi's compiled Windows Job helper and
its pinned Koffi dependency. Prepare it from the repository root before
running the command or bridge suites on Windows with Node 24.18+ (24.x).

```powershell
npm --prefix pi ci
npm --prefix pi run build
node --test command-runner/test/runner.test.mjs command-runner/test/windows-job.test.mjs
```

For a full Windows x64 regression, also install the bridge dependencies.
Run this opt-in command from the repository root with a trusted PATH.
It tests a temporary profile and can download Maven dependencies.

```powershell
npm --prefix cli-bridge/adapters/terminal ci
npm --prefix cli-bridge/adapters/codex-desktop/shared ci
node scripts/windows-regression.mjs
```

The script reports missing tools and runs the available Cargo, JDK 21,
Maven 3 and Swift 6 tests. Use a configured developer shell for Swift or MSVC.
Rust GNU can use its bundled rust-lld. The Maven test invokes the Java entry
point from the selected Maven installation with its own temporary cache.
The normal offline suite still requires explicit toolchain opt-ins.
The Windows launcher tests use the native Pi profile and a fixture Codex
host. Private test pipes exercise shared desktop protocol handling without
enabling the macOS socket transport in a Windows installation.

The Runner assigns its guardian to a kill-on-close Job before dispatch.
An unconfirmed query or live descendants after normal command exit leave
the outcome UNKNOWN. STOP checks for zero active Job processes, including
detached console children. This keeps the existing host profile selection.

The model process retains its no-fork configuration. Its tools call the owning
Worker, which binds the request to task/generation/segment/native turn and
submits it once to a private authenticated Runner. Every context has an owned
workspace, private HOME/tmp/cache, and an explicit non-secret environment.
Original keys, intent, dispatch, bounded output, exit status and cleanup facts
are durable in SQLite. An uncertain response is queried under the original key.

Use [the Mac launcher](../Run-NativeWorker.sh) to initialize a **new state** for
this profile; existing file-only/native states keep their own immutable profile.
Pi finds this service in its installed sibling directory. Codex records the
explicit `--command-runner` path and the selected physical Node executable.
Both bind the service's top-level `.mjs` files by content digest. The previous
`macos-in-process-v1` and `native` profiles remain explicit alternatives.

Commands support either an argv array or a shell script, a workspace-contained
cwd, a timeout, separate stdout/stderr and bounded paginated output. `build`
and `test` label intent; exit zero alone never proves a nonzero test count.
Read the real test report (for example Node TAP, Surefire XML or XCTest output).
The protocol is frozen in [CONTRACT.md](CONTRACT.md).

STOP closes all task contexts before cancelling command resources and the
model process. Normal compiler forks and waited-for process-group changes can
settle. A surviving observed detached writer or observation failure remains
UNKNOWN and blocks a new seal/reopen. An independent guardian retains each
registered group and kills it when the Runner dies; owner stdin EOF also
closes admission and cleans groups. Restart preserves source identity and
uncertain requests without replaying the command.

This trusted development profile proves cleanup of **registered process groups**.
It is not filesystem/network isolation or exhaustive arbitrary fork containment.
`arbitraryEscapedProcesses` remains `NOT_PROVEN`, and remote effects are separate.
Daemon/service jobs, interactive PTY and full isolation need their own capability.
Do not run a global process/Simulator kill to settle one task.

Verification:

```sh
node --test command-runner/test/runner.test.mjs
# Toolchain qualification is explicit; absent opt-ins are SKIP, not PASS:
NWF_TEST_CARGO=/absolute/cargo NWF_TEST_JAVAC=/absolute/javac \
  NWF_TEST_JAVA=/absolute/java NWF_TEST_MAVEN=/absolute/mvn NWF_TEST_SWIFT=1 \
  node --test command-runner/test/build-tools.test.mjs
```

Cargo also needs its approved `RUSTUP_HOME`/`CARGO_HOME` if isolated; JDK/Maven
may need `JAVA_HOME`. The tests create their own projects, Maven settings and
caches; no existing service or user source is modified. Worker-specific real
SDK/app-server and OpenCode Go model acceptance lives in each Worker's tests.
