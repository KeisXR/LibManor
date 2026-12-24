"""Prepare and verify the Windows Git runtime and matching MSYS2 sources."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import tempfile
import urllib.request
import zipfile

TARGET = Path(__file__).resolve().parents[2] / "dist-artifacts/history"
RUNTIME = TARGET / "runtime"
OUTPUT = TARGET / "LibManor-git-sources.zip"
DISTRIBUTION_SHA256 = "7ce95c71ddeab626c5447b1637a1f4941d762a3a85476b5b09cd9d1dc62fada3"
GIT = Path("C:/Program Files/Git")
KEY = TARGET / "source-keyring/keyring.gpg"
KEY_URL = ("https://raw.githubusercontent.com/msys2/MSYS2-keyring/"
           "d3ca882336e9c7ee6d2d81d03d732d5aa87406aa/msys2.gpg")
SIGNER = "5F944B027F7FE2091985AA2EFA11531AA0AA7F57"
REPO = "https://repo.msys2.org/mingw/"
PACKAGES = [
    ("git", "git", "2.54.0.1-1", "git.exe"),
    ("libiconv", "libiconv", "1.19-1", "libiconv-2.dll"),
    ("gettext-runtime", "gettext", "1.0-1", "libintl-8.dll"),
    ("pcre2", "pcre2", "10.47-1", "libpcre2-8-0.dll"),
    ("zlib", "zlib", "1.3.2-2", "zlib1.dll"),
    ("libwinpthread", "winpthreads", "14.0.0.r14.g4761eabdd-1", "libwinpthread-1.dll"),
]
README = """LibManor Windows x64 / MSYS2 MINGW64 Git runtime

This archive accompanies only the six runtime files listed in manifest.json.
Compare their SHA-256 digests before using it. It does not describe other
builds of Git for Windows, even if their version strings match.

Each directory contains an unmodified MSYS2 source archive and its detached
signature, the build recipe from that archive, and the binary package's
.BUILDINFO and detached signature. Binary package URLs are in manifest.json.
Obtain the MSYS2 keyring independently and verify the package signatures
with gpgv --keyring ./keyring.gpg FILE.sig FILE. Check the signing fingerprint
against manifest.json. Compare the recipe hash with pkgbuild_sha256sum.

To rebuild, use a clean MSYS2 MINGW64 build environment. Consult .BUILDINFO
for installed package versions and build options. Extract each .src.tar.zst
with tar -xf, enter the extracted package directory, review PKGBUILD and
its patches, install the required build dependencies and upstream signing
keys, and run makepkg-mingw -s in that directory. The Git and winpthreads
source archives include Git repositories. Build tools, dependencies and
signature keys may require network access. Select the listed runtime file
from mingw64/bin in each resulting package. A bit-for-bit rebuild has not
been tested. License texts are included under licenses/.
"""


def digest(path):
    with path.open("rb") as data:
        return hashlib.file_digest(data, "sha256").hexdigest()


def check(condition, message):
    if not condition:
        raise ValueError(message)


def fetch(url, path):
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=path.parent) as folder:
            temp = Path(folder) / "download"
            with urllib.request.urlopen(url, timeout=120) as response, temp.open("xb") as out:
                shutil.copyfileobj(response, out, 1024 * 1024)
            temp.rename(path)


def prepare_key():
    armored = KEY.with_name("msys2.gpg")
    fetch(KEY_URL, armored)
    check(digest(armored) == "812888b88f6424bab5718993eac7f7672dc20f2c31680da80ca5f604c8e998ef",
          "Unexpected MSYS2 keyring")
    if not KEY.exists():
        subprocess.run([GIT / "usr/bin/gpg.exe", "--batch", "--dearmor",
                        "-o", KEY.as_posix(), armored.as_posix()], check=True)
    check(digest(KEY) == "01d12d36bc5057a6e656376f49d137df41621b9f50b62c7f218527fd61468937",
          "Unexpected binary keyring")


def package(name, source):
    url = REPO + ("sources/" if source else "mingw64/") + name
    path = TARGET / ("sources" if source else "binaries") / name
    sig = path.with_name(name + ".sig")
    fetch(url, path)
    fetch(url + ".sig", sig)
    status = subprocess.check_output([GIT / "usr/bin/gpgv.exe", "--keyring",
                                     "./" + KEY.relative_to(TARGET).as_posix(), "--status-fd", "1",
                                     sig.relative_to(TARGET).as_posix(), path.relative_to(TARGET).as_posix()], cwd=TARGET)
    check(b"[GNUPG:] VALIDSIG " + SIGNER.encode() + b" " in status, name)
    return path, sig, {"url": url, "sha256": digest(path)}


def member(path, name):
    return subprocess.check_output(["tar", "-xOf", path, name])


def put(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        check(path.read_bytes() == data, f"Different contents at {path}")
    else:
        with path.open("xb") as out:
            out.write(data)


def prepare():
    prepare_key()
    manifest = {"signer": SIGNER, "keyring": KEY_URL, "files": {}}
    license_file = GIT / "LICENSE.txt"
    check(digest(license_file) == "5b2198d1645f767585e8a88ac0499b04472164c0d2da22e75ecf97ef443ab32e",
          "Unexpected Git license")
    files = {"README.txt": README.encode(), "licenses/git/LICENSE.txt": license_file.read_bytes()}
    put(RUNTIME / "LICENSE.txt", license_file.read_bytes())
    for pkg, base, version, filename in PACKAGES:
        name = "mingw-w64-x86_64-" + pkg
        directory = "mingw-w64-" + base
        binary, bsig, b = package(f"{name}-{version}-any.pkg.tar.zst", False)
        source, ssig, s = package(f"{directory}-{version}.src.tar.zst", True)
        build = member(binary, ".BUILDINFO")
        info = dict(line.split(" = ", 1) for line in build.decode().splitlines() if " = " in line)
        recipe = member(source, directory + "/PKGBUILD")
        recipe_hash = hashlib.sha256(recipe).hexdigest()
        check((info["pkgname"], info["pkgbase"], info["pkgver"], info["pkgbuild_sha256sum"])
              == (name, directory, version, recipe_hash), f"Package mismatch for {name}")
        for path in (source, ssig, bsig):
            files[f"{pkg}/{path.name}"] = path
        files[pkg + "/.BUILDINFO"] = build
        files[pkg + "/PKGBUILD"] = recipe
        runtime = "mingw64/bin/" + filename
        if filename == "git.exe":
            link = subprocess.check_output(["tar", "-tvf", binary, runtime])
            runtime = "mingw64/bin/git-receive-pack.exe"
            check(link.rstrip().endswith(b"git.exe link to " + runtime.encode()), "Git hardlink")
        data = member(binary, runtime)
        check(data, filename)
        put(RUNTIME / "mingw64/bin" / filename, data)
        manifest["files"][filename] = {"binary": b, "source": s, "recipeSha256": recipe_hash,
                                      "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)}
        for entry in subprocess.check_output(["tar", "-tf", binary]).decode().splitlines():
            if not entry.startswith("mingw64/share/licenses/") or entry.endswith("/"):
                continue
            check(".." not in PurePosixPath(entry).parts and ":" not in entry and "\\" not in entry,
                  entry)
            notice = member(binary, entry)
            check(notice, entry)
            put(RUNTIME / entry, notice)
            files[entry.removeprefix("mingw64/share/")] = notice
    files["manifest.json"] = (json.dumps(manifest, indent=2) + "\n").encode()
    return files


def build_archive():
    files = prepare()
    with tempfile.TemporaryDirectory(dir=TARGET) as folder:
        temp = Path(folder) / OUTPUT.name
        with zipfile.ZipFile(temp, "x") as archive:
            for name, content in sorted(files.items()):
                with archive.open(zipfile.ZipInfo(name), "w") as out:
                    if isinstance(content, Path):
                        with content.open("rb") as data:
                            shutil.copyfileobj(data, out, 1024 * 1024)
                    else:
                        out.write(content)
        with zipfile.ZipFile(temp) as archive:
            check(archive.testzip() is None, "Archive CRC failure")
        check(digest(temp) == DISTRIBUTION_SHA256, "Unexpected distribution source archive")
        temp.replace(OUTPUT)


def verify(archive, runtime):
    check(digest(archive) == DISTRIBUTION_SHA256, "Unexpected distribution source archive")
    with zipfile.ZipFile(archive) as src:
        files = json.loads(src.read("manifest.json"))["files"]
        check(len(files) == 6, "Incomplete Git package set")
        for name, entry in files.items():
            check(digest(runtime / name) == entry["sha256"], f"Runtime mismatch: {name}")
        for name in src.namelist():
            if name.startswith("licenses/"):
                rel = "licenses/Git-GPLv2.txt" if name == "licenses/git/LICENSE.txt" else name
                check((runtime / rel).read_bytes() == src.read(name), f"Notice mismatch: {name}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--verify", type=Path)
    action.add_argument("--prepare", action="store_true")
    args = parser.parse_args()
    if args.prepare:
        build_archive()
    else:
        verify(OUTPUT, args.verify)
    print(digest(OUTPUT), OUTPUT)
