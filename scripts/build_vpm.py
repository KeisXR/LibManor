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
DEFAULT_REPOSITORY = "KeisXR/VRCLibMan"
REPOSITORIES = (DEFAULT_REPOSITORY, "KeisXR/LibManor")
DEFAULT_PRODUCT = "VRCLibMan"
PRODUCTS = (DEFAULT_PRODUCT, "LibManor")


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def validate_repository(repository):
    if repository not in REPOSITORIES:
        raise ValueError(f"VPM のリポジトリが不正です（{repository}）")
    return repository


def validate_product(product):
    if product not in PRODUCTS:
        raise ValueError(f"VPM の製品名が不正です（{product}）")
    return product


def releases_url(repository=DEFAULT_REPOSITORY):
    validate_repository(repository)
    return f"https://github.com/{repository}/releases"


def listing_url(repository=DEFAULT_REPOSITORY):
    return f"{releases_url(repository)}/latest/download/vpm.json"


VALID_LISTING_URLS = frozenset(listing_url(repository) for repository in REPOSITORIES)


def version_key(version):
    if not isinstance(version, str) or not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version):
        raise ValueError(f"VPM の版が不正です（{version}）")
    return tuple(map(int, version.split(".")))


def download_url(version, repository=DEFAULT_REPOSITORY):
    return f"{releases_url(repository)}/download/v{version}/{PACKAGE}-{version}.zip"


def previous_versions(listing):
    if not isinstance(listing, dict):
        raise ValueError("VRCLibMan / LibManor の VPM 一覧を指定してください")
    packages = listing.get("packages")
    if (
        listing.get("id") != REPO_ID
        or listing.get("url") not in VALID_LISTING_URLS
        or not isinstance(packages, dict)
        or set(packages) != {PACKAGE}
    ):
        raise ValueError("VRCLibMan / LibManor の VPM 一覧を指定してください")
    package = packages[PACKAGE]
    versions = package.get("versions") if isinstance(package, dict) else None
    if not isinstance(versions, dict) or not versions:
        raise ValueError("前回の VPM 一覧に版がありません")
    for version, manifest in versions.items():
        version_key(version)
        valid_urls = {download_url(version, repository) for repository in REPOSITORIES}
        if (
            not isinstance(manifest, dict)
            or manifest.get("name") != PACKAGE
            or manifest.get("version") != version
            or manifest.get("url") not in valid_urls
            or not isinstance(manifest.get("zipSHA256"), str)
            or not re.fullmatch("[0-9a-f]{64}", manifest["zipSHA256"])
        ):
            raise ValueError(f"前回の VPM 一覧に不正な項目があります（{version}）")
    return versions


def package_files(source=None):
    source_dir = SOURCE if source is None else Path(source)
    if not source_dir.is_dir():
        raise FileNotFoundError(source_dir)
    source_root = source_dir.resolve()
    files = {"LICENSE": (ROOT / "LICENSE").read_bytes()}
    # Only ship editor code and its Unity metadata.
    for path in source_dir.rglob("*"):
        if path.is_symlink() or not path.resolve().is_relative_to(source_root):
            raise ValueError(f"リンクは配布できません（{path.name}）")
        name = path.relative_to(source_dir).as_posix()
        # stage-unity includes LICENSE alongside LICENSE.meta in the desktop
        # package. Keep the repository license as the single source of truth.
        if name == "LICENSE":
            if not path.is_file() or path.read_bytes() != files["LICENSE"]:
                raise ValueError("Unity 拡張の LICENSE が本体と一致しません")
            continue
        if name == "Editor" or name.endswith(".meta"):
            continue
        if name != "package.json" and not re.fullmatch(r"Editor/[A-Za-z0-9_.-]+\.(cs|asmdef)", name):
            raise ValueError(f"配布対象外のファイルです（{name}）")
        files[name] = path.read_bytes()
    if "package.json" not in files:
        raise FileNotFoundError(source_dir / "package.json")
    for name in [*files, "Editor"]:
        meta = name + ".meta"
        files[meta] = (source_dir / meta).read_bytes()
    # The desktop bundle carries this notice outside the Unity package.
    files["THIRD_PARTY_NOTICES.md"] = (ROOT / "THIRD_PARTY_NOTICES.md").read_bytes()
    files["THIRD_PARTY_NOTICES.md.meta"] = (
        b"fileFormatVersion: 2\nguid: d74b4e8efb6840cf87f7f53b29071299\n"
        b"TextScriptImporter:\n  externalObjects: {}\n  userData:\n  assetBundleName:\n  assetBundleVariant:\n"
    )
    return files


def build(destination, previous=None, repository=DEFAULT_REPOSITORY, product=DEFAULT_PRODUCT, source=None):
    validate_repository(repository)
    validate_product(product)
    if repository != f"KeisXR/{product}":
        raise ValueError("VPM の製品名と配布先リポジトリが一致しません")
    files = package_files(source)
    manifest = json.loads(files["package.json"])
    version = manifest["version"]
    if manifest["name"] != PACKAGE or version != read_json(ROOT / "package.json")["version"]:
        raise ValueError("Unity 拡張の名前または版がアプリと一致しません")
    if manifest.get("displayName") != product:
        raise ValueError(f"Unity 拡張の表示名が製品名と一致しません（{manifest.get('displayName')} != {product}）")
    marker = f'internal const string ProductName = "{product}";'.encode()
    if files["Editor/Bridge.cs"].count(marker) != 1:
        raise ValueError("Unity エディタのメニュー名が製品名と一致しません")
    current = version_key(version)
    versions = previous_versions(read_json(previous)) if previous else {}
    if any(version_key(old) >= current for old in versions):
        raise ValueError("公開済みの VPM パッケージより新しい版を指定してください")

    manifest["url"] = download_url(version, repository)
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
        "name": product,
        "id": REPO_ID,
        "url": listing_url(repository),
        "author": manifest["author"]["name"],
        "packages": {PACKAGE: {"versions": {version: manifest, **versions}}},
    }
    (destination / "vpm.json").write_text(json.dumps(listing, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return archive, manifest["zipSHA256"]


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dest", type=Path, default=ROOT / "dist-artifacts" / "vpm")
    parser.add_argument("--previous", type=Path, help="Previous published vpm.json")
    parser.add_argument(
        "--repository",
        choices=REPOSITORIES,
        default=DEFAULT_REPOSITORY,
        help="GitHub repository (owner/name) for new release and listing URLs",
    )
    parser.add_argument(
        "--product",
        choices=PRODUCTS,
        default=DEFAULT_PRODUCT,
        help="Product display name for the VPM listing and package.json check",
    )
    parser.add_argument(
        "--source",
        type=Path,
        default=None,
        help="Directory containing package.json (defaults to bundled Unity package)",
    )
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    archive, digest = build(
        args.dest,
        args.previous,
        repository=args.repository,
        product=args.product,
        source=args.source,
    )
    print(archive, digest)


if __name__ == "__main__":
    main()
