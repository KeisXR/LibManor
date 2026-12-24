"""Build a local, review-only archive from the exact release pin. No upload."""
import argparse
import hashlib
import io
import subprocess
import tomllib
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

HERE = Path(__file__).resolve().parent
APP = HERE.parents[1]


def pinned_sources(engine):
    manifest = tomllib.loads((HERE / "history.toml").read_text(encoding="utf-8"))
    rev = manifest["target"]["cfg(windows)"]["dependencies"]["libmanor-history"]["rev"]
    lock = tomllib.loads((HERE / "Cargo.lock").read_text(encoding="utf-8"))
    source = f"git+https://github.com/KeisXR/libmanor-history?rev={rev}#{rev}"
    if not any(p["name"] == "libmanor-history" and p.get("source") == source
               for p in lock["package"]):
        raise ValueError("Engine and lock disagree")
    # Read committed blobs directly. Never include untracked files, local edits,
    # git metadata, build directories, examples, or test projects.
    entries = subprocess.check_output(
        ["git", "ls-tree", "-rz", rev, "--", "Cargo.toml", "Cargo.lock", "src", "tests"],
        cwd=engine,
    )
    blobs = {}
    for record in entries.rstrip(b"\0").split(b"\0"):
        header, path = record.decode("utf-8").split("\t", 1)
        mode, kind, oid = header.split()
        if (mode != "100644" or kind != "blob" or
                (path not in ("Cargo.lock", "Cargo.toml") and not path.endswith(".rs"))):
            raise ValueError(f"Review unexpected source entry: {path}")
        blobs[path] = oid
    objects = subprocess.check_output(
        ["git", "cat-file", "--batch"], cwd=engine,
        input="".join(oid + "\n" for oid in blobs.values()).encode("ascii"),
    )
    stream = io.BytesIO(objects)
    files = {}
    for path, oid in blobs.items():
        actual, kind, size = stream.readline().decode().split()
        data = stream.read(int(size))
        if actual != oid or kind != "blob" or len(data) != int(size) or stream.read(1) != b"\n":
            raise ValueError(f"Unexpected git object: {path}")
        files[path] = data
    package = tomllib.loads(files["Cargo.toml"].decode())["package"]
    if package["license"] != "MPL-2.0" or "src/lib.rs" not in files:
        raise ValueError("Review the changed engine before packaging")
    files["LICENSE"] = (APP / "LICENSE").read_bytes().replace(b"\r\n", b"\n")
    files["BUILD.txt"] = (
        f"libmanor-history {rev}\nMPL-2.0 (see LICENSE)\n\n"
        "Build the library with stable Rust on Windows x64 (MSVC).\n"
        "Run cargo build --locked --lib from this directory.\n"
        "Tests require Git. Run cargo test --locked --lib.\n"
        "This source package contains the engine only. The desktop integration\n"
        "and the Git runtime sources are separate release components.\n"
    ).encode("utf-8")
    return rev, files


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("engine", type=Path)
    args = parser.parse_args()
    rev, files = pinned_sources(args.engine)
    dest = args.engine / "target/release-review" / f"libmanor-history-{rev}.zip"
    dest.parent.mkdir(exist_ok=True, parents=True)
    buffer = io.BytesIO()
    with ZipFile(buffer, "w") as archive:
        for name in sorted(files):
            entry = ZipInfo(name)
            entry.create_system = 3
            archive.writestr(entry, files[name], compress_type=ZIP_DEFLATED)
    data = buffer.getvalue()
    if not dest.exists():
        with dest.open("xb") as out:
            out.write(data)
    if dest.read_bytes() != data:
        raise ValueError(f"Existing archive differs, review separately: {dest}")
    print("Local review only", dest, len(files), hashlib.sha256(data).hexdigest())


if __name__ == "__main__":
    main()
