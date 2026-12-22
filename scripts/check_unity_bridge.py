"""Compile the VPM ZIP and run bridge checks in a disposable Unity project.

python -B scripts/check_unity_bridge.py "C:/Program Files/Unity/Hub/Editor/2022.3.22f1/Editor/Unity.exe"
"""

import argparse
import contextlib
import json
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
from zipfile import ZipFile

import build_vpm

SCRIPT_FIXTURES = (
    (1, "c" * 32),
    (2, "d" * 32),
    (3, "1" * 32),
    (4, "2" * 32),
)
AFTER_RELOAD_STAMP = "e" * 32
CORRUPT_STAMP = "f" * 32


@contextlib.contextmanager
def temporary_project():
    # TemporaryDirectory.cleanup can retry a locked directory recursively on
    # Windows until RecursionError. Retry the generated directory explicitly.
    temp = Path(tempfile.mkdtemp(prefix="vrclibman-bridge-")).resolve()
    if temp.parent != Path(tempfile.gettempdir()).resolve() or not temp.name.startswith("vrclibman-bridge-"):
        raise RuntimeError("Unexpected Unity test directory")
    try:
        yield temp
    finally:
        # On Windows Unity's package manager can still hold its working directory after Editor exits.
        for attempt in range(21):
            try:
                shutil.rmtree(temp)
                break
            except OSError as exc:
                if not temp.exists():
                    break
                if attempt == 20 or getattr(exc, "winerror", None) not in (5, 32, 145):
                    raise
                time.sleep(0.25)


def write_fixture_sources(project):
    """Write disposable, side-effect-free test assets for Unity's ExportPackage pass."""
    for index, _ in SCRIPT_FIXTURES:
        source = (
            "namespace VRCLibMan.BridgeTestFixture\n"
            "{\n"
            f"    public static class ImportedScriptFixture{index}\n"
            "    {\n"
            f"        public const int Version = {index};\n"
            "    }\n"
            "}\n"
        )
        (project / f"Assets/VRCLibManScriptFixture{index}.cs").write_text(source, encoding="utf-8")
    (project / "Assets/VRCLibManAfterReload.txt").write_text("VRCLibMan after reload fixture\n", encoding="utf-8")
    # Deliberately malformed archive to trigger Unity's real importPackageFailed callback.
    (project / f"VRCLibMan-{CORRUPT_STAMP}-CorruptFixture.unitypackage").write_bytes(
        b"not-a-valid-unitypackage-archive\n"
    )


def remove_fixture_sources(project):
    """Remove exported fixture sources from Assets/ so the test run imports them fresh."""
    names = [f"VRCLibManScriptFixture{index}.cs" for index, _ in SCRIPT_FIXTURES]
    names.append("VRCLibManAfterReload.txt")
    for name in names:
        for suffix in ("", ".meta"):
            path = project / "Assets" / (name + suffix)
            if path.exists():
                path.unlink()


def prepare_project(root):
    project = root / "VRCLibManQueueCheck"
    package = project / "Packages" / build_vpm.PACKAGE
    archive, _ = build_vpm.build(root)
    with ZipFile(archive) as built:
        built.extractall(package)
    # Compile the test alongside the internal editor types, only in this throwaway copy.
    tests = build_vpm.ROOT / "test/unity"
    for source in ("BridgeTests.cs", "AvatarSetTests.cs", "AvatarPortraitTests.cs"):
        shutil.copyfile(tests / source, package / "Editor" / source)
    (project / "Assets").mkdir()
    # Serialized stand-ins for optional avatar packages. No dependencies on the user's project.
    shutil.copytree(tests / "AvatarFixtures", project / "Assets/AvatarFixtures")
    shutil.copytree(tests / "PortraitFixtures", project / "Assets/PortraitFixtures")
    (project / "ProjectSettings").mkdir()
    (project / "ProjectSettings/ProjectVersion.txt").write_text("m_EditorVersion: 2022.3.22f1\n")
    modules = {"com.unity.modules." + name: "1.0.0" for name in ("animation", "imageconversion", "imgui", "jsonserialize")}
    (project / "Packages/manifest.json").write_text(json.dumps({"dependencies": modules}))
    (project / "Assets/VRCLibManFixture.txt").write_text("VRCLibMan import test")
    write_fixture_sources(project)
    return project


def print_failures(lines):
    for line in lines:
        if line.startswith("[BridgeTests]") or any(
            word in line.lower() for word in ("error", "exception", "failed")
        ):
            print(line)


def upgrade_to_libmanor(root, project):
    package = project / "Packages" / build_vpm.PACKAGE
    dependencies = project / "Packages/manifest.json"
    original = dependencies.read_bytes()
    metadata = {p: p.read_bytes() for p in package.rglob("*.meta")}
    subprocess.run(["node", "scripts/stage-unity.mjs", "libmanor"], cwd=build_vpm.ROOT, check=True)
    archive, _ = build_vpm.build(
        root / "upgrade", repository="KeisXR/LibManor", product="LibManor",
        source=build_vpm.ROOT / "dist-artifacts/libmanor-unity" / build_vpm.PACKAGE,
    )
    with ZipFile(archive) as built:
        built.extractall(package)
    if dependencies.read_bytes() != original or any(p.read_bytes() != data for p, data in metadata.items()):
        raise RuntimeError("Unity project dependencies or metadata changed during upgrade")


def check(editor, verbose=False, graphics=False, upgrade=False):
    with temporary_project() as root:
        project = prepare_project(root)
        env = {**os.environ, "VRCLIBMAN_IDENTIFIER": "app.vrclibman.bridge.test",
               "BRIDGE_TEST_PRODUCT": "VRCLibMan"}
        # Pass 1: let Unity itself export authentic .unitypackage fixtures (including safe C# scripts).
        export_log = root / "Export.log"
        export_result = subprocess.run(
            [editor, "-batchmode", "-nographics", "-quit", "-projectPath", project,
             "-executeMethod", "VRCLibMan.Editor.BridgeTests.ExportFixtures", "-logFile", export_log],
            env=env,
            timeout=240,
        )
        export_lines = export_log.read_text(encoding="utf-8", errors="replace").splitlines() if export_log.exists() else []
        if export_result.returncode or not any("VRCLibMan bridge fixtures exported" in line for line in export_lines):
            print_failures(export_lines)
            raise SystemExit(f"Unity fixture export failed (exit {export_result.returncode})")
        remove_fixture_sources(project)
        if upgrade:
            upgrade_to_libmanor(root, project)
            env["BRIDGE_TEST_PRODUCT"] = "LibManor"

        # Pass 2: run bridge checks including real script compilation and domain reloads.
        log = root / "Editor.log"
        result = subprocess.run(
            [editor, "-batchmode", "-nographics", "-projectPath", project,
             "-executeMethod", "VRCLibMan.Editor.BridgeTests.Run", "-logFile", log],
            env=env,
            timeout=300,
        )
        lines = log.read_text(encoding="utf-8", errors="replace").splitlines() if log.exists() else []
        passed = [line for line in lines if line.startswith("VRCLibMan bridge checks passed")]
        if verbose:
            for line in lines:
                if line.startswith("[BridgeTests]"):
                    print(line)
        if result.returncode or not passed:
            print_failures(lines)
            raise SystemExit(f"Unity bridge checks failed (exit {result.returncode})")
        print(passed[-1])

        # Isolate the rendered scene from the import/reload fixtures. CI can
        # still check identifiers, framing and scheduling without a GPU.
        photo_log = root / "Portraits.log"
        result = subprocess.run(
            [editor, "-batchmode", *([] if graphics else ["-nographics"]), "-projectPath", project,
             "-executeMethod", "VRCLibMan.Editor.AvatarPortraitTests.Run", "-logFile", photo_log],
            env=env,
            timeout=240,
        )
        lines = photo_log.read_text(encoding="utf-8", errors="replace").splitlines() if photo_log.exists() else []
        passed = [line for line in lines if line.startswith("VRCLibMan avatar portrait checks passed")]
        if result.returncode or not passed or (graphics and "graphics=True" not in passed[-1]):
            print_failures(lines)
            raise SystemExit(f"Unity portrait checks failed (exit {result.returncode})")
        print(passed[-1])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("editor", type=Path, help="Unity 2022.3 executable")
    parser.add_argument("--verbose", action="store_true", help="Print phase diagnostic logs")
    parser.add_argument("--upgrade", action="store_true", help="Switch the same project to the LibManor ZIP after export")
    parser.add_argument("--graphics", action="store_true", help="Require GPU portrait rendering and pixel checks")
    args = parser.parse_args()
    check(args.editor.resolve(strict=True), verbose=args.verbose, graphics=args.graphics, upgrade=args.upgrade)
