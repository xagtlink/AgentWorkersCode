# Native Worker backup, upgrade and recovery

Use the build instructions for the [Pi host](pi/README.md) or [Codex host](codex/README.md).
Record the source revision, host version, engine binding, selected profile
and `--state` path. Keep the previous binary, matching dependencies and
profile available until the upgrade has been verified.

## Back up a stopped host

1. Stop accepting new tasks. Let active work finish and reconcile pending
   requests, approvals and external effects. If an outcome is still unknown,
   keep the original store available for investigation.
2. Stop the host and confirm its workers have exited. Copy the entire state
   directory, including any SQLite sidecar files, into protected storage.
   Keep the backup outside the repository. It can contain workspace copies,
   session data, task ledgers and artifacts.
3. Record the source identity and a completed request key for a read-only
   verification after restart. Provision credentials separately.

## Upgrade and verify

Start one writer with the new host and the same state and engine binding.
Do not initialize over an existing installation. Check the manifest, project
identity and original receipt before reopening intake. If the host reports
`SCHEMA_VERSION_UNSUPPORTED` or `SCHEMA_INCOMPATIBLE`, stop and check the
binary and store versions. Never edit the schema version by hand.

Use a fresh state directory for a changed execution profile. Route only new
tasks to a new backend and keep prior tasks bound to their original store.

## Restore

Stop the new host, retain its state separately and restore the full pre-upgrade
backup with its matching binary and dependencies. Verify source identity,
history and receipts again. A backup predates later requests and external
effects. Reconcile any such work before opening intake to avoid replaying it.
