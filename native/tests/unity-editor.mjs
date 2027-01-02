// Optional, local-only second half of the isolated Unity bridge test.
// Compile the staged UPM package in the exact editor using a throwaway project.
// Only the port and token file location differ from the shipped Bridge.cs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, basename, dirname, isAbsolute } from "node:path";

export async function unityEditor(call, root, executable) {
  assert.ok(isAbsolute(executable) && basename(executable).toLowerCase() === "unity.exe");
  const version = basename(dirname(dirname(executable)));
  assert.match(version, /^\d+\.\d+\.\d+f\d+$/, "Supply the editor in a versioned Unity Hub folder");
  const project = join(root, "EditorProbe");
  for (const child of ["Assets", "Packages", "ProjectSettings"]) {
    await mkdir(join(project, child), { recursive: true });
  }
  await writeFile(join(project, "ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: " + version + "\n");
  // Use a real Unity-imported mesh whose GUID is in the test package index.
  // The unsaved hierarchy in the probe must discover this reference itself.
  await writeFile(join(project, "Assets/Outfit.obj"),
    "o Outfit\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  await writeFile(join(project, "Assets/Outfit.obj.meta"),
    "fileFormatVersion: 2\nguid: b2111111111111111111111111111111\nModelImporter:\n  userData: \n");
  const modules = ["animation", "assetbundle", "audio", "cloth", "director", "imageconversion",
    "imgui", "jsonserialize", "particlesystem", "physics", "screencapture", "ui", "uielements", "video"];
  const dependencies = Object.fromEntries(modules.map(m => ["com.unity.modules." + m, "1.0.0"]));
  await writeFile(join(project, "Packages/manifest.json"), JSON.stringify({ dependencies }));
  const { projects } = await call("projectAdd", { path: project });
  const id = projects.find(p => p.name === "EditorProbe").id;
  await call("editorInstall", { id, confirmed:true });
  const status = await call("editorStatus");
  const trial = join(root, "trial", "uno-live");
  const pkg = join(trial, "unity-package", "app.vrclibman.unity");
  assert.equal(join(status.folder), pkg);
  assert.ok(Number.isInteger(status.port) && status.port > 0 && status.port !== 17321);
  const bridge = join(pkg, "Editor", "Bridge.cs");
  const original = await readFile(bridge, "utf8");
  const lookup = 'Path.Combine(root, "app.libmanor.uno.trial", "uno-live", "unity-token")';
  assert.equal(original.split(lookup).length, 2);
  assert.equal(original.split("http://127.0.0.1:17321/unity/").length, 2);
  const code = original.replace(lookup, 'Path.Combine(Environment.GetEnvironmentVariable("LM_TEST_ROOT"), "unity-token")')
    .replaceAll("127.0.0.1:17321", "127.0.0.1:" + status.port);
  assert.ok(!code.includes("app.libmanor.uno.trial"));
  await writeFile(bridge, code);
  await writeFile(join(pkg, "Editor", "TrialProbe.cs"), probe, { flag: "wx" });
  const log = join(root, "unity-probe.log");
  const child = spawn(executable, ["-batchmode", "-nographics", "-quit", "-projectPath", project,
    "-executeMethod", "VRCLibMan.Editor.TrialProbe.Run", "-logFile", log],
    { windowsHide:true, stdio:"ignore", env:{ ...process.env, LM_TEST_ROOT:trial }, timeout:180000 });
  const [exit] = await once(child, "exit");
  const lines = await readFile(log, "utf8");
  if (exit !== 0 || !lines.includes("LM_EDITOR_PROBE_OK")) {
    // Never print Unity's account details, logs, request bodies, or local paths.
    const errors = lines.split(/\r?\n/).filter(l => /error CS\d+|LM_PROBE_ERROR|^Aborting batchmode/.test(l));
    throw Error("Editor fixture failed (" + exit + "). " + errors.slice(0,5).map(line =>
      line.replace(/^.*?(error CS\d+)/, "$1").slice(0,150)).join("\n"));
  }
  const { drafts, route } = await call("editorDrafts", { takeRoute:true });
  assert.equal(route, "#/projects/" + id);
  const draft = drafts.find(d => d.projectId === id);
  assert.ok(draft && draft.items.some(item => item.boothId === "7331411"));
  const saved = await call("editorCreate", { selection: { id:draft.id, name:"EditorProbe",
    boothIds:["7331411"], toolKinds:[], avatarId:null } });
  assert.deepEqual((await call("load")).sets.find(s => s.id === saved.id).ids, ["7331411"]);
  console.log("Unity " + version + ": compilation, handshake, search, project route, unsaved mesh to saved set OK");
}

const probe = String.raw`
using System;
using System.IO;
using System.Linq;
using System.Threading;
using UnityEditor;
using UnityEngine;
namespace VRCLibMan.Editor
{
    public static class TrialProbe
    {
        public static void Run()
        {
            string step = "project";
            try
            {
                var project = Directory.GetParent(Application.dataPath).FullName;
                Bridge.Post("project", JsonUtility.ToJson(new ProjectRequest { project = project }));
                step = "search";
                var query = new SearchRequest { project = project, query = "7331411", kind = "", category = "", genre = "", avatar = "" };
                var results = JsonUtility.FromJson<SearchReply>(Bridge.Post("search", JsonUtility.ToJson(query)));
                if (!Array.Exists(results.items, item => item.boothId == "7331411")) throw new InvalidOperationException();
                step = "open";
                Bridge.Post("open", JsonUtility.ToJson(new OpenRequest { project = project }));
                step = "mesh";
                var mesh = AssetDatabase.LoadAllAssetsAtPath("Assets/Outfit.obj").OfType<Mesh>().First();
                var root = new GameObject("EditorProbe", typeof(Animator));
                var child = new GameObject("Outfit", typeof(MeshFilter), typeof(MeshRenderer));
                child.transform.SetParent(root.transform, false);
                child.GetComponent<MeshFilter>().sharedMesh = mesh;
                step = "collector";
                if (AvatarSetCollector.ResolveRoot(child) != root) throw new InvalidOperationException();
                var collector = new AvatarSetCollector(root);
                foreach (var _ in collector.Collect()) { }
                if (!collector.References.Any(r => r.kind == "mesh" && r.state == "active"))
                    throw new InvalidOperationException();
                step = "avatar-set";
                AvatarSetTransfer.Send(project, root.name, collector.References, collector.Tools,
                    CancellationToken.None, Bridge.Post, (current, total) => { });
                UnityEngine.Object.DestroyImmediate(root);
                Debug.Log("LM_EDITOR_PROBE_OK");
            }
            catch (Exception e)
            {
                throw new InvalidOperationException("LM_PROBE_ERROR " + step + " " + e.GetType().Name);
            }
        }
    }
}
`;
