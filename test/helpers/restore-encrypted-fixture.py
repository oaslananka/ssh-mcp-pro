"""Restore only a disposable integration fixture using the production verifier."""
import pathlib
import runpy
import sys
import tarfile
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
verifier = runpy.run_path(str(ROOT / "scripts" / "verify-encrypted-backup.py"))
root = pathlib.Path.cwd().resolve()
archive, identity, target = (pathlib.Path(arg).resolve() for arg in sys.argv[1:])
if (
    not root.name.startswith("ssh-recovery-fixture-")
    or any(item.parent != root for item in (archive, identity, target))
    or target.name not in {"target", "reverse"}
    or not target.is_dir()
    or any(target.iterdir())
):
    raise SystemExit("Only empty disposable fixture directories are allowed")
with tempfile.TemporaryDirectory(dir=root) as tmp:
    plaintext = pathlib.Path(tmp) / "snapshot.tar"
    maximum = verifier["DEFAULT_MAX_BACKUP_MIB"] * verifier["MIB"]
    verifier["decrypt_to_private_file"](archive, identity, plaintext, maximum)
    with tarfile.open(plaintext, "r:*") as tar:
        selected = verifier["selected_members"](tar, maximum)
        verifier["extract_selected"](tar, selected, target)
    verifier["validate_sqlite"](target)
    verifier["validate_signing_keys"](target)
