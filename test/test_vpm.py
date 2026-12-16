import hashlib
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

from scripts import build_vpm as vpm


class VpmTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dest = Path(tmp.name)
        self.version = vpm.read_json(vpm.ROOT / "package.json")["version"]
        self.archive = self.dest / f"app.vrclibman.unity-{self.version}.zip"
        self.listing = self.dest / "vpm.json"
        vpm.build(self.dest)

    def test_zip_and_listing_match_bundled_package(self):
        listing = vpm.read_json(self.listing)
        releases = "https://github.com/KeisXR/VRCLibMan/releases"
        self.assertEqual(listing["url"], f"{releases}/latest/download/vpm.json")
        versions = listing["packages"]["app.vrclibman.unity"]["versions"]
        self.assertEqual(list(versions), [self.version])
        manifest = versions[self.version]
        data = self.archive.read_bytes()
        self.assertEqual(manifest.pop("zipSHA256"), hashlib.sha256(data).hexdigest())
        self.assertEqual(manifest["url"], f"{releases}/download/v{self.version}/{self.archive.name}")
        self.assertEqual(manifest["unity"], "2022.3")
        self.assertTrue(manifest["author"]["email"])
        with ZipFile(self.archive) as package:
            self.assertIsNone(package.testzip())
            self.assertEqual(json.loads(package.read("package.json")), manifest)
            del manifest["url"]
            self.assertEqual(manifest, vpm.read_json(vpm.SOURCE / "package.json"))
            for name in ("LICENSE", "THIRD_PARTY_NOTICES.md"):
                self.assertEqual(package.read(name), (vpm.ROOT / name).read_bytes())
            self.assertIn(b"\nTextScriptImporter:\n  externalObjects: {}", package.read("THIRD_PARTY_NOTICES.md.meta"))
            self.assertIn("Editor/VRCLibMan.Editor.asmdef", package.namelist())
            self.assertIn("Editor/LibraryWindow.cs", package.namelist())
            for path in vpm.SOURCE.rglob("*"):
                if path.is_file() and path.name != "package.json":
                    self.assertEqual(package.read(path.relative_to(vpm.SOURCE).as_posix()), path.read_bytes())
            guids = set()
            for name in [*package.namelist(), "Editor"]:
                if not name.endswith(".meta"):
                    meta = package.read(name + ".meta").decode()
                    guid = next(line[6:] for line in meta.splitlines() if line.startswith("guid: "))
                    self.assertRegex(guid, "^[a-f0-9]{32}$")
                    self.assertNotIn(guid, guids)
                    guids.add(guid)
        vpm.build(self.dest)
        self.assertEqual(data, self.archive.read_bytes())

    def test_incomplete_or_unexpected_files_do_not_ship(self):
        source = shutil.copytree(vpm.SOURCE, self.dest / "source")
        with patch.object(vpm, "SOURCE", source):
            (source / "Editor" / "notes.txt").write_text("local", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "配布対象外"):
                vpm.build(self.dest)
            (source / "Editor" / "notes.txt").unlink()
            (source / "Editor" / "Bridge.cs.meta").unlink()
            with self.assertRaises(FileNotFoundError):
                vpm.build(self.dest)

    def test_existing_versions_survive_an_update(self):
        listing = vpm.read_json(self.listing)
        versions = listing["packages"][vpm.PACKAGE]["versions"]
        old = versions.pop(self.version)
        old.update(version="0.9.9", url=vpm.download_url("0.9.9"), zipSHA256="b" * 64)
        versions["0.9.9"] = old
        self.listing.write_text(json.dumps(listing), encoding="utf-8")
        vpm.build(self.dest, self.listing)
        updated = vpm.read_json(self.listing)["packages"][vpm.PACKAGE]["versions"]
        self.assertEqual(list(updated), [self.version, "0.9.9"])
        self.assertEqual(updated["0.9.9"], old)

    def test_rejects_republishing_or_untrusted_history(self):
        with self.assertRaisesRegex(ValueError, "公開済み"):
            vpm.build(self.dest, self.listing)
        listing = vpm.read_json(self.listing)
        manifest = listing["packages"][vpm.PACKAGE]["versions"][self.version]
        for key, value in [("url", "https://example.invalid/package.zip"), ("zipSHA256", "")]:
            with self.subTest(key=key):
                original = manifest[key]
                manifest[key] = value
                self.listing.write_text(json.dumps(listing), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "不正な項目"):
                    vpm.build(self.dest, self.listing)
                manifest[key] = original
