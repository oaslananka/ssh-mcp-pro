# Agent Runtime Configuration

This document gives copyable configuration examples for running `ssh-mcp-pro` from popular MCP-capable agent runtimes.

## Claude Code

The repository includes `.claude-plugin/plugin.json`, `.mcp.json`, and product skills under `skills/`.

```bash
claude plugin validate .
claude --plugin-dir .
```

## Codex CLI

Copy `.codex/config.example.toml` into your Codex config and adjust environment values if needed.

## VS Code / GitHub Copilot

Use `.vscode/mcp.example.json` as a workspace MCP configuration example.

## OpenCode

Copy `opencode.example.jsonc` to `opencode.json`, or merge the `mcp` block into an existing OpenCode config. OpenCode skills are mirrored under `.opencode/skills/`.

## Generic MCP clients

```bash
npx ssh-mcp-pro
```

## Safety

`ssh-mcp-pro` can affect remote systems. Treat privileged, destructive, service-affecting, or persistent changes as requiring explicit human approval.

## Update verification (local preflight)

Run on the device with its normal operating-system user:

~~~bash
ssh-mcp-pro-agent update check
ssh-mcp-pro-agent update verify
ssh-mcp-pro-agent update verify-runtime
~~~

The first command reports the installed and latest published stable versions
using the official GitHub release and npm registry. It rejects downgrades,
drafts, prereleases, missing release digests and mismatched package metadata.
Discovery alone does not establish provenance.

The second command downloads the exact npm tarball into a private temporary
directory, checks its size and SHA-256/SHA-512 digests, and uses an installed,
trusted GitHub CLI with no GitHub account or access token required to verify the signed
release-workflow attestation against the exact source commit on main. Public attestations and independently acquired TUF trust roots are used in an isolated CLI configuration. The signed numeric repository and owner identifiers must also match the expected repository.
The temporary artifact is removed after verification. Network failures,
rate limits and unavailable attestations fail closed.

The third command verifies the standalone runtime from the matching GitHub release. It accepts only the expected release asset and GitHub asset-host redirect, checks its exact size and SHA-256 digest, and verifies its public attestation against the independent trust root. It fails clearly if the current release does not yet contain the standalone runtime. The downloaded artifact is removed without executing it.

All three verification commands are local, opt-in diagnostics. None installs a package,
modifies enrollment or policy, stops the agent service, or activates a new
version. Package provenance does not verify the installed dependency tree.
Automatic activation and rollback require a separately validated lifecycle
and are not enabled by these commands.

### Prepare a verified update

On an already enrolled device, run:

~~~bash
ssh-mcp-pro-agent update stage
~~~

This downloads a newer stable standalone runtime and verifies it before publishing a complete version directory under the local agent configuration directory, in `updates/<version>/`. The command leaves the existing agent, service, identity and policy untouched. It refuses an already installed version, a missing runtime asset, a conflicting staged version and incomplete or redirected update directories. The runtime is not executed.

The update directory must be controlled by the enrolled OS user. POSIX directories and files are restricted to that user; Windows inherits the configuration directory's ACL, which must be private to the intended user and trusted system administrators. Staging is local and manual. This command does not activate a runtime, migrate a service, roll back, or automatically clean up retained versions. The separate native supervised update lifecycle is described below.

### Prepare an initial migration

On an existing enrolled device, the explicit preparation command is:

~~~bash
ssh-mcp-pro-agent update prepare-migration
~~~

This verifies the private configuration and signing identity, downloads the
official stable standalone runtime, checks its embedded version and exact
signed provenance, and retains the verified bytes. Unlike an ordinary update,
the initial standalone runtime may have the same version as the installed
package. Downgrades remain forbidden. The returned device ID and staged
reference identify the proposed initial runtime; native ownership remains
unverified. Existing supervisor metadata requires explicit recovery instead.
The command does not change enrollment, initialize a supervisor journal,
stop a legacy service, or perform migration. Keep the old service definition
and executable available until native ownership and signed readiness are
verified. The standalone runtime asset must exist in a published release.

New user-scoped Unix installations create package and service files with
a private umask, and new enrollment key/configuration directories use
owner-only permissions. This prevents new installs from inheriting
group-writable modes from the calling shell. Existing files and package
trees are not retroactively trusted or recursively chmodded; previously
writable code needs a separately trusted reconstruction or verified
maintenance procedure before migration.

### Automatic stable updates (native supervised agent)

The Linux and Windows installers turn automatic updates on for a new
device when they can verify a published release on that computer. This
needs a recent GitHub CLI with `gh attestation` (no sign-in required):
root-owned /usr/bin/gh or /usr/local/bin/gh plus a user systemd session
on Linux, trusted gh on PATH on Windows. Otherwise the installer says so
and sets the device up with manual updates.

Pass --auto-update / -AutoUpdate to require automatic updates (the
installer fails instead of falling back), or --no-auto-update /
-NoAutoUpdate to keep manual updates. Unchecking **Automatic stable
updates** in the device setup screen adds the latter. macOS and --system
services always use manual updates.

The opted-in native supervisor schedules a stable release check five seconds
after each authenticated connection, then every 15 to 20 minutes while online.
A stable per-device offset spreads requests. Preparation failures double the
interval up to 60 minutes. If an active job prevents switching versions, the
supervisor leaves that job running and checks again within five minutes.
The dashboard distinguishes the saved preference from the active launch mode.
A standalone process cannot apply supervised updates. Older agents that do not
report their mode show an unconfirmed supervisor. A successful check restores the normal interval.
All opted-in devices are eligible at publication. Invalid or future publication
times defer automatic staging before download or reuse. The supervisor stages and verifies a newer artifact, waits
for accepted work to finish (defers when busy), and authenticates the
new connection before committing the version. A failed trial restores
the previous confirmed runtime; the same failed version is not retried
automatically. A failed discovery or preparation does not stop the
confirmed runtime. Offline recovery never performs an automatic update.

The local device owner can change the preference without re-enrolling:

~~~bash
ssh-mcp-pro-agent update auto-enable
ssh-mcp-pro-agent update auto-disable
ssh-mcp-pro-agent update auto-status
~~~

For a fresh Windows enrollment, the CLI creates the missing enrollment
directory with a private native ACL before writing credentials. It verifies
existing directories and files without changing their ACLs. A non-private or
redirected existing enrollment path requires local owner inspection; do not
delete enrollment data or loosen the permission checks to make an update work.

To inspect local update state without starting, stopping, downloading or
changing anything, run `ssh-mcp-pro-agent update status`. It reports the CLI
version, stable-channel preference, recorded selected/previous/pending versions,
last recorded failure, native migration phase and a suggested next action.
`selectedVersion` is journal metadata (the initial selection may not yet have
connected), **not** the currently running or remotely observed version.
`connection: not_verified` and `lease: present_unverified` deliberately do not
claim live ownership or connectivity. The leaseBinding field distinguishes native-bound records from legacy-unbound records; malformed or mismatched records are rejected. The local recoveryLeaseId identifies an eligible recorded Linux user-service or sealed Windows task lease, not proof of safe recovery. A present lease suggests wait_or_inspect even when no update is pending. Generic agent.mjs process names are reported as ambiguous with a local PID; both known and ambiguous processes block recovery. A rolled-back or unfinished migration
hides its abandoned trial selection. Use `update check` for the offered release
and the device dashboard for its authenticated connection/version. If status
indicates recovery is required, preserve the files and inspect the native
service before taking action; never delete the supervisor lease based on age.
Invalid, incomplete or mismatched local state is rejected rather than repaired.

### Recover a stopped Linux supervisor

Run `ssh-mcp-pro-agent update status` on the enrolled device. If the native
service has crashed, inspect its local systemd status and establish exclusive
maintenance (no running agent or other launcher). Do not delete the lease.
The status field `recoveryLeaseId` is a recorded identifier, not proof that
recovery is safe. For a stopped, unchanged supported Linux user service:

~~~bash
ssh-mcp-pro-agent update recover-systemd --maintenance LEASE_ID
systemctl --user start ssh-mcp-pro-agent.service
~~~

Replace `LEASE_ID` with the exact identifier from status. The first command
validates the stopped native service, recorded journal, enrollment and verified
service entry, then writes a private authorization valid for five minutes. It
does not start or stop a service or report a connection. Start the service
only after that command exits. The next native invocation consumes the request
once, independently verifies the selected runtime and native ownership, and
requires signed readiness. If the request expires, the next start consumes it
without recovery; the retained lease prevents ordinary acquisition. Inspect the
result before requesting recovery again. A failed or interrupted recovery may
require a new authorization for the newly recorded lease ID. Never reuse an old
ID or remove the retained evidence. Other known or ambiguous agent processes
block recovery; unsupported or modified service definitions require inspection.
Verify the authenticated connection and effective version in the device
dashboard. Legacy unbound leases are not supported.

### Leftover processes around a runtime change

Activation requires the supervisor to be the only process in its unit. After a
runtime has exited, the Linux supervisor waits briefly for anything it left
behind, then sends `SIGTERM` and `SIGKILL` to the remaining processes in its own
cgroup, the same processes a unit stop would kill. Ownership of the unit is
re-proven before signalling and emptiness is verified afterwards; processes in
other units are never signalled. A background job started through the agent
therefore does not survive a runtime update or supervisor stop. The attestation
checks disable GitHub CLI telemetry, which otherwise detaches a child process.

### Refresh a pinned Linux supervisor

Runtime updates replace the runtime, not the supervisor entry pinned in the unit
file. To move the supervisor of an already native device to a published release,
stop the service and run the CLI of a current release:

~~~bash
systemctl --user stop ssh-mcp-pro-agent.service
ssh-mcp-pro-agent update refresh-systemd --maintenance VERSION
~~~

The command verifies the stopped, unchanged unit and the release attestation,
rewrites only the unit's supervisor entry and reloads systemd. It refuses an
older release, keeps the journal and lease, and does not start the service. Run
the returned `nextCommands` in order; a retained lease still needs
`recover-systemd` first.

For the stopped, enabled, unchanged standard Windows user task, in the same
Windows logon as the interrupted supervisor, run the following in PowerShell:

~~~powershell
ssh-mcp-pro-agent update recover-windows --maintenance LEASE_ID
Start-ScheduledTask -TaskName ssh-mcp-pro-agent -TaskPath '\'
~~~

Use the exact lease ID reported by status. Stop other agent launches before
authorizing recovery. The command verifies the original task selection and
retained staged entry, binds the private five-minute request to the exact task
definition, and does not modify or start the task. The next native task start
consumes it once only under a verified job and matching task instance. It
rechecks the selected journal, the same-logon challenge and absence of other
agents before replacing the lease, then requires signed readiness. Recovery
across reboot or logoff, older unsealed leases and modified task definitions are
not supported; preserve the evidence rather than deleting the lease. The
authorization result is not a connection confirmation.

Status refuses WAL-mode or unsettled supervisor and migration journals before SQLite opens them; it never creates or removes journal sidecars. Retry after the current transaction finishes, or preserve the files for recovery if the condition persists.

These commands control the local preference; an existing legacy service
must first migrate to the supervised runtime. A foreground legacy agent or bridge
is not silently converted. After stopping
the foreground process, the local owner can keep the enrollment and opt in
to a native supervisor without re-enrolling (requires a trusted new CLI and
a published standalone runtime):

- Linux user service: `ssh-mcp-pro-agent update install-systemd`
- Windows Scheduled Task: `ssh-mcp-pro-agent update install-windows`

These commands refuse an existing service/task or known active agent. The
Windows command confirms the signed connection in the current task job before
reporting success. The foreground remote shortcut also retries transient
transport loss without changing enrollment; it does not self-replace its code.

For an already enrolled Linux user service, with a separately trusted
new CLI and Node/npm distribution, the owner can explicitly request a
maintenance migration, using the actual installed legacy version:

~~~bash
ssh-mcp-pro-agent update upgrade-systemd --maintenance 1.17.1
~~~

Stop issuing work first. This operation tightens only the owned enrollment
directory, verifies or constructs a clean historical fallback, stages the
published runtime, records the original unit as evidence and starts the
verified supervisor. It does not execute previously writable package
files as rollback code. On trial failure the independently verified
reconstructed legacy installation is selected, not the original unsafe
unit. On successful migration the stable update preference is enabled.
If native state is uncertain, use explicit local recovery rather than
re-enrolling or deleting leases. macOS and Linux system-scope migrations
are not provided by this command.

For the standard existing Windows user Scheduled Task, the corresponding
maintenance command is:

~~~powershell
ssh-mcp-pro-agent update upgrade-windows --maintenance 1.17.1
~~~

Use a trusted new CLI without replacing the original global package first,
and specify the actual installed version. Stop issuing work before migration.
The command supports the standard current-user interactive, limited task
using the npm CMD shim and the default enrollment configuration. It refuses
custom task actions, unknown process identity, unexpected children or
uncertain process exit. It retains the exact original task XML as recovery
evidence, prepares a verified reconstructed fallback, and uses native task
stop/disable and captured process handles before replacing its action. A
successful signed trial connection enables automatic stable updates. If the
trial fails, the separately verified reconstructed legacy task is selected,
with native job containment and the old protocol's readiness acknowledgement
(not a new signed readiness proof). If native state is uncertain, the
migration record requires explicit local recovery. This is a one-time
maintenance transition; subsequent verified stable updates are automatic.

Before recording a migration, Windows checks the current token's effective
task read, write and execution rights without changing the task. An older
task registered by an administrator may be readable but not writable by
the standard user. Use a separately authorized elevated session of the same
enrolled user if required; the new agent task remains limited and interactive.
Do not change task permissions or move the enrollment to another user.

If an earlier migration recorded recovery required from legacy stopping,
and the original task is still enabled, stopped and byte-for-byte unchanged,
a separately verified CLI containing the recovery command can perform one
explicit retry:

~~~powershell
ssh-mcp-pro-agent update migration-status
ssh-mcp-pro-agent update recover-windows-migration --maintenance 1.20.1
~~~

Replace the example version with the installed legacy version. The dashboard's
"Repair startup" command does this for you: it runs the recovery command from the
connected agent's pinned npm release and reads the legacy version from
`%APPDATA%\npm\node_modules\ssh-mcp-pro\package.json` in PowerShell. The value must be
the installed legacy package's version, not the version of the agent that is connected. The retry
requires the exact preserved staged artifact, verified reconstructed fallback,
unchanged enrollment, effective task permissions and exclusive maintenance
with no known or ambiguous agent process. It atomically retains the original
failure in the existing migration database before the normal transaction.
The early-phase command refuses later-phase failures, mismatches and repeated retries. Do not
delete the migration database or clear a lease to retry. If the command
refuses, inspect the reported condition before taking any further action.


### Recover a verified disabled original Windows task

A separate later-phase recovery command is available only if the recorded
pre-cutover retry failed from `legacy_restoring`, the previous failure history
is intact, and the original task is stopped. An enabled task must match the saved XML exactly.
For a disabled task only the enablement setting may differ. Changed actions,
principals, triggers or any other setting are refused. This is not a general retry
or a means to clear a failed trial or active supervisor.

~~~powershell
ssh-mcp-pro-agent update migration-status
ssh-mcp-pro-agent update recover-windows-disabled-migration --maintenance 1.20.1
~~~

Use a separately verified release CLI and the actual legacy installed version,
from a local authorized elevated session of the same enrolled user when needed.
Establish exclusive maintenance first. The command re-verifies the preserved
stage, fallback, enrollment and task write rights, archives the second failure
and the observed task digest atomically, then follows the native transaction.
Explicit Windows recovery is online: before preserving a continuation, it
reacquires independently verified provenance for the exact recorded fallback
artifact and source commit, without modifying the original reconstruction or
historical evidence. The refreshed proof must also pass offline replay before
any task change. Only that in-memory proof is used for subsequent fallback
verification; rollback never downloads replacement evidence. If fresh
verification, retained integrity or task identity fails, the continuation is
not consumed. Ordinary migration still requires its retained proof to verify
before the migration record is created.
Repeating that command is refused. If Windows reported 0x80041319 for missing
RestartOnFailure Count after a restored-original continuation, the owner can use
`ssh-mcp-pro-agent update recover-windows-restart-policy --maintenance 1.20.1`
with the actual installed legacy version under the same maintenance conditions.
This separate one-time operation requires the unchanged disabled original with
the installer policy (999 attempts, one minute), matching restored-task history
and the same enrollment and artifacts. It retains all earlier records and
archives the failed attempt and disabled digest before task replacement.

Do not manually re-enable the original task,
delete the database or bypass the process scan. If it fails, stop and preserve
the operation labels and recorded phase for diagnosis. A successful return alone
does not establish browser native messaging readiness.

### Inspect the current Linux user service

On an existing Linux device with a systemd user service, run:

~~~bash
ssh-mcp-pro-agent update inspect-systemd
~~~

This read-only preflight checks the installer-shaped service definition,
loaded unit and enablement, absence of drop-ins and an opposite-scope unit,
private enrollment paths, and current process identity and cgroup membership.
A stale manager configuration, unsupported unit syntax, unsafe file access,
or additional processes blocks the inspection. It compares the service
definition and invocation again before returning. Output contains the
definition digest, not the original service contents or executable paths.
The current implementation deliberately accepts a narrow installer layout
and rejects customized services rather than guessing how to migrate them.

A successful snapshot verifies only the current unit and its cgroup. It
does not prove absence of unrelated agents, preserve the runnable legacy
package, verify a new release, or perform a service cutover. No unit,
permissions or enrollment files are changed by the inspection. The native
adapter must independently establish these prerequisites before activation.

### Preserve the current Linux agent package

After the native service inspection succeeds, the explicit local preservation
command is:

~~~bash
ssh-mcp-pro-agent update backup-systemd
~~~

The command captures the current service identity and enrollment fingerprint,
copies the resolved Node executable and complete installed agent package
(including local dependencies) into a new private legacy-backup directory
next to the configuration, and verifies their contents against the source
and a digest manifest. It retains only relative links that resolve within
the package; redirected, multiply linked, group-writable or unsupported
entries are rejected. The manifest binds the copy to the enrolled device
and original service-definition digest. Existing backup directories are
never overwritten, even after an interrupted copy.

The copy is bounded to 30,000 filesystem entries and 512 MiB, with a
256 MiB per-file limit. The source package and native service are not
modified. Verification checks the local copy against the recorded digest;
it does not establish release provenance for the legacy installation.
System libraries are not copied, and the backup is not a portable OS image.
The preserved copy is not automatically started or restored. An actual
service cutover still requires the original definition, independent native
ownership checks, signed trial readiness, and verified rollback.

### Reconstruct a clean historical installation (development-stage)

If the installed legacy package cannot be trusted because its files were
writable by other users or its links are unsafe, do not change its permissions
to make it pass the backup check. A different, clean installation can be
prepared without changing the native service:

~~~bash
ssh-mcp-pro-agent update verify-legacy 1.17.1
ssh-mcp-pro-agent update reconstruct-legacy 1.17.1
ssh-mcp-pro-agent update reconstruction-status
~~~

Select the actual historical version explicitly. The first command verifies
that version's published release, exact source commit, SHA-256 and npm
SHA-512 integrity and GitHub release provenance. It does not change the
normal update downgrade policy.

Reconstruction requires an existing private enrollment directory and a
trusted local Node distribution with its own npm 11.16.0 or newer. Linux
user scope uses root-controlled /usr/bin/gh. Windows uses the owner-controlled
Program Files Node.js and GitHub CLI distributions, checks their ACLs and
the complete private retained tree, and retains a runnable node.exe.
It never selects npm from an arbitrary caller PATH or inherits npm settings. The process first
creates a new isolated lockfile, restricts all packages to the public npm
registry and validates every exact locked integrity against an ECDSA
registry signature before installing. npm ci runs without lifecycle
scripts; local directory, file, git and remote URL dependencies are
disallowed. The independent npm signature/provenance audit must succeed.

The complete new project, hoisted dependencies, verified release archive,
lock and verification receipts are retained with a copy of Node under
legacy-reconstruction beside the enrollment configuration. The private
manifest binds that tree to the enrolled device. Retention is bounded to
30,000 entries and 512 MiB. Existing retained or migration state is not
overwritten. The status command rechecks retained content and registry
signature receipts without accessing the network; historical receipts do
not establish fresh revocation or expiry status.

The reconstructed dependencies may differ from the original installation;
this is not a byte-identical legacy backup or a vulnerability assessment.
The preparation does not stop, start or replace any service, and does not
alter existing package or enrollment files. Using this reconstructed
installation as the actual fallback requires a separate, verified native
cutover path; the original-package migration command below does not
automatically select it.

### Explicit Linux user-service cutover (development-stage)

A device owner may request a maintenance-only cutover using the exact
reference returned by preparation, after inspection and package preservation:

~~~bash
ssh-mcp-pro-agent update inspect-systemd
ssh-mcp-pro-agent update prepare-migration
ssh-mcp-pro-agent update backup-systemd
ssh-mcp-pro-agent update migrate-systemd --maintenance DEVICE VERSION SHA256 SOURCE_SHA
~~~

Use a separately trusted new CLI, not an in-place npm upgrade that overwrites
the running legacy installation. A real signed standalone runtime must be
available from the official release. Stop issuing work and ensure no other
agent invocation is active before requesting maintenance; the legacy
runtime has no supervised admission-drain protocol. Known same-user agent
processes are rejected, but a process scan is not a proof about arbitrary
renamed or externally delegated processes. Unsupported unit or path layouts
and unsafe permissions fail closed; do not recursively change a running
installation to force preflight success. A trusted system gh executable at
/usr/bin/gh is required.

The adapter verifies the backup and original package, records durable
intent, stops the original unit and proves its native cgroup empty. It
then replaces the exact original definition atomically, preserving
enablement, and starts the verified staged runtime as the supervisor
launcher with the preserved Node binary. The fresh native invocation must
produce the supervisor ready event after internal signed readiness
verification. The journal evidence is scoped to the service main PID,
invocation and device user. If trial readiness fails, the adapter stops
the trial, proves native exit, rechecks the original executable against
the backup and restores the original service definition. A restored
legacy agent's readiness acknowledgement is reported separately from the
new runtime's signed readiness. The original file bytes and enablement
are preserved; replacement files use owner-private permissions.

Uncertain native state, an altered original package or missing readiness
requires explicit recovery. The backup is retained; the command does not
overwrite the original installed package, clear stale leases, or remove
the recovery record. This path is opt-in, Linux user-service only; do not
use it unattended or on production until the native pilot and signed
release have been verified.

### Native migration cutover contract (development-stage)

The internal cutover coordinator requires platform-specific exclusive
ownership, verified preflight and durable preservation of the original
service definition, runnable executable and enrolled identity before it
can stop the legacy service. A trial may start only after native evidence
establishes legacy process exit. The migration may commit only after
fresh signed readiness for the exact staged runtime. If a trial launch or
readiness fails, the adapter must stop the entire trial and independently
prove exit before restoring the preserved service. Restoring the original
definition alone does not establish readiness.

An uncertain stop, failed restore, uncertain final commit, or failed
recovery record must not trigger another launch or report a successful
rollback. These cases require explicit recovery. This coordinator does not
yet supply the installed-service adapters. A protected local SQLite
recovery record retains the exact original service definition and its digest,
enablement flag, enrollment fingerprint, staged reference and transition
phase. Each mutating operation requires a durable intent before execution;
an existing record prevents starting another initial migration. A record
is not a backup of the runnable legacy package or proof of process exit. It is not exposed as an activation command. A systemd user
service fixture exercised the rollback ordering with real isolated
native services and an intentional trial failure; it did not migrate an
enrolled production agent or verify an actual signed release.

Inspect an existing local migration record without modifying the service:

~~~bash
ssh-mcp-pro-agent update migration-status
~~~

The output reports the recorded phase, last phase before explicit recovery
if applicable, target runtime and platform. It does not expose the saved
service definition or enrollment keys, or claim current service readiness.
The record is never automatically overwritten or removed. Missing or
invalid records are errors; no recovery action is inferred from their age.

### Update transition safety

The update journal records the last confirmed runtime separately from a pending trial. A trial cannot replace the confirmed selection until the supervisor accepts an authenticated readiness proof for that exact attempt and runtime identity. A failed or interrupted trial leaves the previous confirmed selection intact. The SQLite journal uses transactional writes; it does not itself start, stop or restart processes.

The control plane now sends an optional signed `agent.ready.proof` inside its existing ready message. New agents bind it to their device ID, fresh hello nonce and reported version using the enrolled control-plane public key. Legacy agents and servers remain compatible, but unsigned legacy acknowledgements cannot confirm an update. The supervisor and service migration must be validated separately before activation is enabled.

### Local supervisor safety prerequisites

The local supervisor driver currently accepts only independently verified, staged runtime references. It checks the selected version, source commit and SHA-256 before preparing a launch, then rechecks the staged bytes immediately before starting a private Node child process. It refuses overlapping launches and does not release its device-local lease while a child has not exited. It never accepts an arbitrary runtime command or path.

The supervisor journal is stored in the enrolled configuration directory under `updates/supervisor/`. The configuration, update directories and database must be private to the device user. On POSIX, ownership and permission bits are checked. On Windows, native ACL checks reject access granted to principals other than the running user, SYSTEM and Administrators. Redirected paths and hard-linked files are rejected. New native leases bind the enrolled device and public identity fingerprint to the verified systemd invocation and cgroup or Windows Job Object. Windows leases now also record the native session ID, token authentication ID, user SID and a non-secret random challenge protected with Windows CryptProtectMemory (SAME_LOGON), plus its SHA-256 digest. Token authentication IDs alone can repeat after reboot. The protected challenge must decrypt and match its digest before and after the exclusion scan; Windows documents that this memory protection cannot be decrypted after a restart. It is not a persistent credential or a way to recover across logoff/reboot. Old records lacking this proof remain readable but cannot be reclaimed by this internal proof path. The internal Windows recovery proof requires a distinct job in the same recorded session and logon, a native ERROR_FILE_NOT_FOUND result for the prior named job before and after an external process exclusion check, and a freshly verified idle current job. A present job, access error, different session, or old record without session binding is not proof of recovery. The internal Windows process exclusion check inspects known launch markers and treats generic agent.mjs, opaque interpreter arguments and unreadable relevant command lines as ambiguous. Same-owner or unresolved-owner candidates block recovery; confirmed other-owner candidates do not. It excludes only the freshly verified current native host/supervisor and the local query process. This is a bounded snapshot, not proof that arbitrarily renamed or externally delegated agents are absent; the owner must establish exclusive maintenance. Command lines are processed locally and diagnostics expose only classification and PID. An internal Windows replacement primitive requires a sealed prior lease, exact ID, enrollment and fresh matching native proof twice. It retains and verifies the old evidence, flushes the replacement file, uses same-directory MoveFileExW with REPLACE_EXISTING and WRITE_THROUGH (no cross-volume copy, local fixed NTFS only), and verifies the new private marker. There is no deliberate unlink/acquisition gap. This does not establish full power-loss namespace durability. The common internal supervisor store now selects replacement only for the current OS and corresponding native identity (a sealed Windows job or Linux user systemd invocation). It verifies the existing settled journal, platform-matching committed migration when present, staged runtime and enrollment before replacement, and repeats journal and ownership checks during replacement. The internal Windows supervisor accepts an explicit final --recover-lease=UUID after optional --offline, only inside a dedicated native job host. The exact previous lease must be verified by the store, and the native ownership proof must run with external process exclusion. Ordinary task actions reject this argument and do not implicitly recover. The owner authorization command binds a single-use request to the unchanged task definition and enrollment; the normal verified task host consumes it before recovery. These private records contain no signing keys and do not themselves prove that a previous process has exited. Linux recovery must establish a different native invocation of the same user unit and cgroup, reject remaining or other known agent processes, and recheck ownership after the external process scan. This internal proof does not itself reclaim a lease or rule out arbitrary external launches. The internal Linux replacement primitive requires the exact previous lease ID and fresh proof before and after retaining the original record in a private evidence file. It atomically replaces the sentinel without a missing-lock interval. It refuses legacy unbound leases, conflicting evidence and changed markers. The internal Linux supervisor accepts an explicit --recover-lease=UUID as its final argument, after optional --offline. It checks the existing settled journal and independently verifies its selected staged runtime before replacing the lease; a failed verification leaves the old marker untouched. It repeats native and enrollment checks at replacement, and never repairs an unfinished migration or a missing journal. The existing signed readiness path remains mandatory. The internal argument is reserved for native maintenance; the owner workflow uses a single-use authorization instead of changing the service definition. A stale lease is not automatically removed based on its PID or age; explicit native process containment and recovery are required before reuse. This is a development-stage internal driver, not a public service migration or automatic update command. A trusted OS user and administrators remain outside the adversarial file-access boundary.

Before initializing the local journal, the supervisor validates the enrolled device identifier, Ed25519 key pair, control-plane public key, policy schema and same-origin WebSocket destination. The journal stores a fingerprint of the public signing identities and enrolled connection destination, not the private key. A changed signing identity or endpoint requires explicit recovery rather than silent reuse of an existing journal. Normal policy changes do not replace this enrollment binding.

### Offline recovery and supervisor loss

The internal supervisor now retains the exact verified attestation bundles and
independently acquired Sigstore trust roots in the protected local SQLite store.
Online verification always obtains fresh roots and public attestations; it never
silently falls back to retained evidence when fetching or verification fails.

An explicit offline recovery mode can reopen an existing journal and reverify
only its recorded active runtime using the retained evidence and the trusted
local GitHub CLI. It cannot initialize a new journal, import a candidate, or
replace the recorded selection offline. This verifies historical provenance;
it cannot determine whether signing trust or an attestation has been revoked
since the snapshot was acquired. Missing or corrupt evidence is a recovery
error, not permission to bypass verification. Network availability of the
control plane and fresh signed readiness remain separate requirements.
This mode is internal until native service migration and recovery are validated.

If explicit shutdown is requested or the parent IPC connection is lost, a supervised child immediately refuses
new actions, allows already accepted work to finish, waits for managed processes
to exit, then closes its connection. The persistent supervisor lease is not
automatically reclaimed. An ordinary update attempt still defers without closing admission when work is active. Native process containment and stale-lease recovery
are still required for crash scenarios in which a process does not exit.

### Local supervisor connection lifecycle

The internal service entrypoint opens the protected enrollment-bound journal
and starts only its recorded active runtime. It reports readiness only after
a fresh signed server proof. An observed child exit with the dedicated
retryable transport status triggers a restart with a new challenge and
bounded exponential backoff (one to thirty seconds). An invalid proof,
failed artifact verification, policy rejection or unknown exit is terminal
rather than an automatic restart. A local shutdown requests a graceful
drain, waits for active work and observes child exit before releasing the
persistent lease. It does not authorize a new runtime selection.

This is an internal foreground service runner, not an installed native
service. Existing legacy agents must not be started alongside it. Native
ownership, orphan containment, service migration, and recovery of a stale
lease still require platform-specific validation. Online verification remains
the default; explicitly selected offline recovery re-verifies only retained
evidence for the recorded active runtime and still requires a signed control
plane connection to report readiness.

The supervisor verifies the selected release online before it launches it. If
the release source cannot be reached (network failure, timeout, HTTP 408, 429
or 5xx, or an exhausted anonymous GitHub quota), nothing is launched and the
supervisor retries with a delay of up to 30 seconds. A rejected or mismatched
verification remains terminal.

### Linux native ownership (development-stage)

The internal Linux user-service launcher is restricted to the existing
ssh-mcp-pro-agent.service unit under systemd with unified cgroup v2. It
requires the current process to be the actual unit main process, a matching
invocation ID and cgroup membership, no delegated or nested cgroup, and
KillMode=mixed, Restart=no, ExitType=main, SendSIGKILL=yes and SIGTERM as
the stop signal. It refuses to start if a system-scope agent unit exists.
The local driver rechecks native ownership and remaining processes before
launch and before releasing its protected lease. A stopping unit may
release ownership only after the other processes have exited.

The internal supervise-systemd entrypoint takes an exact device ID and
staged version, SHA-256 and source commit; offline recovery is explicit.
It does not install, edit or enable a unit, terminate another agent,
or automatically reclaim a stale lease. A native migration must establish
that the old agent and any separately started or escaped processes are
stopped, and preserve the existing enrollment. The cgroup check proves
only containment of processes inside the current unit, not absence of
arbitrary processes outside that unit. Do not switch an existing service
to this entrypoint until the signed runtime release and migration procedure
are validated. Windows, macOS and Linux system-scope migration are not
implemented by this launcher.

### Windows native ownership (development-stage)

The Windows containment prototype uses an explicitly created, uniquely named
local Win32 Job Object with kill-on-close and no breakaway flags. Its
dedicated host enters the job before creating child processes and retains a
noninheritable handle. The supervisor checks the actual named outer job,
not the immediate nested job created by a process runtime. Native probes
close their query handles before returning and refuse incomplete membership
or any remaining non-infrastructure process. Windows may create console
infrastructure even for hidden processes; only the operating system's
conhost.exe image, identified by the full native process image path, is
classified as console infrastructure. Other images, including unidentified
processes, prevent launch or release.

The internal Windows task action builder selects the trusted installed
Node executable and stable agent-bin.js, encodes the fixed PowerShell
host command, and enters the job before starting the guarded
supervise-windows entrypoint. The entrypoint validates the same exact
device and staged reference arguments as the Linux entrypoint. It reports
a unique local stop-request path inside the protected enrollment directory;
creating an empty regular file at that path requests a graceful drain.
The marker is specific to the current job and is not reused by another
invocation. Remove old markers only during explicit local maintenance.

The native prototype has been exercised with isolated real Windows
processes and transient scheduled tasks: signed readiness, graceful drain,
task exit and lease release, plus forced task stop with actual observed
child process exits. These pilots use fixture provenance, not a released
standalone artifact. Direct Task Scheduler Stop is an abrupt termination,
not the normal graceful shutdown path. It must not be treated as proof
that a stale journal or lease can safely be reclaimed.

The builder does not register or replace an existing scheduled task.
Legacy migration, explicit stale-lease recovery and trusted installed
verifier provisioning are separate prerequisites. Processes created
outside the job are not covered; trusted local operating system
administrators and the enrolled device user remain the trust boundary.
Do not enable automatic migration based on these prototypes.
