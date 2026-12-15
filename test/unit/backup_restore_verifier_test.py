"""Synthetic-only tests for offline backup recovery, with no production credentials."""
import io
import os
from contextlib import closing
import json
import pathlib
import sqlite3
# Test-only invocations use fixed binaries, synthetic fixtures and no shell.
import subprocess  # nosec B404
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[2]
VERIFIER = ROOT / "scripts" / "verify-encrypted-backup.py"
CREATOR = ROOT / "scripts" / "create-encrypted-backup.py"
sys.path.insert(0, str(ROOT / "scripts"))
from backup_validation import VerificationFailure
from rollback_compatibility import KNOWN_SCHEMAS, schema_fingerprint, validate_rollback_compatibility

OLD_IMAGE, CURRENT_IMAGE = KNOWN_SCHEMAS



def run(*args):
    return subprocess.run(  # nosec B603 - fixed test tools and temporary fixtures, shell=False
        args, check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15
    ).stdout


def fixture(root, mode="valid", gz=False):
    data = root / "data"
    data.mkdir()
    db = data / "sshautomator.db"
    with sqlite3.connect(db) as connection:
        connection.executescript(
            "CREATE TABLE users(id TEXT PRIMARY KEY);"
            "CREATE TABLE agents(id TEXT PRIMARY KEY);"
            "CREATE TABLE audit_events(id TEXT PRIMARY KEY);"
        )
    if mode == "large-db":
        with sqlite3.connect(db) as connection:
            connection.execute("CREATE TABLE padding(data BLOB)")
            connection.execute("INSERT INTO padding VALUES (zeroblob(?))", (130 * 1024 * 1024,))
    if mode == "bad-db":
        db.write_bytes(b"invalid SQLite")

    for name in ("control-plane-ed25519.json", "jwt-ed25519.json"):
        private = root / (name + ".pem")
        run("openssl", "genpkey", "-algorithm", "ED25519", "-out", str(private))
        public = run("openssl", "pkey", "-in", str(private), "-pubout").decode()
        if mode == "bad-key" and name == "control-plane-ed25519.json":
            different = root / "different.pem"
            run("openssl", "genpkey", "-algorithm", "ED25519", "-out", str(different))
            public = run("openssl", "pkey", "-in", str(different), "-pubout").decode()
        (data / name).write_text(json.dumps({
            "privateKeyPem": private.read_text(),
            "publicKeyPem": public,
        }))
    if mode == "missing-key":
        (data / "jwt-ed25519.json").unlink()

    archive = root / ("backup.tar.gz" if gz else "backup.tar")
    with tarfile.open(archive, "w:gz" if gz else "w") as tar:
        tar.add(data, arcname="data")
        if mode == "traversal":
            item = tarfile.TarInfo("../escape.txt")
            item.size = 4
            tar.addfile(item, io.BytesIO(b"test"))
        if mode == "backslash":
            item = tarfile.TarInfo(r"data\..\escape.txt")
            item.size = 4
            tar.addfile(item, io.BytesIO(b"test"))
        if mode == "symlink":
            item = tarfile.TarInfo("data/unsafe-link")
            item.type = tarfile.SYMTYPE
            item.linkname = "/etc/passwd"
            tar.addfile(item)

    identity = root / "age-identity.txt"
    run("age-keygen", "-o", str(identity))
    recipient = run("age-keygen", "-y", str(identity)).decode().strip()
    encrypted = pathlib.Path(str(archive) + ".age")
    run("age", "-r", recipient, "-o", str(encrypted), str(archive))
    return encrypted, identity


def invoke(script, *arguments, cwd=None):
    outcome = subprocess.run(  # nosec B603 - fixed local verifier path, shell=False
        [sys.executable, str(script), *arguments],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20, cwd=cwd,
    )
    data = json.loads(outcome.stdout.decode()) if outcome.stdout else None
    return outcome.returncode, data, outcome.stderr


def verify(encrypted, identity, *options):
    return invoke(VERIFIER, "--archive", str(encrypted), "--identity", str(identity), *options)


class OfflineRestoreVerifierTests(unittest.TestCase):
    def test_rollback_refuses_unknown_missing_and_cross_version_image_pairs(self):
        with tempfile.TemporaryDirectory(prefix="ssh-restore-fixture-") as tmp:
            archive, identity = fixture(pathlib.Path(tmp))
            cases = [
                (["--rollback-source-digest", CURRENT_IMAGE,
                  "--rollback-target-digest", OLD_IMAGE], "ROLLBACK_CROSS_VERSION_UNVERIFIED"),
                (["--rollback-source-digest", CURRENT_IMAGE], "ROLLBACK_IMAGE_UNKNOWN"),
                (["--rollback-target-digest", OLD_IMAGE], "ROLLBACK_IMAGE_UNKNOWN"),
                (["--rollback-source-digest", "unknown", "--rollback-target-digest",
                  "unknown"], "ROLLBACK_IMAGE_UNKNOWN"),
                (["--rollback-source-digest", CURRENT_IMAGE, "--rollback-target-digest",
                  CURRENT_IMAGE], "ROLLBACK_SCHEMA_UNRECOGNIZED"),
            ]
            for options, expected in cases:
                with self.subTest(expected=expected):
                    code, data, stderr = verify(archive, identity, *options)
                    self.assertEqual(code, 2)
                    self.assertEqual(data, {"status": "fail", "code": expected})
                    self.assertEqual(stderr, b"")

    def test_rollback_schema_check_is_read_only_and_fails_closed_on_change(self):
        with tempfile.TemporaryDirectory(prefix="ssh-rollback-fixture-") as tmp:
            root = pathlib.Path(tmp)
            database = root / "sshautomator.db"
            with closing(sqlite3.connect(database)) as db, db:
                db.execute("CREATE TABLE fixture(id TEXT PRIMARY KEY)")
                fingerprint = schema_fingerprint(db)
            before = database.read_bytes()
            # A minimal synthetic schema is not an approved release schema.
            # Substitute only the test's fingerprint to exercise the success path.
            with patch.dict(KNOWN_SCHEMAS, {CURRENT_IMAGE: fingerprint}):
                self.assertEqual(
                    validate_rollback_compatibility(root, CURRENT_IMAGE, CURRENT_IMAGE),
                    "known-identical-image-and-schema",
                )
                self.assertEqual(database.read_bytes(), before)
                with closing(sqlite3.connect(database)) as db, db:
                    db.execute("CREATE TABLE unexpected(id TEXT)")
                with self.assertRaises(VerificationFailure) as failure:
                    validate_rollback_compatibility(root, CURRENT_IMAGE, CURRENT_IMAGE)
                self.assertEqual(failure.exception.code, "ROLLBACK_SCHEMA_UNRECOGNIZED")

    @unittest.skipUnless(
        os.environ.get("SSH_MCP_REQUIRE_RELEASE_ROLLBACK_TESTS") == "true",
        "opt-in test requires the verified immutable Linux release images locally",
    )
    def test_real_release_schema_gate_after_upgrade(self):
        # Only generated fixture data, one isolated bounded container at a time.
        # No image pulls, host network, production volume or configuration.
        with tempfile.TemporaryDirectory(prefix="ssh-rollback-release-fixture-") as tmp:
            root = pathlib.Path(tmp)
            archive, identity = fixture(root)
            data = root / "data"
            data.chmod(0o700)
            for key in data.glob("*.json"):
                key.chmod(0o600)
            (data / "sshautomator.db").unlink()
            recipient = run("age-keygen", "-y", str(identity)).decode().strip()
            revisions = {
                OLD_IMAGE: "0802811b77e69eba6920e2c339209bfe56d28490",
                CURRENT_IMAGE: "2f679f05f47acbefe8d2387b8338f7f6d1fb7590",
            }

            def open_release(digest):
                image = "ghcr.io/oaslananka/ssh-mcp-pro@" + digest
                revision = run(
                    "docker", "image", "inspect", image, "--format",
                    '{{index .Config.Labels "org.opencontainers.image.revision"}}',
                ).decode().strip()
                self.assertEqual(revision, revisions[digest])
                run(
                    "docker", "run", "--rm", "--pull", "never", "--network", "none",
                    "--read-only", "--cap-drop", "ALL", "--security-opt",
                    "no-new-privileges", "--memory", "256m", "--cpus", "1",
                    "--pids-limit", "64", "--user", f"{os.getuid()}:{os.getgid()}",
                    "--mount", f"type=bind,source={data},target=/fixture",
                    "--entrypoint", "node", image, "--input-type=module", "-e",
                    """
import assert from "node:assert/strict";
import {RemoteStore} from "/app/dist/remote/store.js";
import {createAgentPolicy} from "/app/dist/remote/policy.js";
const store = new RemoteStore("/fixture/sshautomator.db");
const owner = "github:1";
const now = new Date().toISOString();
try {
  if (process.argv[1] === "source") {
    store.upsertUser({internalId:owner,id:"1",login:"fixture",now});
    store.insertClient({
      id:"fixture_row",clientId:"cli_fixture",clientName:"Fixture",
      redirectUris:["https://example.test/cb"],
      grantTypes:["authorization_code","refresh_token"],responseTypes:["code"],
      tokenEndpointAuthMethod:"none",createdAt:now,
    });
    const policy = createAgentPolicy("read-only");
    for (const id of ["agt_previous","agt_current"]) {
      store.insertAgent({
        id,userId:owner,alias:id,status:"offline",profile:policy.profile,
        policy,policyVersion:policy.version,createdAt:now,updatedAt:now,
      });
    }
    const connection = store.createOAuthConnection(owner,"cli_fixture",now);
    store.setOAuthConnectionDevices(owner,connection,["agt_previous"],now);
    assert.deepEqual(store.listGrantedDevices(owner,connection),["agt_previous"]);
  } else {
    const connection = store.listUserOAuthConnections(owner)[0].id;
    assert.deepEqual(store.listGrantedDevices(owner,connection),["agt_previous"]);
    const profile = store.oauthProfiles.createProfile(owner,"Fixture",["agt_current"],now);
    store.oauthProfiles.assignConnectionProfile(owner,connection,profile.id,now);
    assert.deepEqual(store.listGrantedDevices(owner,connection),["agt_current"]);
    assert.equal(store.isDeviceGranted(owner,connection,"agt_previous"),false);
  }
} finally { store.close(); }
""", "source" if digest == OLD_IMAGE else "upgrade",
                )

            def snapshot(name):
                code, result, stderr = invoke(
                    CREATOR, "--source-dir", str(data), "--recipient", recipient,
                    "--output", name, cwd=root,
                )
                self.assertEqual(code, 0, result)
                self.assertEqual(stderr, b"")
                return root / name

            def check(archive_path, source, target, expected=None):
                code, result, stderr = verify(
                    archive_path, identity, "--rollback-source-digest", source,
                    "--rollback-target-digest", target,
                )
                self.assertEqual(stderr, b"")
                if expected:
                    self.assertEqual(code, 2)
                    self.assertEqual(result, {"status": "fail", "code": expected})
                else:
                    self.assertEqual(code, 0, result)
                    self.assertEqual(result["rollbackCompatibility"],
                                     "known-identical-image-and-schema")

            open_release(OLD_IMAGE)
            initial = snapshot("old-schema.tar.gz.age")
            check(initial, OLD_IMAGE, OLD_IMAGE)
            open_release(CURRENT_IMAGE)
            upgraded = snapshot("upgraded-schema.tar.gz.age")
            check(upgraded, CURRENT_IMAGE, CURRENT_IMAGE)
            check(upgraded, CURRENT_IMAGE, OLD_IMAGE, "ROLLBACK_CROSS_VERSION_UNVERIFIED")
            check(upgraded, OLD_IMAGE, OLD_IMAGE, "ROLLBACK_SCHEMA_UNRECOGNIZED")

    def test_tar_roundtrip(self):
        self.assert_restores(False)

    def test_gzipped_tar_roundtrip(self):
        self.assert_restores(True)

    def assert_restores(self, gz):
        with tempfile.TemporaryDirectory(prefix="ssh-restore-fixture-") as tmp:
            archive, identity = fixture(pathlib.Path(tmp), gz=gz)
            code, data, stderr = verify(archive, identity)
            self.assertEqual(code, 0)
            self.assertEqual(data, {
                "status": "pass",
                "database": "ok",
                "validatedKeyPairs": 2,
                "requiredTables": ["agents", "audit_events", "users"],
            })
            self.assertEqual(stderr, b"")

    def test_archive_name_beginning_with_dash(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            archive, identity = fixture(root)
            unusual = root / "--version.age"
            archive.replace(unusual)
            outcome = subprocess.run(  # nosec B603 - fixture-only input, shell=False
                [sys.executable, str(VERIFIER), "--archive=--version.age",
                 "--identity", str(identity)],
                cwd=root, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                timeout=20,
            )
            self.assertEqual(outcome.returncode, 0)
            self.assertEqual(json.loads(outcome.stdout)["status"], "pass")
            self.assertEqual(outcome.stderr, b"")

    def test_large_backup_requires_explicit_capacity(self):
        with tempfile.TemporaryDirectory(prefix="ssh-restore-large-") as tmp:
            archive, identity = fixture(pathlib.Path(tmp), "large-db", gz=True)
            code, data, stderr = verify(archive, identity)
            self.assertNotEqual(code, 0)
            self.assertEqual(data, {"status": "fail", "code": "UNSAFE_ARCHIVE"})
            self.assertEqual(stderr, b"")
            code, data, stderr = verify(archive, identity, "--max-backup-mib", "512")
            self.assertEqual(code, 0)
            self.assertEqual(data["status"], "pass")
            self.assertEqual(data["validatedKeyPairs"], 2)
            self.assertEqual(stderr, b"")

    def test_invalid_capacity_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            archive, identity = fixture(pathlib.Path(tmp))
            for capacity in ("0", "1025"):
                with self.subTest(capacity=capacity):
                    code, data, stderr = verify(archive, identity, "--max-backup-mib", capacity)
                    self.assertEqual(code, 2)
                    self.assertIsNone(data)
                    self.assertIn(b"128", stderr)
                    self.assertIn(b"1024", stderr)

    def create_snapshot(self, root, identity, output, *options):
        recipient = run("age-keygen", "-y", str(identity)).decode().strip()
        return invoke(CREATOR, "--source-dir", str(root / "data"),
                      "--recipient", recipient, "--output", str(output.relative_to(root)),
                      *options, cwd=root)

    def test_creates_recoverable_snapshot_with_committed_wal_data(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            _, identity = fixture(root)
            output = root / "created.tar.gz.age"
            with sqlite3.connect(root / "data" / "sshautomator.db") as source:
                source.execute("PRAGMA journal_mode=WAL")
                source.execute("INSERT INTO users VALUES ('committed-wal-row')")
                source.commit()
                code, data, stderr = self.create_snapshot(root, identity, output)
                self.assertEqual(code, 0)
                self.assertEqual(data["status"], "pass")
                self.assertEqual(stderr, b"")
                self.assertEqual(output.stat().st_mode & 0o777, 0o600)
                code, data, stderr = verify(output, identity)
                self.assertEqual(code, 0)
                self.assertEqual(data["status"], "pass")
                plaintext = run("age", "--decrypt", "--identity", str(identity), str(output))
                with tarfile.open(fileobj=io.BytesIO(plaintext), mode="r:gz") as tar:
                    db_bytes = tar.extractfile("sshautomator.db").read()
                restored = root / "restored.db"
                restored.write_bytes(db_bytes)
                with sqlite3.connect(restored) as connection:
                    self.assertEqual(connection.execute("SELECT id FROM users").fetchall(),
                                     [("committed-wal-row",)])

    def test_creation_requires_explicit_capacity_for_large_database(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            _, identity = fixture(root, "large-db", gz=True)
            output = root / "large.tar.gz.age"
            code, data, stderr = self.create_snapshot(root, identity, output)
            self.assertNotEqual(code, 0)
            self.assertEqual(data, {"status": "fail", "code": "ARCHIVE_TOO_LARGE"})
            self.assertFalse(output.exists())
            self.assertEqual(stderr, b"")
            code, data, stderr = self.create_snapshot(
                root, identity, output, "--max-backup-mib", "512"
            )
            self.assertEqual(code, 0)
            self.assertEqual(data["status"], "pass")
            self.assertEqual(stderr, b"")
            self.assertEqual(verify(output, identity, "--max-backup-mib", "512")[0], 0)

    def test_creation_rejects_parent_traversal_in_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            _, identity = fixture(root)
            output = root / "data" / ".." / "escaped.age"
            code, data, stderr = self.create_snapshot(root, identity, output)
            self.assertEqual(code, 2)
            self.assertEqual(data, {"status": "fail", "code": "INVALID_OUTPUT_PATH"})
            self.assertFalse((root / "escaped.age").exists())
            self.assertEqual(stderr, b"")

    def test_creation_rejects_absolute_output_outside_working_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            _, identity = fixture(root)
            recipient = run("age-keygen", "-y", str(identity)).decode().strip()
            output = root / "data" / "outside.age"
            code, data, stderr = invoke(
                CREATOR, "--source-dir", str(root / "data"), "--recipient", recipient,
                "--output", str(output), cwd=root,
            )
            self.assertEqual(code, 2)
            self.assertEqual(data, {"status": "fail", "code": "INVALID_OUTPUT_PATH"})
            self.assertFalse(output.exists())
            self.assertEqual(stderr, b"")

    def test_creation_never_overwrites_existing_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            _, identity = fixture(root)
            output = root / "existing.age"
            output.write_bytes(b"keep this")
            code, data, stderr = self.create_snapshot(root, identity, output)
            self.assertNotEqual(code, 0)
            self.assertEqual(data, {"status": "fail", "code": "OUTPUT_EXISTS"})
            self.assertEqual(output.read_bytes(), b"keep this")
            self.assertEqual(stderr, b"")

    def test_creation_rejects_invalid_recipient_without_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            fixture(root)
            output = root / "invalid.age"
            code, data, stderr = invoke(CREATOR, "--source-dir", str(root / "data"),
                                       "--recipient", "invalid", "--output", output.name, cwd=root)
            self.assertNotEqual(code, 0)
            self.assertEqual(data, {"status": "fail", "code": "INVALID_RECIPIENT"})
            self.assertFalse(output.exists())
            self.assertEqual(stderr, b"")

    def test_creation_rejects_incomplete_or_corrupt_source(self):
        for mode, expected in (("missing-key", "MISSING_REQUIRED_MEMBER"),
                               ("bad-db", "SQLITE_INTEGRITY_FAILED"),
                               ("bad-key", "KEY_PAIR_MISMATCH")):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp:
                root = pathlib.Path(tmp)
                _, identity = fixture(root, mode)
                output = root / "invalid.age"
                code, data, stderr = self.create_snapshot(root, identity, output)
                self.assertNotEqual(code, 0)
                self.assertEqual(data, {"status": "fail", "code": expected})
                self.assertFalse(output.exists())
                self.assertEqual(stderr, b"")

    def test_wrong_identity(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            archive, _identity = fixture(root)
            wrong = root / "wrong.txt"
            run("age-keygen", "-o", str(wrong))
            code, data, stderr = verify(archive, wrong)
            self.assertNotEqual(code, 0)
            self.assertEqual(data, {"status": "fail", "code": "AGE_DECRYPT_FAILED"})
            self.assertEqual(stderr, b"")

    def test_wrong_signing_public_key(self):
        self.assert_rejects("bad-key", "KEY_PAIR_MISMATCH")

    def test_missing_signing_key(self):
        self.assert_rejects("missing-key", "MISSING_REQUIRED_MEMBER")

    def test_broken_sqlite(self):
        self.assert_rejects("bad-db", "SQLITE_INTEGRITY_FAILED")

    def test_tar_traversal(self):
        self.assert_rejects("traversal", "UNSAFE_ARCHIVE")

    def test_tar_symlink(self):
        self.assert_rejects("symlink", "UNSAFE_ARCHIVE")

    def test_backslash_member(self):
        self.assert_rejects("backslash", "UNSAFE_ARCHIVE")

    def assert_rejects(self, mode, expected):
        with tempfile.TemporaryDirectory(prefix="ssh-restore-fixture-") as tmp:
            archive, identity = fixture(pathlib.Path(tmp), mode=mode)
            code, data, stderr = verify(archive, identity)
            self.assertNotEqual(code, 0)
            self.assertEqual(data, {"status": "fail", "code": expected})
            self.assertEqual(stderr, b"")
            self.assertNotIn(b"PRIVATE KEY", stderr)


if __name__ == "__main__":
    unittest.main()
