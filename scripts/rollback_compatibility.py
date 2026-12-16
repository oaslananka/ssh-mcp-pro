"""Conservative offline authorization compatibility gate for verified image identities.

One reviewed exact cross-release rollback pair is certified by isolated,
signed-image, post-write grant/revocation and schema rehearsals. All other
cross-release pairs remain denied. A pass is a necessary precondition,
never a substitute for a controlled real recovery rehearsal.
"""
import hashlib
import json
import sqlite3
from contextlib import closing
from urllib.parse import quote

from backup_validation import reject

# Reviewed release index digests and exact observed schema fingerprints from
# disposable released RemoteStore databases (including the 1.22.2 -> 1.25.0
# migration). Unknown images or historical schema variants must be reviewed,
# not silently accepted. This is not a general compatibility matrix.
REVIEWED_1282_INDEX = "sha256:07829426f13ba5d122471556a4746a1ed977d8396c5c46080086735f98a609ad"
REVIEWED_1286_INDEX = "sha256:eddd6a804c13e9e04c7256a8bc69fc875d2848efb064c91bcd477ba037d29afa"
REVIEWED_SHARED_SCHEMA = "43059356ef87300f8a78f086f3c61b0a05292deadf6927f7683b709c850655ae"

KNOWN_SCHEMAS = {
    "sha256:bcba8bdcfe8350a4d27b533cc34ed39fbf5ae7908f21db3e4a1b365520115f2b":
        "300edf84fa29f46e9d8d8ecb56c67b58a010db70fae4e4d47252b160fffb5c70",
    "sha256:24f3385cc2aab5dc409b4bb86077b5dac46d35ba440b9b6f8aa369302a2cc4d7":
        "7e6be89de46318882a248b6248d5315c9e0a7e85acd160a02b5c1e18f1f89094",
    REVIEWED_1282_INDEX: REVIEWED_SHARED_SCHEMA,
    REVIEWED_1286_INDEX: REVIEWED_SHARED_SCHEMA,
}

# Only the tested reverse direction: upgraded writer -> retained previous image.
# Clean schema equality alone must NEVER authorize another pair.
REVIEWED_REVERSE_PAIRS = frozenset({(REVIEWED_1286_INDEX, REVIEWED_1282_INDEX)})


def check_image_pair(source_digest, target_digest):
    if source_digest not in KNOWN_SCHEMAS or target_digest not in KNOWN_SCHEMAS:
        reject("ROLLBACK_IMAGE_UNKNOWN")
    if (source_digest != target_digest and
            (source_digest, target_digest) not in REVIEWED_REVERSE_PAIRS):
        reject("ROLLBACK_CROSS_VERSION_UNVERIFIED")


def schema_fingerprint(connection):
    rows = connection.execute(
        "SELECT type,name,tbl_name,sql FROM sqlite_schema "
        "WHERE substr(name,1,7) <> 'sqlite_' ORDER BY type,name"
    ).fetchall()
    return hashlib.sha256(
        json.dumps(rows, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def validate_rollback_compatibility(restore, source_digest, target_digest):
    check_image_pair(source_digest, target_digest)
    try:
        uri = "file:" + quote(str(restore / "sshautomator.db")) + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=5)) as connection:
            connection.execute("PRAGMA query_only = ON")
            connection.execute("PRAGMA trusted_schema = OFF")
            if schema_fingerprint(connection) != KNOWN_SCHEMAS[source_digest]:
                reject("ROLLBACK_SCHEMA_UNRECOGNIZED")
    except sqlite3.DatabaseError:
        reject("ROLLBACK_SCHEMA_UNRECOGNIZED")
    if source_digest != target_digest:
        return "reviewed-exact-cross-release-and-schema"
    return "known-identical-image-and-schema"
