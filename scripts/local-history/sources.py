"""Bind the staged Git runtime to the signed MSYS2 packages from the pinned engine."""
import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import tempfile
import tomllib
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
OUTPUT = ROOT / "dist-artifacts/history/LibManor-git-sources.zip"
# Rechecked when upgrading the engine's runtime packages or build instructions.
DISTRIBUTION_SHA256 = "7ce95c71ddeab626c5447b1637a1f4941d762a3a85476b5b09cd9d1dc62fada3"
ORIGINAL_SHA256 = "51890147978d4f9b89ef0c013e3fa449892954ecacd3ac0cbc0ceae012d8bfed"


def check(ok, message):
    if not ok:
        raise ValueError(message)


def sha(path):
    with path.open("rb") as data:
        return hashlib.file_digest(data, "sha256").hexdigest()


def prepare(engine):
    manifest = tomllib.loads((HERE / "history.toml").read_text(encoding="utf8"))
    pin = manifest["target"]["cfg(windows)"]["dependencies"]["libmanor-history"]["rev"]
    script = "examples/prepare_git_sources.py"
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=engine, text=True).strip()
    check(head == pin, "Engine checkout does not match history.toml")
    subprocess.run(["git", "diff", "--exit-code", "--quiet", "HEAD", "--", script],
                   cwd=engine, check=True)
    subprocess.run([sys.executable, "-I", script],
                   cwd=engine, check=True)
    original = engine / "target/preview-2.2.0/LibManor-Preview-2.2.0-git-sources.zip"
    check(sha(original) == ORIGINAL_SHA256, "Unexpected Git source bundle")
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    # Keep the exact source files, recipes, signatures and notices. Only the
    # heading in the engine's reproducible archive names the old test product.
    with tempfile.TemporaryDirectory(dir=OUTPUT.parent) as tmp:
        candidate = Path(tmp) / OUTPUT.name
        with zipfile.ZipFile(original) as src, zipfile.ZipFile(candidate, "x") as dst:
            for name in src.namelist():
                with src.open(name) as data, dst.open(zipfile.ZipInfo(name), "w") as out:
                    if name == "README.txt":
                        out.write(data.read().replace(b"LibManor Preview 2.2.0", b"LibManor Windows x64"))
                    else:
                        shutil.copyfileobj(data, out, 1024 * 1024)
        check(sha(candidate) == DISTRIBUTION_SHA256, "Unexpected distribution source archive")
        candidate.replace(OUTPUT)


def verify(archive, runtime):
    check(sha(archive) == DISTRIBUTION_SHA256, "Unexpected distribution source archive")
    with zipfile.ZipFile(archive) as src:
        files = json.loads(src.read("manifest.json"))["files"]
        check(len(files) == 6, "Incomplete Git package set")
        for name, entry in files.items():
            check(sha(runtime / name) == entry["sha256"], f"Runtime mismatch: {name}")
        for name in src.namelist():
            if name.startswith("licenses/"):
                rel = "licenses/Git-GPLv2.txt" if name == "licenses/git/LICENSE.txt" else name
                check((runtime / rel).read_bytes() == src.read(name), f"Notice mismatch: {name}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--verify", type=Path)
    action.add_argument("--engine", type=Path)
    args = parser.parse_args()
    if args.engine:
        prepare(args.engine.resolve())
    else:
        verify(OUTPUT, args.verify)
    print(sha(OUTPUT), OUTPUT)
