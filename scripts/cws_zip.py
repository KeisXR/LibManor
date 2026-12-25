"""Build only the reviewed Chrome package. Python 3.10+, standard library."""
import hashlib
import json
import re
import stat
import sys
from pathlib import Path
from zipfile import ZipFile, ZipInfo

FILES = set("""
LICENSE manifest.json icons/icon-16.png icons/icon-32.png icons/icon-48.png icons/icon-128.png
auto-register.js background.js companion.js content.js download-route.js extract.js library.js
offscreen.html offscreen.js options.html options.js orders-page.js pagecards.js popup.css popup.html
popup.js purchase-extract.js request-policy.js secure-storage.js shared.js sidepanel.css sidepanel.html sidepanel.js
ui.css ui.js walker.js
""".split())
PERMISSIONS = "scripting downloads storage alarms offscreen sidePanel contextMenus".split()
BOOTH = "https://*.booth.pm/*"
ORDERS = ["https://checkout.booth.pm/orders/*", "https://accounts.booth.pm/orders*"]
DESCRIPTION = "BOOTHの商品情報・購入情報を、同じPCのLibManorへ送ります。パスワードやCookieはアプリへ渡しません。"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def validate(files, version):
    require(files.keys() == FILES, f"Unexpected file set: {files.keys() ^ FILES}")
    manifest = json.loads(files["manifest.json"])
    require(manifest.keys() == set("manifest_version name version minimum_chrome_version description icons permissions host_permissions background action side_panel options_ui content_scripts".split()), "Unexpected manifest fields")
    require(manifest["manifest_version"] == 3 and manifest["version"] == version, "Wrong version")
    require(manifest["name"] == manifest["action"]["default_title"] == "LibManor"
            and manifest["description"] == DESCRIPTION, "Wrong branding")
    require(manifest["permissions"] == PERMISSIONS and
            manifest["host_permissions"] == [BOOTH, "http://127.0.0.1:17321/*"], "Unexpected permissions")
    require(manifest["content_scripts"] == [
        dict(matches=[BOOTH], js=["extract.js", "companion.js", "content.js"], run_at="document_idle"),
        dict(matches=ORDERS, js=["auto-register.js", "purchase-extract.js", "orders-page.js"], run_at="document_idle"),
    ], "Unexpected content scripts")
    require(manifest["background"] == {"service_worker": "background.js"}
            and manifest["action"]["default_popup"] == "popup.html"
            and manifest["side_panel"]["default_path"] == "sidepanel.html"
            and manifest["options_ui"]["page"] == "options.html", "Unexpected entry point")
    require(b'importScripts("secure-storage.js"' in files["background.js"], "Missing worker storage protection")
    for page in ("popup", "options", "sidepanel"):
        html = files[page + ".html"]
        require(0 <= html.find(b'<script src="secure-storage.js"></script>') <
                html.find(f'<script src="{page}.js"></script>'.encode()), "Missing storage protection in " + page)
    for size in (16, 32, 48, 128):
        name = f"icons/icon-{size}.png"
        require(manifest["icons"][str(size)] == name, name)
        if size < 128:
            require(manifest["action"]["default_icon"][str(size)] == name, name)
        data = files[name]
        require(data.startswith(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
                and data[16:24] == size.to_bytes(4, "big") * 2, name)
    for name, data in files.items():
        require(data, name)
        if name.endswith(".png"):
            continue
        text = data.decode("utf-8")
        require(not re.search(r"libmanor-preview://|-----BEGIN [\w ]*PRIVATE KEY|gh[pousr]_[\w]{24,}|github_pat_|Bearer [a-zA-Z0-9_-]{16,}|[A-Za-z]:[\\/]Users[\\/]", text), f"Review sensitive content in {name}")
        if name.endswith(".js"):
            require(not re.search(r"\b(?:eval|Function|import)\s*\(|importScripts\([^)]*https?:", text), name)
            for ref in re.findall(r"""["']([\w./-]+\.(?:js|html|css|png))["']""", text):
                require(ref in FILES, ref)
        if name.endswith((".html", ".css")):
            for ref in re.findall(r"""(?:\b(?:src|href)=|url\()["']?([^"')\s]+)""", text):
                require(ref in FILES or ref.startswith(("#", "data:image/")), ref)


def unpack(archive, dest, version):
    with ZipFile(archive) as z:
        require(len(z.infolist()) == len(FILES) and set(z.namelist()) == FILES, "Invalid ZIP entries")
        require(all(stat.S_ISREG(i.external_attr >> 16) for i in z.infolist()), "Non-regular entry")
        dest.mkdir()
        z.extractall(dest)
    files = {name: (dest / name).read_bytes() for name in sorted(FILES)}
    validate(files, version)
    return files


def build(stage, version, output):
    require(re.fullmatch(r"(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}", version)
            and all(int(n) <= 65535 for n in version.split(".")), "Invalid version")
    files = {}
    for path in sorted(stage.rglob("*")):
        require(not path.is_symlink(), "Unexpected link")
        if path.is_dir():
            continue
        data = path.read_bytes()
        files[path.relative_to(stage).as_posix()] = data if path.suffix == ".png" else data.replace(b"\r\n", b"\n")
    validate(files, version)
    archive = stage.parent / f"LibManor-{version}-chrome.zip"
    # Fixed dates, permissions and uncompressed bytes also reproduce across zlib versions.
    with ZipFile(archive, "x") as z:
        for name, data in sorted(files.items()):
            entry = ZipInfo(name)
            entry.create_system = 3
            entry.external_attr = (stat.S_IFREG | 0o644) << 16
            z.writestr(entry, data)
    require(unpack(archive, stage.parent / "verified", version) == files, "Round trip failed")
    report = dict(file=archive.name, version=version, count=len(files), bytes=archive.stat().st_size,
                  sha256=hashlib.sha256(archive.read_bytes()).hexdigest(), files=sorted(files))
    archive.replace(output / archive.name)
    (output / "icon-128.png").write_bytes(files["icons/icon-128.png"])
    (output / (archive.stem + ".json")).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(report["file"], report["count"], "files", report["bytes"], "bytes", report["sha256"])


if __name__ == "__main__":
    build(Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]))
