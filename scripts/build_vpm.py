"""Build the Unity editor ZIP and VPM listing from the bundled package."""

import argparse
import hashlib
import json
import re
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = "app.vrclibman.unity"
SOURCE = ROOT / "src-tauri" / "unity-package" / PACKAGE
REPO_ID = "app.vrclibman.vpm"
RELEASES = "https://github.com/KeisXR/VRCLibMan/releases"
LISTING_URL = f"{RELEASES}/latest/download/vpm.json"


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def version_key(version):
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version):
        raise ValueError(f"VPM の版が不正です（{version}）")
    return tuple(map(int, version.split(".")))


def download_url(version):
    return f"{RELEASES}/download/v{version}/{PACKAGE}-{version}.zip"


def previous_versions(listing):
    if listing["id"] != REPO_ID or listing["url"] != LISTING_URL or set(listing["packages"]) != {PACKAGE}:
        raise ValueError("VRCLibMan の VPM 一覧を指定してください")
    versions = listing["packages"][PACKAGE]["versions"]
    if not versions:
        raise ValueError("前回の VPM 一覧に版がありません")
    for version, manifest in versions.items():
        if (
            manifest["name"] != PACKAGE
            or manifest["version"] != version
            or manifest["url"] != download_url(version)
            or not re.fullmatch("[0-9a-f]{64}", manifest["zipSHA256"])
        ):
            raise ValueError(f"前回の VPM 一覧に不正な項目があります（{version}）")
    return versions


def package_files():
    files = {"LICENSE": (ROOT / "LICENSE").read_bytes()}
    # Only ship editor code and its Unity metadata.
    for path in SOURCE.rglob("*"):
        if path.is_symlink() or not path.resolve().is_relative_to(SOURCE.resolve()):
            raise ValueError(f"リンクは配布できません（{path.name}）")
        name = path.relative_to(SOURCE).as_posix()
        if name == "Editor" or name.endswith(".meta"):
            continue
        if name != "package.json" and not re.fullmatch(r"Editor/[A-Za-z0-9_.-]+\.(cs|asmdef)", name):
            raise ValueError(f"配布対象外のファイルです（{name}）")
        files[name] = path.read_bytes()
    for name in [*files, "Editor"]:
        meta = name + ".meta"
        files[meta] = (SOURCE / meta).read_bytes()
    # The desktop bundle carries this notice outside the Unity package.
    files["THIRD_PARTY_NOTICES.md"] = (ROOT / "THIRD_PARTY_NOTICES.md").read_bytes()
    files["THIRD_PARTY_NOTICES.md.meta"] = (
        b"fileFormatVersion: 2\nguid: d74b4e8efb6840cf87f7f53b29071299\n"
        b"TextScriptImporter:\n  externalObjects: {}\n  userData:\n  assetBundleName:\n  assetBundleVariant:\n"
    )
    return files


def build(destination, previous=None):
    files = package_files()
    manifest = json.loads(files["package.json"])
    version = manifest["version"]
    if manifest["name"] != PACKAGE or version != read_json(ROOT / "package.json")["version"]:
        raise ValueError("Unity 拡張の名前または版がアプリと一致しません")
    current = version_key(version)
    versions = previous_versions(read_json(previous)) if previous else {}
    if any(version_key(old) >= current for old in versions):
        raise ValueError("公開済みの VPM パッケージより新しい版を指定してください")

    manifest["url"] = download_url(version)
    files["package.json"] = json.dumps(manifest, ensure_ascii=False, indent=2).encode() + b"\n"
    destination.mkdir(parents=True, exist_ok=True)
    archive = destination / f"{PACKAGE}-{version}.zip"
    with ZipFile(archive, "w") as zip_file:
        for name, data in sorted(files.items()):
            # Fixed timestamps keep a repeated build of the same input byte-identical.
            entry = ZipInfo(name)
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            zip_file.writestr(entry, data, compress_type=ZIP_DEFLATED)

    manifest["zipSHA256"] = hashlib.sha256(archive.read_bytes()).hexdigest()
    listing = {
        "name": "VRCLibMan",
        "id": REPO_ID,
        "url": LISTING_URL,
        "author": manifest["author"]["name"],
        "packages": {PACKAGE: {"versions": {version: manifest, **versions}}},
    }
    (destination / "vpm.json").write_text(json.dumps(listing, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return archive, manifest["zipSHA256"]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dest", type=Path, default=ROOT / "dist-artifacts" / "vpm")
    parser.add_argument("--previous", type=Path, help="Previous published vpm.json")
    args = parser.parse_args()
    archive, digest = build(args.dest, args.previous)
    print(archive, digest)
