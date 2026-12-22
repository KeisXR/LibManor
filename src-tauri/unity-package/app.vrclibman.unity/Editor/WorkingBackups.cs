using System;
using System.Collections.Generic;
using System.Text;
using System.Threading.Tasks;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.SceneManagement;

namespace VRCLibMan.Editor
{
    // Unity's import batches include creations, regular saves, moves and deletions.
    // Startup reimports alone are not a reason to back up an unchanged project.
    internal sealed class WorkingBackupAssetChanges : AssetPostprocessor
    {
        static void OnPostprocessAllAssets(string[] imported, string[] deleted, string[] moved,
            string[] movedFrom, bool didDomainReload)
        {
            if (didDomainReload || EditorApplication.isPlayingOrWillChangePlaymode) return;
            foreach (var paths in new[] { imported, deleted, moved, movedFrom })
                foreach (var path in paths)
                    if (HistoryCoordinator.IsHistoryAsset(path))
                    {
                        WorkingBackups.DiskChanged();
                        return;
                    }
        }
    }

    [InitializeOnLoad]
    internal static class WorkingBackups
    {
        const string Prefix = "VRCLibMan.History.Working.";
        const string LastTime = Prefix + "LastTime";
        const string DiskVersion = Prefix + "Disk";
        const string Recorded = Prefix + "Recorded";
        const string RecordedTracking = Prefix + "Tracking";
        static double nextSample, stableSince, retryAfter;
        static string candidate;
        static int sceneVersion;
        static bool warned;
        static Task<HistoryStatusResult> pending;

        static WorkingBackups()
        {
            ObjectChangeEvents.changesPublished += OnObjectChanges;
        }

        static void OnObjectChanges(ref ObjectChangeEventStream changes)
        {
            if (changes.length > 0) sceneVersion++;
        }

        internal static void DiskChanged()
        {
            SessionState.SetInt(DiskVersion, SessionState.GetInt(DiskVersion, 0) + 1);
        }

        // Poll only dirty bits/counters. Expensive serialization waits for idle + tracking confirmation.
        internal static string Fingerprint()
        {
            var items = new List<string>();
            foreach (var mat in Resources.FindObjectsOfTypeAll<Material>())
            {
                if (!mat || !EditorUtility.IsDirty(mat) || !EditorUtility.IsPersistent(mat)) continue;
                var path = AssetDatabase.GetAssetPath(mat);
                if (!HistoryCoordinator.IsHistoryAsset(path)) continue;
                items.Add(path + ":" + EditorUtility.GetDirtyCount(mat));
            }
            for (var i = 0; i < SceneManager.sceneCount; ++i)
            {
                var scene = SceneManager.GetSceneAt(i);
                if (scene.IsValid() && scene.isDirty) items.Add(scene.path + ":" + sceneVersion);
            }
            if (HistoryCoordinator.DirtyPrefabStage())
                items.Add(PrefabStageUtility.GetCurrentPrefabStage().assetPath + ":" + sceneVersion);
            var disk = SessionState.GetInt(DiskVersion, 0);
            if (disk != 0) items.Add("saved:" + disk);
            if (items.Count == 0) return null;
            items.Sort(StringComparer.Ordinal);
            return MaterialSnapshots.Digest(Encoding.UTF8.GetBytes(string.Join("\n", items)));
        }

        internal static bool Ready(double now, double since, double previous)
        {
            return now - since >= 30 && now - previous >= 300;
        }

        internal static void Remember(string key, string tracking)
        {
            SessionState.SetString(Recorded, key ?? "");
            SessionState.SetString(RecordedTracking, tracking);
            warned = false;
        }

        internal static void Tick()
        {
            var now = EditorApplication.timeSinceStartup;
            if (now < nextSample || EditorApplication.isPlayingOrWillChangePlaymode ||
                EditorApplication.isCompiling || EditorApplication.isUpdating) return;
            nextSample = now + 3;
            if (now < retryAfter || !Bridge.HasToken() || ImportQueue.Active(out _, out _, out _)) return;

            var key = Fingerprint();
            if (key != candidate)
            {
                candidate = key;
                stableSince = now;
                pending = null;
            }
            if (key == null)
            {
                SessionState.EraseString(Recorded);
                warned = false;
                return;
            }
            if (!Ready(now, stableSince, SessionState.GetFloat(LastTime, -300))) return;
            if (pending == null)
            {
                pending = HistoryCoordinator.QueryStatusAsync();
                return;
            }
            if (!pending.IsCompleted) return;
            var task = pending;
            pending = null;
            retryAfter = now + 30;
            if (task.IsCanceled || task.IsFaulted) return;
            var status = task.Result;
            if (status.Kind != HistoryStatusKind.Active || !status.SupportsWorkingBackups ||
                (SessionState.GetString(Recorded, "") == key &&
                 SessionState.GetString(RecordedTracking, "") == status.TrackingId)) return;
            HistoryCoordinator.TryStartCoordinatedCapture("working_backup", (ok, _, message) =>
            {
                if (ok) Debug.Log(Bridge.ProductName + ": " + message);
                else if (!warned)
                {
                    warned = true;
                    Debug.LogWarning(Bridge.ProductName + ": 作業中のバックアップを確認できません。" + message);
                }
            }, status);
        }

        internal static void Started()
        {
            // Keep the throttle even across assembly reloads and lost publish acknowledgments.
            SessionState.SetFloat(LastTime, (float)EditorApplication.timeSinceStartup);
        }
    }
}
