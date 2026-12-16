"""Compile the bundled Unity extension and run bridge checks in a disposable Unity project.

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

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = "app.vrclibman.unity"


@contextlib.contextmanager
def temporary_project():
    temp = tempfile.TemporaryDirectory(prefix="vrclibman-bridge-")
    try:
        yield Path(temp.name)
    finally:
        # On Windows Unity's package manager can still hold its working directory after Editor exits.
        for attempt in range(21):
            try:
                temp.cleanup()
                break
            except PermissionError:
                if attempt == 20:
                    raise
                time.sleep(0.25)


def check(editor):
    with temporary_project() as root:
        project = root / "Project"
        package = project / "Packages" / PACKAGE
        shutil.copytree(ROOT / "src-tauri/unity-package" / PACKAGE, package)
        # Compile the test alongside the internal editor types, only in this throwaway copy.
        shutil.copyfile(ROOT / "test/unity/BridgeTests.cs", package / "Editor/BridgeTests.cs")
        (project / "Assets").mkdir()
        (project / "ProjectSettings").mkdir()
        (project / "ProjectSettings/ProjectVersion.txt").write_text("m_EditorVersion: 2022.3.22f1\n")
        modules = {"com.unity.modules." + name: "1.0.0" for name in ("imageconversion", "imgui", "jsonserialize")}
        (project / "Packages/manifest.json").write_text(json.dumps({"dependencies": modules}))
        log = root / "Editor.log"
        result = subprocess.run(
            [editor, "-batchmode", "-nographics", "-quit", "-projectPath", project,
             "-executeMethod", "VRCLibMan.Editor.BridgeTests.Run", "-logFile", log],
            env={**os.environ, "VRCLIBMAN_IDENTIFIER": "app.vrclibman.bridge.test"},
            timeout=240,
        )
        lines = log.read_text(encoding="utf-8", errors="replace").splitlines() if log.exists() else []
        passed = [line for line in lines if line.startswith("VRCLibMan bridge checks passed")]
        if result.returncode or not passed:
            for line in lines:
                if any(word in line.lower() for word in ("error", "exception", "failed")):
                    print(line)
            raise SystemExit(f"Unity bridge checks failed (exit {result.returncode})")
        print(passed[-1])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("editor", type=Path, help="Unity 2022.3 executable")
    check(parser.parse_args().editor.resolve(strict=True))
