# Offline encrypted backup restore verification

Use this **before** authorizing a hosted release or rollback. It does **not**
change the running service or access live data. Backup existence, filename,
size or encryption header alone does not prove recoverability.

## Create an encrypted snapshot

Use the checked-out script on a trusted Linux source host with Python 3, age
and OpenSSL, as the service owner or an authorized backup operator. Use
the Linux distribution packages providing executable `/usr/bin/age` and
`/usr/bin/openssl`; the creator invokes these fixed system executables. The source
directory must contain the actual database and both signing-key files under
their standard names. Keep the signing keys stable during the snapshot; do not
rotate or replace them concurrently. The SQLite online backup API captures
committed data, including WAL-backed transactions, without copying a live
database file directly.

Obtain the native age X25519 **public recipient** through the approved recovery
process. Keep its private identity on the separate recovery host; it must not
be copied to the source host. Run, for example:

~~~bash
cd /secure/staging
python3 /path/to/ssh-mcp-pro/scripts/create-encrypted-backup.py \
  --source-dir /secure/source-data \
  --recipient "$AGE_PUBLIC_RECIPIENT" \
  --output ssh-mcp-pro-backup.tar.gz.age \
  --max-backup-mib 512
~~~

The source and output directories must be trusted, service-owned or restricted
to the authorized operator. Use a local filesystem that supports hard links
for the output directory. The current working directory selects the destination;
absolute paths and directory components are rejected by `--output`. Use a single
output filename ending in `.age` with
ASCII letters, digits, dots, underscores or hyphens, starting with a letter or
digit. Use a private temporary filesystem with sufficient
free space (at least three times the selected capacity, plus overhead). The
command checks the snapshot database and signing-key pairs, encrypts with the
public recipient, and publishes only complete ciphertext without overwriting
an existing output. It does not upload anything, generate a recovery identity,
or prove that the recipient's private identity is recoverable.

Transfer only the encrypted archive to the approved independent recovery
location, then run the verification command below on that host. Do not use
a backup stored only on the production volume as an offsite recovery copy.

## Independent recovery host

On an authorized isolated Linux host with Python 3, age and OpenSSL (distribution package at `/usr/bin/openssl`), obtain a
**separately stored encrypted backup** and its matching age identity using
your approved secure recovery process. Never paste the identity/private key
into chat, support requests, CI logs or a Git repository. Store the identity
as a private file (for example, file permissions 0600).

From a clean repository checkout, run:

~~~bash
python3 scripts/verify-encrypted-backup.py \
  --archive /secure/offsite/ssh-mcp-pro-backup.tar.gz.age \
  --identity /secure/offsite/age-identity.txt
~~~

The default limit is 128 MiB for the encrypted/decrypted archive and each
individual member, with 256 MiB total extracted size. For a trusted larger
backup, choose an explicit capacity between 128 and 1024 MiB:

~~~bash
python3 scripts/verify-encrypted-backup.py \
  --archive /secure/offsite/ssh-mcp-pro-backup.tar.gz.age \
  --identity /secure/offsite/age-identity.txt \
  --max-backup-mib 512
~~~

This allows archives and members up to 512 MiB and total extracted size up to
1024 MiB. Choose the smallest capacity that accommodates the known backup and
reserve at least three times that capacity in free temporary disk space, in
addition to the original encrypted file and filesystem overhead. All other
archive safety and integrity checks remain unchanged. Do not increase the
capacity for an unknown or untrusted archive.

Both .tar.age and .tar.gz.age formats are supported. The verifier requires a
consistent SQLite sshautomator.db including the users, agents and audit_events
tables, and matching Ed25519 PEM key pairs in control-plane-ed25519.json and
jwt-ed25519.json. It validates database integrity and foreign keys, and
validates each signing-key pair using OpenSSL. The archive is **never**
extracted directly to an embedded path: symbolic links, hardlinks and
parent-path traversal are rejected.

Success prints a small JSON status without database content or key material.
Any failure exits nonzero with a generic error code. Plaintext stays only in
a private temporary directory which is deleted automatically. Live files are
never overwritten.

**Release acceptance remains incomplete** until the backup is fresh and truly
offsite, its decryption identity is independently recoverable, and a controlled
isolated restore proves application startup, signed agent actions, OAuth
continuity, and rollback. Synthetic fixture tests are not production approval.

Run synthetic creation and verification tests (no production credentials or data):

~~~bash
python3 test/unit/backup_restore_verifier_test.py
~~~

## Mandatory authorization compatibility preflight for rollback

An intact database can still be unsafe for an older application. The released
1.22.2 and 1.25.0 images were exercised sequentially with a synthetic database:
after an owner changed a connection to a shared AI profile in 1.25.0, opening
that database in 1.22.2 did not preserve the new authorization decision.
SQLite integrity and foreign-key checks passed throughout. The older version
cannot interpret shared profiles, all-device grants, grant revisions or the
new account shell opt-in. Do not use a successful integrity check as permission
to downgrade. Removing obsolete standalone rows in newer code reduces one
risk; it does not make older releases compatible.

Before starting a recovery writer, independently establish the immutable
release **index digests** of the authoritative source and proposed target,
and bind the source identity to the final, fresh encrypted snapshot in the
operator's recovery record. Stop the source writer before that final snapshot.
Run the offline verifier with **both** additional arguments:

~~~bash
python3 scripts/verify-encrypted-backup.py \
  --archive /secure/offsite/latest-authoritative.tar.gz.age \
  --identity /secure/offsite/age-identity.txt \
  --rollback-source-digest "$VERIFIED_SOURCE_DIGEST" \
  --rollback-target-digest "$VERIFIED_TARGET_DIGEST"
~~~

Require exit zero and an explicit `rollbackCompatibility` result:
`known-identical-image-and-schema` for a reviewed same-image recovery, or
`reviewed-exact-cross-release-and-schema` only for the exact pair below.
Omitting both digest arguments runs the original integrity-only verifier
and does **not** satisfy the rollback gate. One missing argument, an
unknown digest, an unreviewed source/target pair or an unrecognized
SQLite schema fails closed.

The **only** reviewed cross-release direction is:

- **Source:** v1.28.6, OCI index `sha256:eddd6a804c13e9e04c7256a8bc69fc875d2848efb064c91bcd477ba037d29afa`
- **Target:** v1.28.2, OCI index `sha256:07829426f13ba5d122471556a4746a1ed977d8396c5c46080086735f98a609ad`
- **Exact schema:** `43059356ef87300f8a78f086f3c61b0a05292deadf6927f7683b709c850655ae`

These are immutable **OCI index** digests, not mutable tags or
architecture-specific image IDs. They were verified against release source
revisions and both clean released RemoteStore databases. An independently
decrypted offsite production-copy snapshot showed the same fingerprint.
In network-isolated sequential images, synthetic v1.28.6 owner grants,
shared profiles, all-device selection and revocation were interpreted
consistently by v1.28.2 and again by v1.28.6, including cross-owner denials.
This is a reviewed **preflight compatibility exception**, not blanket
permission to restart an old writer. The reverse direction, other image
pairs, altered schemas and unrecognized historical variants remain denied.
The older 1.22.2/1.25.0 images remain recognized for same-image recovery only;
their incompatible cross-version behavior is **not** waived.

The checker reads the extracted snapshot only, never production. It does
not authenticate operator-supplied digest provenance, prove the source
is the **latest** authoritative post-write snapshot, demonstrate OAuth
refresh-token replay rejection or guarantee live startup. A pass is a
**necessary precondition, not live rollback authorization**. Independently
verify the offsite backup and private decryption identity, stop the sole
authoritative writer before a final consistent snapshot, and test OAuth
access/refresh, effective granted/revoked scopes, signed agent reconnection,
identity continuity and service health on an isolated restored **actual**
target. Never start the retained old MSI writer against stale data or
discard new production writes. Keep the current writer and preserve all
encrypted backups if any required acceptance is incomplete.

For the optional real-release schema and post-upgrade grant rehearsal, use
a Linux development host with the two reviewed immutable images already
present locally. The test does not pull images, contact a network, or mount
production data.

~~~bash
SSH_MCP_REQUIRE_RELEASE_ROLLBACK_TESTS=true python3 test/unit/backup_restore_verifier_test.py \
  OfflineRestoreVerifierTests.test_real_release_schema_gate_after_upgrade

SSH_MCP_REQUIRE_RELEASE_ROLLBACK_TESTS=true python3 test/unit/backup_restore_verifier_test.py \
  OfflineRestoreVerifierTests.test_real_reviewed_1286_postwrite_reverse_image_grants
~~~

The second test checks exact image labels, clean schema equivalence,
synthetic post-upgrade grants and revocation across both releases, and an
encrypted post-write snapshot's offline gate. Both tests use disposable
network-disabled containers, no live data and no image pulls.

## Rehearse reverse migration after destination writes

Do not start the previous writer with its stale pre-cutover database. Record
which image and database format can safely consume the **latest** destination
state. Stop the active writer before the final reverse-migration snapshot;
verify and restore that snapshot into an isolated destination directory, then
rehearse startup with a compatible application version. Check unchanged
signing identities, existing OAuth access and refresh, enrolled-agent signed
reconnection, newly granted devices, and revoked connections. Confirm used
refresh tokens remain unusable. If compatibility or data integrity is uncertain,
keep the current writer intact and do not switch ingress or discard either
recovery archive.

For a local regression rehearsal on Linux with the tools above, use:

~~~bash
SSH_MCP_REQUIRE_BACKUP_TESTS=true pnpm exec vitest run --project integration \
  test/integration/remote-control-plane.integration.test.ts \
  -t "restores an encrypted application database"
~~~

This uses a disposable SQLite database, generated keys and three sequential
loopback application instances: source, forward restore and reverse restore
of the latest destination state. It verifies the original JWKS, signed agent
actions and OAuth continuity, a new connection grant, a revoked connection and
refresh-token replay rejection. It does not use production credentials, prove
cross-version compatibility, verify an independent offsite identity or perform
a live rollback. Those remain separate operational acceptance gates.
