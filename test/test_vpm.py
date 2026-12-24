import hashlib
import json
import shutil
import subprocess
import sys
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

    def test_standard_staged_unity_package_matches_vpm(self):
        subprocess.run([
            "node", "--input-type=module", "-e",
            'import { stageUnity } from "./scripts/stage-unity.mjs"; '
            'stageUnity("libmanor", process.argv[1]);',
            str(self.dest),
        ], cwd=vpm.ROOT, check=True)
        source = self.dest / "libmanor-unity" / vpm.PACKAGE
        archive, digest = vpm.build(
            self.dest, repository="KeisXR/LibManor", product="LibManor", source=source
        )
        self.assertEqual(digest, hashlib.sha256(archive.read_bytes()).hexdigest())
        with ZipFile(archive) as package:
            self.assertEqual(package.namelist().count("LICENSE"), 1)
            self.assertEqual(package.read("LICENSE"), (source / "LICENSE").read_bytes())
            for script in source.rglob("*.cs"):
                self.assertEqual(package.read(script.relative_to(source).as_posix()), script.read_bytes())
            for name in ("HistoryCoordinator", "VisualHistoryCapture", "VisualHistorySync", "VisualHistorySnapshot"):
                self.assertIn(f"Editor/{name}.cs", package.namelist())
        (source / "LICENSE").write_text("wrong license", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "LICENSE"):
            vpm.package_files(source)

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

    def _copy_source(self, name, **manifest_updates):
        source = shutil.copytree(vpm.SOURCE, self.dest / name)
        if manifest_updates:
            package_json = source / "package.json"
            manifest = vpm.read_json(package_json)
            manifest.update(manifest_updates)
            package_json.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return source

    def _make_mixed_previous_listing(self, listing_repository):
        listing = vpm.read_json(self.listing)
        listing["url"] = vpm.listing_url(listing_repository)
        listing["name"] = "LibManor" if listing_repository == "KeisXR/LibManor" else "VRCLibMan"
        template = listing["packages"][vpm.PACKAGE]["versions"].pop(self.version)
        old_vrclibman = {
            **template,
            "displayName": "VRCLibMan",
            "version": "0.9.8",
            "url": vpm.download_url("0.9.8", "KeisXR/VRCLibMan"),
            "zipSHA256": "a" * 64,
        }
        old_libmanor = {
            **template,
            "displayName": "LibManor",
            "version": "0.9.9",
            "url": vpm.download_url("0.9.9", "KeisXR/LibManor"),
            "zipSHA256": "b" * 64,
        }
        listing["packages"][vpm.PACKAGE]["versions"] = {
            "0.9.9": old_libmanor,
            "0.9.8": old_vrclibman,
        }
        return listing, old_vrclibman, old_libmanor

    def test_libmanor_cli_inherits_previous_listing_and_mixed_history(self):
        libmanor_source = self._copy_source(
            "libmanor-source",
            displayName="LibManor",
            author={
                **vpm.read_json(vpm.SOURCE / "package.json")["author"],
                "name": "LibManor",
                "url": "https://github.com/KeisXR/LibManor",
            },
        )
        bridge = libmanor_source / "Editor" / "Bridge.cs"
        bridge.write_text(bridge.read_text(encoding="utf-8").replace(
            'ProductName = "VRCLibMan"', 'ProductName = "LibManor"'
        ), encoding="utf-8")
        for previous_repo in ("KeisXR/VRCLibMan", "KeisXR/LibManor"):
            with self.subTest(previous_repo=previous_repo):
                previous_data, old_vrclibman, old_libmanor = self._make_mixed_previous_listing(previous_repo)
                previous_path = self.dest / f"previous-{previous_repo.split('/')[1]}.json"
                previous_path.write_text(json.dumps(previous_data, ensure_ascii=False, indent=2), encoding="utf-8")
                out_dir = self.dest / f"out-{previous_repo.split('/')[1]}"

                result = subprocess.run(
                    [
                        sys.executable,
                        "-B",
                        str(vpm.ROOT / "scripts" / "build_vpm.py"),
                        "--dest",
                        str(out_dir),
                        "--previous",
                        str(previous_path),
                        "--repository",
                        "KeisXR/LibManor",
                        "--product",
                        "LibManor",
                        "--source",
                        str(libmanor_source),
                    ],
                    capture_output=True,
                    text=True,
                    check=True,
                )

                archive = out_dir / f"app.vrclibman.unity-{self.version}.zip"
                expected_sha = hashlib.sha256(archive.read_bytes()).hexdigest()
                self.assertEqual(result.stdout.strip(), f"{archive} {expected_sha}")

                updated = vpm.read_json(out_dir / "vpm.json")
                self.assertEqual(updated["name"], "LibManor")
                self.assertEqual(updated["id"], "app.vrclibman.vpm")
                self.assertEqual(
                    updated["url"],
                    "https://github.com/KeisXR/LibManor/releases/latest/download/vpm.json",
                )
                self.assertEqual(updated["author"], "LibManor")
                self.assertEqual(set(updated["packages"]), {"app.vrclibman.unity"})

                versions = updated["packages"]["app.vrclibman.unity"]["versions"]
                self.assertEqual(list(versions), [self.version, "0.9.9", "0.9.8"])
                self.assertEqual(versions["0.9.9"], old_libmanor)
                self.assertEqual(versions["0.9.8"], old_vrclibman)

                current = versions[self.version]
                expected_url = (
                    f"https://github.com/KeisXR/LibManor/releases/download/v{self.version}/"
                    f"app.vrclibman.unity-{self.version}.zip"
                )
                self.assertEqual(current["name"], "app.vrclibman.unity")
                self.assertEqual(current["displayName"], "LibManor")
                self.assertEqual(current["url"], expected_url)
                self.assertEqual(current["zipSHA256"], expected_sha)
                with ZipFile(archive) as package:
                    packaged = json.loads(package.read("package.json"))
                    self.assertEqual(packaged["name"], "app.vrclibman.unity")
                    self.assertEqual(packaged["displayName"], "LibManor")
                    self.assertEqual(packaged["url"], expected_url)
                    self.assertNotIn("zipSHA256", packaged)

    def test_cli_defaults_to_vrclibman(self):
        out_dir = self.dest / "out-default"
        subprocess.run(
            [
                sys.executable,
                "-B",
                str(vpm.ROOT / "scripts" / "build_vpm.py"),
                "--dest",
                str(out_dir),
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        listing = vpm.read_json(out_dir / "vpm.json")
        self.assertEqual(listing["name"], "VRCLibMan")
        self.assertEqual(listing["id"], "app.vrclibman.vpm")
        self.assertEqual(listing["url"], "https://github.com/KeisXR/VRCLibMan/releases/latest/download/vpm.json")
        manifest = listing["packages"]["app.vrclibman.unity"]["versions"][self.version]
        self.assertEqual(
            manifest["url"],
            f"https://github.com/KeisXR/VRCLibMan/releases/download/v{self.version}/"
            f"app.vrclibman.unity-{self.version}.zip",
        )

    def test_rejects_invalid_repository_urls_in_previous_listing(self):
        invalid_listing_urls = [
            "http://github.com/KeisXR/VRCLibMan/releases/latest/download/vpm.json",
            "https://github.com/KeisXR/OtherRepo/releases/latest/download/vpm.json",
            "https://github.com/OtherOwner/LibManor/releases/latest/download/vpm.json",
            "https://github.com/keisxr/libmanor/releases/latest/download/vpm.json",
            "https://github.com/KeisXR/LibManor/releases/latest/download/vpm.json?x=1",
            "https://github.com/KeisXR/LibManor/releases/latest/download/vpm.json/",
            "https://github.com.evil.invalid/KeisXR/LibManor/releases/latest/download/vpm.json",
            "https://github.com/KeisXR/LibManor/releases/download/v0.9.9/vpm.json",
        ]
        for bad_url in invalid_listing_urls:
            with self.subTest(listing_url=bad_url):
                listing, _, _ = self._make_mixed_previous_listing("KeisXR/VRCLibMan")
                listing["url"] = bad_url
                path = self.dest / "bad-listing-url.json"
                path.write_text(json.dumps(listing), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "VPM 一覧"):
                    vpm.build(self.dest / "out-bad", path)

        invalid_zip_urls = [
            "http://github.com/KeisXR/LibManor/releases/download/v0.9.9/app.vrclibman.unity-0.9.9.zip",
            "https://github.com/OtherOwner/LibManor/releases/download/v0.9.9/app.vrclibman.unity-0.9.9.zip",
            "https://github.com/KeisXR/OtherRepo/releases/download/v0.9.9/app.vrclibman.unity-0.9.9.zip",
            "https://github.com/keisxr/LibManor/releases/download/v0.9.9/app.vrclibman.unity-0.9.9.zip",
            "https://github.com/KeisXR/LibManor/releases/download/v0.9.8/app.vrclibman.unity-0.9.9.zip",
            "https://github.com/KeisXR/LibManor/releases/download/v0.9.9/app.libmanor.unity-0.9.9.zip",
            "https://github.com/KeisXR/LibManor/releases/download/v0.9.9/app.vrclibman.unity-0.9.9.zip?dl=1",
            "https://github.com.evil.invalid/KeisXR/LibManor/releases/download/v0.9.9/app.vrclibman.unity-0.9.9.zip",
        ]
        for bad_url in invalid_zip_urls:
            with self.subTest(zip_url=bad_url):
                listing, _, _ = self._make_mixed_previous_listing("KeisXR/LibManor")
                listing["packages"][vpm.PACKAGE]["versions"]["0.9.9"]["url"] = bad_url
                path = self.dest / "bad-zip-url.json"
                path.write_text(json.dumps(listing), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "不正な項目"):
                    vpm.build(self.dest / "out-bad", path)

        with self.subTest(repo_id="app.libmanor.vpm"):
            listing, _, _ = self._make_mixed_previous_listing("KeisXR/LibManor")
            listing["id"] = "app.libmanor.vpm"
            path = self.dest / "bad-repo-id.json"
            path.write_text(json.dumps(listing), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "VPM 一覧"):
                vpm.build(self.dest / "out-bad", path)

        with self.subTest(package_id="app.libmanor.unity"):
            listing, _, _ = self._make_mixed_previous_listing("KeisXR/LibManor")
            listing["packages"] = {"app.libmanor.unity": listing["packages"].pop(vpm.PACKAGE)}
            path = self.dest / "bad-package-id.json"
            path.write_text(json.dumps(listing), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "VPM 一覧"):
                vpm.build(self.dest / "out-bad", path)

    def test_validates_product_display_name_and_cli_options(self):
        with self.assertRaisesRegex(ValueError, "表示名"):
            vpm.build(self.dest / "out-mismatch-1", repository="KeisXR/LibManor", product="LibManor")

        libmanor_source = self._copy_source("mismatch-source", displayName="LibManor")
        with self.assertRaisesRegex(ValueError, "表示名"):
            vpm.build(self.dest / "out-mismatch-2", source=libmanor_source)

        with self.assertRaisesRegex(ValueError, "メニュー名"):
            vpm.build(self.dest / "wrong-menu", repository="KeisXR/LibManor",
                      product="LibManor", source=libmanor_source)
        with self.assertRaisesRegex(ValueError, "配布先"):
            vpm.build(self.dest / "wrong-repo", repository="KeisXR/LibManor")

        with self.assertRaisesRegex(ValueError, "リポジトリが不正"):
            vpm.build(self.dest / "out-bad-repo", repository="KeisXR/Other")

        with self.assertRaisesRegex(ValueError, "製品名が不正"):
            vpm.build(self.dest / "out-bad-product", product="Other")

        for flag, value in (("--repository", "KeisXR/Other"), ("--product", "Other")):
            with self.subTest(flag=flag, value=value):
                result = subprocess.run(
                    [
                        sys.executable,
                        "-B",
                        str(vpm.ROOT / "scripts" / "build_vpm.py"),
                        "--dest",
                        str(self.dest / "out-cli-invalid"),
                        flag,
                        value,
                    ],
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(result.returncode, 2)
