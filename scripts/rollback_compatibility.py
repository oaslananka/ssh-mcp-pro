"""Conservative offline authorization compatibility gate for verified image identities.

No cross-release pair is certified. A known identical image and observed schema
are a necessary precondition, not a substitute for an operational rehearsal.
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
KNOWN_SCHEMAS = {
    "sha256:bcba8bdcfe8350a4d27b533cc34ed39fbf5ae7908f21db3e4a1b365520115f2b":
        "300edf84fa29f46e9d8d8ecb56c67b58a010db70fae4e4d47252b160fffb5c70",
    "sha256:24f3385cc2aab5dc409b4bb86077b5dac46d35ba440b9b6f8aa369302a2cc4d7":
        "7e6be89de46318882a248b6248d5315c9e0a7e85acd160a02b5c1e18f1f89094",
}


def check_image_pair(source_digest, target_digest):
    if source_digest not in KNOWN_SCHEMAS or target_digest not in KNOWN_SCHEMAS:
        reject("ROLLBACK_IMAGE_UNKNOWN")
    if source_digest != target_digest:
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
    return "known-identical-image-and-schema"
