// scripts/check_unity_bridge.py で一時プロジェクトの同じアセンブリにだけ加える。
using System;
using System.Linq;
using UnityEditor;
using UnityEngine;

namespace VRCLibMan.Editor
{
    public static class BridgeTests
    {
        static int checks;

        static void Check(bool ok, string test)
        {
            if (!ok) throw new Exception("Bridge test failed: " + test);
            checks++;
        }

        public static void Run()
        {
            var request = Guid.NewGuid().ToString("N");
            var operation = Guid.NewGuid().ToString("N");
            var inspect = new InspectReply
            {
                importProtocol = Bridge.ImportProtocol,
                requestId = request,
                operationId = operation,
                packages = new[] { new InspectPackage
                {
                    name = "a\"null.unitypackage", size = 12, action = "proceed", reason = "",
                    level = "info", coverage = "complete", avScan = "disabled",
                    findings = Array.Empty<InspectFinding>()
                } },
            };
            var loose = new PackageItem { loose = true, entry = "tex.png" };
            var pack = new PackageItem { entry = "a.unitypackage" };
            Check(LibraryWindow.ExpectedPackages(new[] { loose, loose }) == 1, "loose bundle");
            Check(LibraryWindow.ExpectedPackages(new[] { pack, pack }) == 2, "archive selection");
            Check(LibraryWindow.ExpectedPackages(new[] { new PackageItem { entry = "" } }) == 1, "single package");
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 2), "missing package");
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 0), "unexpected package");
            var json = JsonUtility.ToJson(inspect);
            Check(LibraryWindow.ValidateInspectReply(Bridge.ReadInspectReply(json), request, 1), "inspect");
            var invalid = json.Replace("\"findings\":[]", "\"findings\":null");
            Check(!LibraryWindow.ValidateInspectReply(Bridge.ReadInspectReply(invalid), request, 1), "null findings JSON");
            invalid = json.Replace("\"findings\":[]", "\"unused\":[]");
            Check(!LibraryWindow.ValidateInspectReply(Bridge.ReadInspectReply(invalid), request, 1), "absent findings JSON");
            Check(!LibraryWindow.ValidateInspectReply(inspect, operation, 1), "request mismatch");
            inspect.importProtocol--;
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "old protocol");
            inspect.importProtocol++;
            var item = inspect.packages[0];
            item.level = "unknown";
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "unknown level");
            item.level = "high";
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "high cannot proceed");
            item.level = "notice";
            item.coverage = "unknown";
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "unknown coverage");
            item.coverage = "partial";
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "partial cannot proceed");
            item.coverage = "complete";
            item.avScan = "unknown";
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "unknown scan");
            foreach (var scan in new[] { "disabled", "unsupported", "noTargets", "clean", "notDetected" })
            {
                item.avScan = scan;
                Check(LibraryWindow.ValidateInspectReply(inspect, request, 1), scan);
            }
            foreach (var scan in new[] { "partial", "unavailable", "review", "detected", "blocked" })
            {
                item.avScan = scan;
                item.action = "proceed";
                Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), scan + " cannot proceed");
                item.action = "review";
                Check(LibraryWindow.ValidateInspectReply(inspect, request, 1) == (scan != "detected" && scan != "blocked"), scan + " review");
                item.action = "stop";
                Check(LibraryWindow.ValidateInspectReply(inspect, request, 1), scan + " stop");
            }
            item.avScan = "disabled";
            item.action = "unknown";
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "unknown action");
            item.action = "proceed";
            item.findings = null;
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "missing findings");
            var finding = new InspectFinding { kind = "dll", label = "DLL", count = 1, paths = new[] { "A" }, review = true };
            item.findings = new[] { finding };
            item.action = "review";
            finding.kind = "editor_script";
            Check(!LibraryWindow.CanAutoPrepare(inspect), "old app prompts");
            inspect.skipReview = true;
            Check(LibraryWindow.CanAutoPrepare(Bridge.ReadInspectReply(JsonUtility.ToJson(inspect))), "interactive skip");
            item.coverage = "partial";
            Check(!LibraryWindow.CanAutoPrepare(inspect), "partial always prompts");
            item.coverage = "complete";
            item.level = "high";
            Check(!LibraryWindow.CanAutoPrepare(inspect), "high always prompts");
            item.level = "notice";
            item.avScan = "unavailable";
            Check(!LibraryWindow.CanAutoPrepare(inspect), "missing provider prompts");
            item.avScan = "disabled";
            item.action = "stop";
            Check(!LibraryWindow.CanAutoPrepare(inspect), "never skip stop");
            item.action = "proceed";
            inspect.skipReview = false;
            finding.kind = "dll";
            Check(!InspectView.EditorGroup(finding), "DLL initially visible");
            Check(InspectView.EditorGroup(new InspectFinding { review = true, kind = "build_callback" }), "build group");
            Check(!InspectView.EditorGroup(new InspectFinding { review = true, kind = "unknown" }), "unknown initially visible");
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "inconsistent finding");
            item.action = "review";
            Check(LibraryWindow.ValidateInspectReply(inspect, request, 1), "review");
            Check(LibraryWindow.ValidateInspectReply(Bridge.ReadInspectReply(JsonUtility.ToJson(inspect)), request, 1), "review JSON");
            item.action = "stop";
            item.coverage = "partial";
            item.level = "high";
            Check(LibraryWindow.ValidateInspectReply(inspect, request, 1), "stop preserves findings");
            finding.paths = null;
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "missing paths");
            var view = new InspectView(new[] {
                new InspectPackage { action = "proceed", level = "info", coverage = "complete" },
                new InspectPackage { action = "review", level = "notice", coverage = "complete" },
                new InspectPackage { action = "stop", level = "high", coverage = "partial" },
                new InspectPackage { action = "review", level = "high", coverage = "complete" },
                new InspectPackage { action = "review", level = "notice", coverage = "partial" },
            });
            Check(view.DisplayOrder.SequenceEqual(new[] { 2, 3, 4, 1, 0 }), "risk display order");
            Check(view.SelectedIndices().SequenceEqual(new[] { 0, 1, 4 }), "high and stop initially off");
            view.SetSelected(view.DisplayOrder[0], true);
            view.SetSelected(view.DisplayOrder[1], true);
            view.SetSelected(view.DisplayOrder[3], false);
            Check(view.SelectedIndices().SequenceEqual(new[] { 0, 3, 4 }), "original selection indices");
            var prepared = new PreparedItem { name = "a.unitypackage", path = "a.unitypackage", size = 12, sha256 = new string('a', 64) };
            var reply = new PrepareReply { importProtocol = Bridge.ImportProtocol, operationId = operation, packages = new[] { prepared } };
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            Check(!LibraryWindow.ValidatePrepareReply(reply, operation, 1), "missing expiry");
            reply.expiresAtMs = now - 1;
            Check(!LibraryWindow.ValidatePrepareReply(reply, operation, 1), "expired prepare");
            Check(!ImportQueue.Enqueue(reply.packages, reply.expiresAtMs), "reject expired queue");
            reply.expiresAtMs = now + 16 * 60 * 1000;
            Check(!LibraryWindow.ValidatePrepareReply(reply, operation, 1), "unbounded expiry");
            reply.expiresAtMs = now + 60 * 1000;
            Check(LibraryWindow.ValidatePrepareReply(reply, operation, 1), "prepare");
            Check(!LibraryWindow.ValidatePrepareReply(reply, operation, 2), "count mismatch");
            Check(!LibraryWindow.ValidatePrepareReply(reply, request, 1), "operation mismatch");
            prepared.sha256 = "";
            Check(!LibraryWindow.ValidatePrepareReply(reply, operation, 1), "missing hash");
            Check(!ImportQueue.Enqueue(reply.packages, reply.expiresAtMs), "reject queue without hash");

            const string queue = "VRCLibMan.ImportQueue";
            var saved = "{\"paths\":[\"abc\"],\"names\":[\"sample\"],\"sha256s\":[\"" + new string('a', 64) +
                "\"],\"index\":0,\"expiresAtMs\":" + reply.expiresAtMs + ",\"expiresAtTicks\":" +
                (System.Diagnostics.Stopwatch.GetTimestamp() + 60 * System.Diagnostics.Stopwatch.Frequency) + "}";
            SessionState.SetString(queue, saved);
            Check(ImportQueue.Active(out _, out _, out _), "valid restored queue");
            SessionState.SetString(queue, saved.Replace(reply.expiresAtMs.ToString(), (now - 1).ToString()));
            Check(!ImportQueue.Active(out _, out _, out _), "expired restored queue");
            SessionState.SetString(queue, saved.Substring(0, saved.LastIndexOf(':') + 1) + "0}");
            Check(!ImportQueue.Active(out _, out _, out _), "expired monotonic deadline");
            SessionState.SetString(queue, "{}");
            Check(!ImportQueue.Active(out _, out _, out _), "invalid queue");
            Check(SessionState.GetString(queue, "") == "{}", "OnGUI read preserves state");
            SessionState.EraseString(queue);
            Debug.Log("VRCLibMan bridge checks passed: " + checks + " (Unity " + Application.unityVersion + ")");
        }
    }
}
