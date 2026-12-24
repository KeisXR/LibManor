using System;
using System.IO;
using System.Linq;
using UnityEditor.SceneManagement;
using UnityEngine;
using VRCLibMan.Editor;

// Batch test only. Copy into the embedded extension in a disposable project.
public static class HistoryReleaseProbe
{
    public static void Run()
    {
        if (!Application.isBatchMode || Environment.GetEnvironmentVariable("VRCLIBMAN_IDENTIFIER") != "local.history.probe")
            throw new InvalidOperationException("Use the isolated batch test profile");
        var output = Environment.GetEnvironmentVariable("HISTORY_PROBE_OUTPUT");
        var scene = EditorSceneManager.OpenScene(Environment.GetEnvironmentVariable("HISTORY_PROBE_SCENE"));
        var avatar = scene.GetRootGameObjects().SelectMany(o => o.GetComponentsInChildren<Animator>(true))
            .Select(a => a.gameObject).First(o => o.activeInHierarchy && VisualHistoryCapture.IsHumanoidAvatar(o));
        var roots = scene.GetRootGameObjects().Select(o => o.GetInstanceID()).ToArray();
        if (scene.isDirty) throw new Exception("Dirty scene before capture");
        var result = VisualHistoryCapture.Capture(avatar, new VisualCaptureOptions {
            avatarId = "av_release", requestedEvalMode = "saved_assets"
        });
        if (!result.Succeeded || result.evalMode != "saved_assets" || scene.isDirty ||
            result.materialSnapshot == null || result.materialSnapshot.materials.Count == 0 ||
            !roots.SequenceEqual(scene.GetRootGameObjects().Select(o => o.GetInstanceID())))
            throw new Exception("Capture or scene preservation failed: " + result.error);
        File.WriteAllBytes(Path.Combine(output, "full.png"), result.fullBodyPng);
        File.WriteAllBytes(Path.Combine(output, "face.png"), result.faceCloseupPng);
        File.WriteAllText(Path.Combine(output, "materials.json"), JsonUtility.ToJson(result.materialSnapshot));
        Debug.Log($"HISTORY_PROBE PASS mode={result.evalMode} dirty={scene.isDirty} materials={result.materialSnapshot.materials.Count} ms={result.captureDurationMs}");
    }
}
