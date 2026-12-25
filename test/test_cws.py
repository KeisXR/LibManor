import json
import tempfile
import unittest
from pathlib import Path
from subprocess import run
from zipfile import ZipFile

from scripts.cws_zip import unpack, validate
from scripts.cws_submit import fingerprint, read_package


class ChromePackage(unittest.TestCase):
    def test_submission(self):
        version = json.loads(Path("package.json").read_bytes())["version"]
        source = Path("extension/manifest.json").read_bytes()
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            command = ["node", "--input-type=module", "-e",
                       "import {buildCws} from './scripts/build-cws.mjs'; buildCws(process.argv[1]);", work]
            run(command, check=True)
            archive, = root.glob("*.zip")
            description = (root / "description-ja.txt").read_text(encoding="utf-8")
            self.assertGreaterEqual(len(description.strip()), 25)
            self.assertNotIn("## ", description)
            first = archive.read_bytes()
            run(command, check=True)
            self.assertEqual(first, archive.read_bytes())
            self.assertEqual(source, Path("extension/manifest.json").read_bytes())
            files = unpack(archive, root / "check", version)
            self.assertEqual((root / "icon-128.png").read_bytes(), files["icons/icon-128.png"])
            m = json.loads(files["manifest.json"])
            actual, value = read_package(archive, version)
            self.assertEqual(actual, version)
            other = "1.0.0" if version != "1.0.0" else "1.0.1"
            version_only = {**files, "manifest.json": json.dumps({**m, "version": other}).encode()}
            self.assertEqual(fingerprint(version_only), (other, value))
            self.assertNotEqual(fingerprint({**version_only, "popup.js": files["popup.js"] + b"\n"})[1], value)
            self.assertEqual(first, archive.read_bytes())
            self.assertNotIn("key", m)
            self.assertIn("key", json.loads(source))
            for bad in [{"key": "unexpected"}, {"permissions": ["tabs"]},
                        {"host_permissions": ["<all_urls>"]}, {"name": "VRCLibMan"},
                        {"version": "0.1.0"}, {"content_scripts": []}]:
                with self.subTest(bad=bad), self.assertRaises(ValueError):
                    validate({**files, "manifest.json": json.dumps({**m, **bad}).encode()}, version)
            for name, data in [("icons/icon-128.png", files["icons/icon-16.png"]),
                               ("sidepanel.html", files["sidepanel.html"].replace(b"secure-storage.js", b"shared.js")),
                               ("options.html", b'<script src="https://example.org/x.js"></script>'),
                               ("background.js", b'importScripts("missing.js");'),
                               ("shared.js", b'const api = "libmanor-preview://import"'),
                               (".env", b"unexpected")]:
                with self.subTest(name=name), self.assertRaises(ValueError):
                    validate({**files, name: data}, version)
            with ZipFile(archive, "a") as z:
                z.writestr("../escape", b"unexpected")
            with self.assertRaises(ValueError):
                unpack(archive, root / "bad", version)
            self.assertFalse((root / "escape").exists())
