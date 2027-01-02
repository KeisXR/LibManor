using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Tasks;

namespace LibManor;

internal static class ProjectTransfer
{
    internal enum Status { Unknown, Waiting, Sent, AwaitImport }

    // Material archives become one package. Keep the relative paths selected
    // for that package, never the source on disk or the inspection request.
    internal sealed record MaterialLayout(string Destination, string Folder, string[] Entries)
    {
        internal static MaterialLayout? From(string path, JsonArray? entries)
        {
            static bool Relative(string value) => value.Length > 0 && !value.Contains('\\') &&
                !value.Contains(':') && !value.Split('/').Any(p => p is "" or "." or "..");
            bool archive = path.EndsWith('/');
            string relative = archive ? path[..^1] : path;
            if (!relative.StartsWith("Assets/", StringComparison.Ordinal) || !Relative(relative)) return null;
            string[] names = [];
            if (archive)
            {
                if (entries == null || entries.Count == 0) return null;
                names = new string[entries.Count];
                for (int i = 0; i < names.Length; i++)
                {
                    if (entries[i] is not JsonValue value || !value.TryGetValue<string>(out var entry) ||
                        !Relative(entry)) return null;
                    names[i] = UnityArchiveSelection.DisplayEntry(entry);
                }
            }
            return new(UnityArchiveSelection.DisplayEntry(path),
                UnityArchiveSelection.DisplayEntry(path[..(path.LastIndexOf('/') + 1)]), names);
        }
    }

    internal sealed record ScanTarget(string Project, string[] Products);

    // Keep display labels in the order of the confirmed selection. No host
    // request, operation ID or reusable launch authorization survives here.
    internal sealed record DeliveryReceipt(string Destination, string[] Acknowledged, string? Unconfirmed, string[] Unsent)
    {
        internal DateTimeOffset RecordedAt { get; init; } = DateTimeOffset.Now;
        internal string Distribution { get; init; } = "";
        // Navigation only. A new handoff must discover the editor, plan and
        // inspection again, even for the same set in this library session.
        internal string? InterruptedSetId { get; init; }
        internal bool Association { get; init; }
        internal MaterialLayout? Materials { get; init; }
        internal string DestinationId { get; private init; } = "";
        internal ScanTarget? Target { get; private init; }
        // One opaque label per attempted package, in delivery order. Nothing
        // here can be used to locate, inspect, or launch a source file.
        private string[] EntryKeys { get; init; } = [];
        internal DeliveryReceipt WithScanTarget(string project, string[] products, string[]? keys = null)
        {
            int attempted = Acknowledged.Length + (Unconfirmed == null ? 0 : 1);
            if (Association || project.Length == 0) return this;
            // An unregistered file still belongs to this project's history,
            // but must never offer a scan for a previous delivery.
            if (products.Length == 0 || attempted == 0)
                return this with { DestinationId = project, Target = null, EntryKeys = [] };
            string[] entries = keys?.Length == attempted + Unsent.Length
                ? keys.Take(attempted).Select(key => key.Length == 64 && key.All(char.IsAsciiHexDigit) ? key : "").ToArray()
                : [];
            return this with { DestinationId = project, Target = new(project, [.. products]), EntryKeys = entries };
        }

        internal string[] EntryLabels(JsonElement data)
        {
            if (!EntryKeys.Any(key => key.Length > 0)) return [];
            var scan = ProjectScan.Read(data);
            JsonElement checks = default;
            if (scan.Complete) data.TryGetProperty("deliveryChecks", out checks);
            return EntryKeys.Select(key =>
            {
                if (key.Length == 0 || checks.ValueKind != JsonValueKind.Object) return "不明";
                string result = checks.Text(key);
                return result == "sharedMatch" ? "一致するファイルあり" : scan.Label(result);
            }).ToArray();
        }
        // Only summarize acknowledged packages. A matching GUID is evidence of
        // presence in this project, never an acknowledgement of a lost send.
        internal string EntrySummary(string[] statuses)
        {
            if (Acknowledged.Length == 0 || statuses.Length < Acknowledged.Length) return "";
            var groups = statuses.Take(Acknowledged.Length).GroupBy(label => label);
            return string.Join("　", groups.Select(group => $"{group.Key} {group.Count()} 件"));
        }
        internal bool Interrupted => Unconfirmed != null || Unsent.Length > 0;
        // Two sends can share a destination, a ZIP, and even a timestamp.
        // Keep the actual selection visible before the long editor caption.
        internal string HistoryLabel(bool projectOnly)
        {
            var first = Acknowledged.FirstOrDefault() ?? Unconfirmed ?? Unsent.FirstOrDefault() ?? "";
            var status = Unconfirmed != null ? "未確認" : Interrupted ? "中断" : $"{Acknowledged.Length} 件";
            var summary = $"{RecordedAt:HH:mm:ss}　{status}　{first}";
            if (Distribution.Length > 0 && Distribution != first) summary += "　" + Distribution;
            return projectOnly ? summary : summary + "　" + Destination;
        }

        internal string Guidance => Unconfirmed != null
            ? Association ? "開いたかどうかは未確認です。開き直す前に関連付け先を確認してください。"
                : "送信結果が未確認です。再送する前に Unity の状態を確認してください。"
            : Acknowledged.Length == 0 ? "送信したパッケージはありません。"
            : Association ? "Unity で開いた場合は、Import 画面で取り込む項目を確認してください。"
            : "Import の完了は Unity 側で確認してください。";

        internal static DeliveryReceipt From(string destination, string[] labels, int sent, bool unknown)
        {
            if (sent < 0 || sent > labels.Length || unknown && sent == labels.Length)
                throw new InvalidOperationException("送信結果の件数を確認できません。Unity の状態を確認してください。");
            int remaining = sent + (unknown ? 1 : 0);
            return new(destination, labels[..sent], unknown ? labels[sent] : null, labels[remaining..]);
        }
    }

    // Never persist package names or keep a launch command / review token.
    // Two identical results may represent separate transfers to the same editor.
    internal sealed class RecentDeliveries
    {
        private readonly List<DeliveryReceipt> items = [];
        internal void Record(DeliveryReceipt receipt)
        {
            items.Insert(0, receipt);
            if (items.Count > 10) items.RemoveAt(10);
        }
        internal DeliveryReceipt[] Snapshot() => items.ToArray();
        internal DeliveryReceipt[] ForProject(string id) =>
            id.Length == 0 ? [] : items.Where(item => item.DestinationId == id).ToArray();
        internal DeliveryReceipt? LatestAttempt(string id) => ForProject(id).FirstOrDefault(item =>
            item.Acknowledged.Length != 0 || item.Unconfirmed != null);
        internal void Clear() => items.Clear();
    }

    // Only entries acknowledged by the host count as handed off. This says
    // nothing about which files the user accepted in the Unity Import window.
    internal sealed class DeliveryStopped(int sent, bool unconfirmed, string message, Exception cause)
        : InvalidOperationException(message, cause)
    {
        internal int Sent { get; } = sent;
        internal bool Unconfirmed { get; } = unconfirmed;
    }

    internal static IEnumerable<string> SetProducts(JsonObject command)
    {
        if (command["op"]?.GetValue<string>() != "inspectSet" || command["files"] is not JsonArray files) return [];
        return files.OfType<JsonObject>().SelectMany(f => Enumerable.Repeat(
            f["boothId"]?.GetValue<string>() ?? "", (f["entries"] as JsonArray)?.Count ?? 1));
    }

    internal static string[] ReviewedProducts(JsonObject command, int[]? selected = null)
    {
        if (selected is { Length: 0 }) return [];
        if (command["op"]?.GetValue<string>() == "inspect" && command["id"]?.GetValue<string>() is { Length: > 0 } id)
            return [id];
        var products = SetProducts(command);
        if (selected != null)
        {
            var keep = selected.ToHashSet();
            products = products.Where((_, index) => keep.Contains(index));
        }
        return products
            .Where(id => id.Length > 0).Distinct(StringComparer.Ordinal).ToArray();
    }

    internal static string[] DeliveredProducts(JsonObject command, int[] selected, int sent)
    {
        if (sent <= 0 || sent > selected.Length) return [];
        return ReviewedProducts(command, selected[..sent]);
    }

    // The current host reports these destination errors as Japanese text.
    // Unknown errors (including a changed file) go through normal error handling.
    internal static bool CanOfferAssociation(string error) =>
        error.StartsWith("既定の Unity が設定されていません", StringComparison.Ordinal) ||
        error.StartsWith("設定した Unity が見つかりません", StringComparison.Ordinal);

    internal static string? EditorHint(string error)
    {
        if (error.StartsWith("既定の Unity が設定されていません", StringComparison.Ordinal))
            return "既定の Unity が設定されていません。「Unity を選択」で使うエディターを指定するか、渡したいプロジェクトを Unity で開いてください。";
        if (error.StartsWith("設定した Unity が見つかりません", StringComparison.Ordinal))
            return "設定した Unity が見つかりません。「Unity を選択」で使うエディターを変更できます。";
        return error.StartsWith("Unity が起動していません", StringComparison.Ordinal) ||
            error.StartsWith("起動中の Unity は、設定した Unity と別のバージョン", StringComparison.Ordinal) ||
            error.StartsWith("同じ Unity が複数開いています", StringComparison.Ordinal) ? error : null;
    }

    // Snapshot filenames are display hints. Only the host can resolve a live,
    // registered file and check that its stamp still matches before inspection.
    internal static JsonElement[] MatchingFiles(JsonElement listing, string? name, string[]? recorded = null,
        (string DownloadId, string Variation)? update = null)
    {
        var allowed = recorded is { Length: > 0 } ? recorded.ToHashSet(StringComparer.Ordinal) : null;
        return listing.EnumerateArray().Where(f =>
            (name == null || f.Text("file") == name) &&
            (update is not { } history || (history.DownloadId.Length > 0 &&
                f.Text("downloadId") == history.DownloadId && f.Text("variation") == history.Variation)) &&
            (allowed == null || allowed.Contains(f.Text("file")))).ToArray();
    }

    internal static JsonElement[] Sources(IEnumerable<JsonElement> files) =>
        files.Where(f => f.Flag("canUnityOpen") &&
            f.Text("path").Length > 0 && f.Text("stamp").Length > 0).ToArray();

    // Offer a starting point for the folder field, never a persisted default.
    // The host still verifies that the chosen root contains the registered file.
    internal static string? LocalParent(string file)
    {
        if (!Path.IsPathFullyQualified(file) || file.StartsWith(@"\\") || file.StartsWith("//") ||
            Path.EndsInDirectorySeparator(file) || Path.GetDirectoryName(file) is not { Length: > 0 } parent ||
            Path.GetDirectoryName(parent) == null) return null;
        return parent;
    }

    internal static bool IsRemoteSource(JsonElement file) =>
        file.Flag("canRemoteUnityOpen") && file.Text("remoteState") == "remote" &&
        file.Text("path") == "" && file.Text("remotePath").Length > 0 &&
        file.Text("remoteStamp").Length > 0 && file.Text("file").Length > 0;

    internal static JsonElement[] RemoteSources(IEnumerable<JsonElement> files) =>
        files.Where(IsRemoteSource).ToArray();

    internal static JsonObject RemoteSelection(JsonElement file, string remote)
    {
        if (remote == "" || !IsRemoteSource(file))
            throw new InvalidOperationException("リモートの保存先とファイルを選び直してください。");
        return new JsonObject
        {
            ["root"] = remote, ["file"] = file.Text("file"),
            ["variation"] = file.Text("variation"), ["downloadId"] = file.Text("downloadId")
        };
    }

    // Limit recovery to the host's source checks before listing or inspection.
    // Delivery errors, including an unknown launch result, are never retried.
    internal static bool SourceChanged(string message) => message is
        "未登録のファイルか、保存先・内容が変わりました。再照合してください。" or
        "ファイルが変わりました。もう一度選択してください。" or
        "リモートの配布ファイルが変わりました。保存先と版を確認して選び直してください。" or
        "リモートの保存先に接続できません。接続を確認してやり直してください。";

    internal static bool CanOpenAssociated(JsonElement file) =>
        file.Flag("canUnityOpen") && !string.IsNullOrWhiteSpace(file.Text("stamp")) &&
        file.Text("path").EndsWith(".unitypackage", StringComparison.OrdinalIgnoreCase);

    internal static bool SinglePackage(JsonElement data, string? stamp) =>
        !string.IsNullOrWhiteSpace(stamp) && data.Text("stamp") == stamp && data.Text("kind") == "package" &&
        data.TryGetProperty("truncated", out var truncated) && truncated.ValueKind == JsonValueKind.False &&
        data.Rows("packages") is [var package] && package.TryGetProperty("entry", out var entry) &&
        entry.ValueKind == JsonValueKind.String && entry.GetString() == "";

    internal static int DirectEntry(JsonElement listing, string? requested)
    {
        var packages = listing.Rows("packages");
        if (packages.Select(p => p.Text("entry")).Distinct(StringComparer.Ordinal).Count() != packages.Length)
            throw new InvalidOperationException("同じパスのファイルが複数あるため、書庫内のファイルを特定できません。");
        if (requested != null)
        {
            // Never substitute a different package if the archive has changed.
            var matches = packages.Select((p, i) => (p, i)).Where(pair =>
                pair.p.Text("entry") == requested && requested.Length > 0).ToArray();
            return matches.Length == 1 && !listing.Flag("truncated") ? matches[0].i :
                throw new InvalidOperationException("選んだ書庫内のファイルを特定できません。目次を読み直してください。");
        }
        if (packages.Length != 1 || !listing.TryGetProperty("truncated", out var truncated) ||
            truncated.ValueKind != JsonValueKind.False) return -1;
        // Even a single loose file needs the host's destination preview.
        return listing.Text("kind") is "zip" or "package" ? 0 : -1;
    }

    internal static int[] InitialEntries(string kind, int count, int direct)
    {
        if (direct >= 0) return [direct];
        return kind is "looseZip" or "loose" ? Enumerable.Range(0, count).ToArray() : [];
    }

    internal static string Antivirus(string result) => result switch
    {
        "disabled" => "オフ", "unsupported" => "この OS は非対応", "noTargets" => "対象なし",
        "clean" => "問題の報告なし", "notDetected" => "検出なし", "review" => "要確認",
        "detected" => "脅威を検出", "blocked" => "管理者のポリシーでブロック",
        "partial" => "一部を検査できませんでした", "unavailable" => "利用できませんでした",
        _ => "不明"
    };

    internal static bool CanConfirm(JsonElement review, int expected = 1, int[]? selected = null)
    {
        var packages = review.Rows("packages");
        if (expected is < 1 or > 256 || packages.Length != expected || string.IsNullOrWhiteSpace(review.Text("destinationLabel")) ||
            string.IsNullOrWhiteSpace(review.Text("operationId"))) return false;
        if (selected == null) return packages.All(CanSend);
        // Display order is severity first. The handoff registry accepts only
        // increasing, original package numbers, including for later retries.
        if (selected.Length == 0 || selected.Length > expected) return false;
        int last = -1;
        foreach (int i in selected)
        {
            if (i <= last || i >= expected || !CanSend(packages[i])) return false;
            last = i;
        }
        return true;
    }

    internal static bool InitiallyChecked(JsonElement item) => CanSend(item) && item.Text("level") != "high";

    // The host owns the policy, captured destination and permission to send.
    // A missing or inconsistent reply must never take the one-click route.
    internal static bool CanDeliverDirectly(JsonElement review, int expected, bool librarySource = false)
    {
        if (!review.Flag("directHandoff") || !CanConfirm(review, expected) ||
            !review.TryGetProperty("expiresAtMs", out var expires) || expires.ValueKind != JsonValueKind.Number ||
            !expires.TryGetInt64(out long until) || until <= DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() ||
            !review.TryGetProperty("skipReview", out var skip) || skip.ValueKind is not (JsonValueKind.True or JsonValueKind.False) ||
            !review.TryGetProperty("dependencies", out var hints) || hints.ValueKind != JsonValueKind.Object) return false;
        // A file opened from the local library can have no product or package
        // index. Keep that distinct from a stale project or a failed lookup.
        bool unindexed = librarySource && hints.Flag("librarySource") && hints.Text("uncheckedReason") == "package" &&
            hints.TryGetProperty("checked", out var checkedFlag) && checkedFlag.ValueKind == JsonValueKind.False &&
            !string.IsNullOrWhiteSpace(review.Text("destinationProjectId"));
        if (hints.Flag("checked") || unindexed)
        {
            if (!hints.TryGetProperty("installed", out var installed) || installed.ValueKind != JsonValueKind.False ||
                (hints.TryGetProperty("incomplete", out var incomplete) && incomplete.ValueKind != JsonValueKind.False) ||
                !EmptyArray(hints, "bundled") || !EmptyArray(hints, "missing")) return false;
        }
        else if (hints.Text("uncheckedReason") != "destination" ||
            !hints.TryGetProperty("checked", out var known) || known.ValueKind != JsonValueKind.False ||
            !string.IsNullOrWhiteSpace(review.Text("destinationProjectId"))) return false;

        bool hasReview = false;
        foreach (var package in review.Rows("packages"))
        {
            if (package.Text("coverage") != "complete" ||
                package.Text("avScan") is not ("disabled" or "unsupported" or "noTargets" or "clean" or "notDetected") ||
                !package.TryGetProperty("size", out var size) || size.ValueKind != JsonValueKind.Number || !size.TryGetUInt64(out _) ||
                !package.TryGetProperty("reason", out var reason) || reason.ValueKind != JsonValueKind.String ||
                !package.TryGetProperty("findings", out var findings) || findings.ValueKind != JsonValueKind.Array) return false;
            bool notice = false;
            foreach (var finding in findings.EnumerateArray())
            {
                if (string.IsNullOrWhiteSpace(finding.Text("kind")) || string.IsNullOrWhiteSpace(finding.Text("label")) ||
                    !finding.TryGetProperty("count", out var n) || n.ValueKind != JsonValueKind.Number ||
                    !n.TryGetInt64(out long count) || count < 1 ||
                    !finding.TryGetProperty("paths", out var paths) || paths.ValueKind != JsonValueKind.Array ||
                    paths.EnumerateArray().Any(p => p.ValueKind != JsonValueKind.String) ||
                    !finding.TryGetProperty("review", out var flag) ||
                    flag.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return false;
                notice |= flag.ValueKind == JsonValueKind.True;
            }
            if (package.Text("action") == "proceed" && package.Text("level") == "info" && !notice) continue;
            if (package.Text("action") != "review" || package.Text("level") != "notice" || !notice) return false;
            hasReview = true;
        }
        return hasReview == skip.GetBoolean();
    }

    private static bool EmptyArray(JsonElement row, string key) =>
        row.TryGetProperty(key, out var values) && values.ValueKind == JsonValueKind.Array && values.GetArrayLength() == 0;

    // Rust returns reports in request order. A package name alone is ambiguous
    // across folders, and several loose assets may produce just one report.
    internal static Dictionary<int, string> BundledOwners(JsonObject request, JsonElement review, int count)
    {
        var result = new Dictionary<int, string>();
        if (!review.TryGetProperty("dependencies", out var check) || !check.Flag("checked"))
            return result;
        if (request["op"]?.GetValue<string>() == "inspectSet" && request["files"] is JsonArray files)
        {
            if (files.Count == 1 && files[0] is JsonObject first)
                return BundledOwners(new JsonObject { ["op"] = "inspect", ["entries"] = first["entries"]?.DeepClone() }, review, count);
            foreach (var item in check.Rows("bundled"))
                if (item.Text("name") is { Length: > 0 } name && item.TryGetProperty("index", out var index) &&
                    index.ValueKind == JsonValueKind.Number && index.TryGetInt32(out int i) && i >= 0 && i < count)
                    result.TryAdd(i, name);
            return result;
        }
        if (request["op"]?.GetValue<string>() != "inspect" || request["entries"] is not JsonArray entries ||
            entries.Count != count) return result;
        var names = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var item in check.Rows("bundled"))
            if (item.Text("name") is { Length: > 0 } name && item.TryGetProperty("entry", out var key) &&
                key.ValueKind == JsonValueKind.String)
                names.TryAdd(key.GetString()!, name);
        for (var i = 0; i < count; i++)
            if (entries[i] is JsonValue value && value.TryGetValue<string>(out var path) &&
                names.TryGetValue(path, out var owner)) result[i] = owner;
        return result;
    }

    internal static bool CanSend(JsonElement item) =>
            item.Text("action") is "review" or "proceed" &&
            item.Text("level") is "info" or "notice" or "high" &&
            item.Text("coverage") is "complete" or "partial" &&
            item.Text("avScan") is not ("detected" or "blocked") && Antivirus(item.Text("avScan")) != "不明" &&
            !string.IsNullOrWhiteSpace(item.Text("name"));

    internal sealed record DependencyLine(string Text, string? Product = null);

    // A product can be installed through another edition. The optional hint
    // describes one exact entry from the original check, never a later subset.
    private static string SelectedVerdict(JsonElement check) =>
        check.Flag("checked") && check.Flag("installed") && !check.Flag("incomplete") &&
        check.TryGetProperty("missing", out var missing) && missing.ValueKind == JsonValueKind.Array &&
        check.TryGetProperty("bundled", out var bundled) && bundled.ValueKind == JsonValueKind.Array
            ? check.Text("selectedVerdict") : "";

    internal static bool SelectedPackageInstalled(JsonElement check, int expected) =>
        expected == 1 && SelectedVerdict(check) == "installed";

    internal static IEnumerable<DependencyLine> DependencyLines(JsonElement check)
    {
        if (!check.Flag("checked") ||
            !check.TryGetProperty("missing", out var missing) || missing.ValueKind != JsonValueKind.Array ||
            !check.TryGetProperty("bundled", out var bundled) || bundled.ValueKind != JsonValueKind.Array)
        {
            yield return new(check.Text("uncheckedReason") switch
            {
                "project" => "必要なものは未確認です。渡す先のプロジェクトで導入状況を調べ直してください。",
                "package" => "パッケージの索引がないため、必要なものを確認できません。商品の説明も確認してください。",
                "destination" => "渡す先のプロジェクトを特定できず、必要なものは未確認です。",
                _ => "必要なものを確認できません。商品の説明も確認してください。"
            });
            yield break;
        }
        if (check.Flag("incomplete")) yield return new("一部のパッケージは未照合です。商品の説明も確認してください。");
        if (check.Flag("installed"))
        {
            var selected = UnityArchiveSelection.ProjectLabel(SelectedVerdict(check));
            if (selected.Length > 0)
                yield return new($"選択したパッケージ　{selected}");
            var ids = check.Rows("installedProductIds").Where(id => id.ValueKind == JsonValueKind.String);
            string label = string.Join("、", ids.Select(id => "BOOTH " + id.GetString()));
            string product = label.Length == 0 ? "商品全体の判定" : $"商品全体の判定（{label}）";
            yield return new($"{product}　導入済み。改変したファイルの上書きにご注意ください。");
        }
        foreach (var need in missing.EnumerateArray())
        {
            var name = need.Text("name");
            var id = need.Text("boothId");
            yield return need.Text("kind") switch
            {
                "vpm" => new($"必要なパッケージ　{name}（ALCOM / VCC で追加）"),
                "vpmVersion" => new($"{name} に必要なファイルがありません。ALCOM / VCC で版を確認してください。"),
                "product" when id.Length > 0 && id.All(char.IsAsciiDigit) => new($"必要な商品　{name}（BOOTH {id}）", id),
                "product" => new($"必要な商品　{name}"),
                _ => new($"必要なもの　{name}")
            };
        }
        foreach (var package in bundled.EnumerateArray())
            yield return new($"同梱の {package.Text("name")} は導入済みです。Import する項目を確認してください。");
        if (!check.Flag("incomplete") && missing.GetArrayLength() == 0) yield return new("照合した範囲で、依存関係に不足は見つかりませんでした。");
    }

    // The host accepts the exact unsent suffix and hands off at most one per call.
    internal static Status Read(JsonElement reply, int remaining = 1)
    {
        if (reply.ValueKind != JsonValueKind.Object ||
            !reply.TryGetProperty("launched", out var count) || count.ValueKind != JsonValueKind.Number ||
            !count.TryGetInt32(out var sent) || !reply.TryGetProperty("waiting", out var waiting))
            return Status.Unknown;
        return (sent, waiting.ValueKind, remaining) switch
        {
            (0, JsonValueKind.True, > 0) => Status.Waiting,
            (1, JsonValueKind.False, 1) => Status.Sent,
            (1, JsonValueKind.True, > 1) => Status.AwaitImport,
            _ => Status.Unknown
        };
    }

    internal static bool ImportCompleted(string state) => state switch
    {
        "completed" => true,
        "pending" or "manual" => false,
        "cancelled" => throw new InvalidOperationException("Unity で Import が取り消されたため、残りの受け渡しを停止しました。"),
        "failed" => throw new InvalidOperationException("Unity で Import に失敗したため、残りの受け渡しを停止しました。"),
        _ => throw new InvalidOperationException("Import の結果を確認できないため、残りの受け渡しを停止しました。")
    };

    // The clock starts when the dialog opens, even if the very first status
    // request stalls. At most one poll can be outstanding. A closing dialog
    // wins over a simultaneous receipt, including a failed response.
    internal static async Task<bool> WaitForReceipt(Task<bool> choice, Func<bool> closing,
        Func<Task<string>> status, Action<bool> enableManual, Task delayed, TimeSpan interval)
    {
        bool offered = false;
        async Task<string> Poll(bool first)
        {
            if (!first) await Task.Delay(interval);
            if (closing() || choice.IsCompleted) return "";
            return await status();
        }
        var poll = Poll(true);
        try
        {
            while (true)
            {
                if (offered) await Task.WhenAny(choice, poll);
                else await Task.WhenAny(choice, poll, delayed);
                if (closing() || choice.IsCompleted) return await choice;
                if (poll.IsCompleted)
                {
                    string state = await poll;
                    if (ImportCompleted(state)) return true;
                    if (state == "manual")
                    {
                        enableManual(false);
                        return await choice;
                    }
                    poll = Poll(false);
                }
                if (!offered && delayed.IsCompleted)
                {
                    offered = true;
                    enableManual(true);
                }
            }
        }
        finally
        {
            // Observe late channel errors without reviving a dismissed dialog.
            if (!poll.IsCompletedSuccessfully) _ = Observe(poll);
        }
        static async Task Observe(Task pending) =>
            await pending.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
    }

    internal static bool NeedsWindowsAvHint(JsonElement report) =>
        report.Text("avScan") == "disabled" && report.Rows("findings").Any(finding =>
            finding.Text("kind") is "csharp_script" or "editor_script" or "dll" or "native_plugin" or
                "executable" or "binary_header" or "build_config");

    private const string AlreadySent = "すでに渡した分は自動では戻りません。";

    internal static string DeliverySummary(string destination, int count, int sent, bool association = false) =>
        association && sent == count ? $"関連付けで {sent} 件開きました。" :
        association && sent > 0 ? $"関連付けで {count} 件中 {sent} 件を開きました。残り {count - sent} 件を中止しました。" :
        association ? "関連付けで開く操作を中止しました。" :
        sent == count ? $"{destination} に {count} 件渡しました。" :
        sent == 0 ? "受け渡しを取り消しました。Unity に渡したファイルはありません。" :
        $"{destination} に {count} 件中 {sent} 件を渡しました。残り {count - sent} 件の送信を中止しました。{AlreadySent}";

    internal static async Task<int> Deliver(int count, Func<int[], Task<JsonElement>> send,
        Func<int, Task<bool>> retryBusy, Func<int, Task<bool>> waitForImport,
        Func<int, string>? label = null, bool association = false)
    {
        if (count is < 1 or > 256) throw new InvalidOperationException("渡すファイルの件数を確認できません。");
        int sent = 0;
        bool sending = false;
        try
        {
            while (sent < count)
            {
                var left = Enumerable.Range(sent, count - sent).ToArray();
                sending = true;
                var result = Read(await send(left), left.Length);
                if (result == Status.Unknown)
                    throw new InvalidOperationException("連携用ホストの応答が正しくありません。");
                sending = false;
                if (result == Status.Sent) return sent + 1;
                if (result == Status.AwaitImport)
                {
                    sent++;
                    if (!await waitForImport(sent)) return sent;
                }
                else if (!await retryBusy(sent)) return sent;
            }
            return sent;
        }
        catch (InvalidOperationException error)
        {
            string next = label?.Invoke(sent) ?? $"{sent + 1} 件目";
            bool unknown = sending && error is not DesktopHost.NotSentException;
            string summary = sent == 0 ? "" : association
                ? $"関連付けで {count} 件中 {sent} 件を開きました。"
                : $"{count} 件中 {sent} 件を渡しました。";
            summary += unknown
                ? association ? $"「{next}」を開いたかどうかは未確認です。開き直す前に関連付け先を確認してください。"
                    : $"「{next}」の送信結果は未確認です。再送せず、Unity の状態を確認してください。"
                : count - sent == 1 ? $"「{next}」は渡していません。"
                : $"「{next}」以降の {count - sent} 件は渡していません。";
            if (unknown && count - sent > 1) summary += $"その後の {count - sent - 1} 件は渡していません。";
            if (sent > 0) summary += AlreadySent;
            throw new DeliveryStopped(sent, unknown, $"{summary} {error.Message}", error);
        }
    }

    internal static JsonArray Values<T>(IEnumerable<T> values) where T : notnull
    {
        var result = new JsonArray();
        foreach (var value in values)
            result.Add(value switch { string s => JsonValue.Create(s), int n => JsonValue.Create(n),
                _ => throw new ArgumentException(nameof(values)) });
        return result;
    }
}

internal sealed record ProjectFileHit(string[] Names, string[] Packages)
{
    internal bool EditionConflict { get; init; }
    internal AssetFile? MatchedEdition { get; init; }

    // An empty array explicitly means that only the file / variation matched.
    // A missing mapping must never expand an archive match to every package.
    internal IReadOnlyDictionary<string, string[]>? PackagesByFile { get; init; }

    internal string[] PackagesFor(string name)
    {
        if (Names.Contains(name, StringComparer.Ordinal))
        {
            if (PackagesByFile != null && PackagesByFile.TryGetValue(name, out var matches)) return matches;
            if (PackagesByFile == null && (Names.Length == 1 || Packages.Length == 0)) return Packages;
        }
        throw new InvalidOperationException("一致した配布ファイルを特定できません。プロジェクトを調べ直してください。");
    }
}

internal sealed record ProjectMatch(JsonElement Product, string Label, string Search, bool Suggested)
{
    private sealed record Entry(string? File, string? Package, string Text, string? Edition = null);
    private Entry[] Entries { get; init; } = [];
    private AssetFile[] FileDetails { get; init; } = [];
    private int DetailsStart { get; init; }

    internal static ProjectMatch[] Read(JsonElement data, IReadOnlyDictionary<string, string> shops,
        IReadOnlyDictionary<string, Asset>? assets = null)
    {
        var state = ProjectScan.Read(data);
        if (!state.Current) return [];
        var suggested = data.Rows("suggestedIds").Where(v => v.ValueKind == JsonValueKind.String)
            .Select(v => v.GetString()!).ToHashSet(StringComparer.Ordinal);
        return data.Rows("products").Select(p =>
        {
            var id = p.Text("boothId");
            var asset = assets?.GetValueOrDefault(id);
            var variations = (asset?.FileDetails ?? []).ToLookup(f => f.Name, f => f.EditionLabels, StringComparer.Ordinal);
            var names = (asset?.Files ?? []).Union(variations.Select(g => g.Key), StringComparer.Ordinal)
                .Where(name => !string.IsNullOrWhiteSpace(name)).ToArray();
            var registered = names.ToHashSet(StringComparer.Ordinal);
            var entries = names.Select(name => new Entry(name, null,
                Workspace.Fold(name + "\n" + string.Join("\n", variations[name])))).ToList();
            foreach (var package in p.Rows("packages"))
            {
                var name = package.Text("name");
                if (name.Length == 0) continue;
                // The scan supplies only a hint. Never index directories or use
                // a path to open a file. Handoff resolves registered names again.
                string file = SourceName(package);
                var edition = package.Text("file").Length > 0 && package.Text("variation") is { Length: > 0 } label
                    ? label : null;
                entries.Add(new(registered.Contains(file) ? file : null, name, Workspace.Fold(name), edition));
            }
            // Suggestions append a genre and reason to Search. Keep the product
            // fields last so that those words do not narrow the file selection.
            string prefix = string.Join("\n", entries.Select(entry => entry.Text)) + "\n";
            string text = prefix + Workspace.Fold($"{p.Text("title")} {id} {shops.GetValueOrDefault(id)}");
            return new ProjectMatch(p, state.Label(p.Text("verdict")), text, state.Complete && suggested.Contains(id))
                { Entries = entries.ToArray(), FileDetails = asset?.FileDetails ?? [], DetailsStart = prefix.Length };
        }).ToArray();
    }

    internal ProjectFileHit? MatchFiles(string query)
    {
        var terms = Tokens(query).Where(t => Search.IndexOf(t, DetailsStart, StringComparison.Ordinal) < 0)
            .Distinct().ToArray();
        if (terms.Length == 0) return null;

        var hits = Entries.Where(entry => terms.Any(entry.Text.Contains)).ToArray();
        var related = hits.Where(hit => hit.File != null).GroupBy(hit => hit.File!, StringComparer.Ordinal).ToArray();
        // A package and a variation may explain different words for the same
        // archive. Prefer those archives, keeping all ties in catalog order.
        var common = related.Where(group => terms.All(t => group.Any(hit => hit.Text.Contains(t))))
            .Select(group => group.Key).ToHashSet(StringComparer.Ordinal);
        var selected = common.Count > 0 ? common : related.Select(group => group.Key).ToHashSet(StringComparer.Ordinal);
        bool unresolved = terms.Any(t => !hits.Any(hit => hit.File != null && hit.Text.Contains(t)));
        string[] names = unresolved ? [] : Entries.Where(entry => entry.Package == null && selected.Contains(entry.File!))
            .Select(entry => entry.File!).ToArray();
        // An empty Names array means the matching package has no verified
        // distribution name. It must not fall through to the whole product.
        if (unresolved)
            return new([], hits.Where(h => h.Package != null).Select(h => h.Package!).Distinct(StringComparer.Ordinal).ToArray());
        var byFile = related.Where(group => selected.Contains(group.Key))
            .ToDictionary(group => group.Key, group => MatchingPackages(group, terms), StringComparer.Ordinal);
        AssetFile? edition = null;
        if (names is [var single] && MatchingEditions(single, terms, byFile[single]) is { } candidates)
        {
            // Conflicting terms must not offer a sibling with only half the match.
            if (candidates.Length == 0) return new([], byFile[single]) { EditionConflict = true };
            if (candidates is [var chosen])
            {
                edition = chosen;
                var allowed = hits.Where(hit => hit.File == single && hit.Package != null &&
                    (hit.Edition == null || hit.Edition == chosen.Variation)).Select(hit => hit.Package!).ToHashSet(StringComparer.Ordinal);
                var packages = byFile[single].Where(allowed.Contains).ToArray();
                if (packages.Length == 0 && byFile[single].Length > 0) return new([], byFile[single]);
                byFile[single] = packages;
            }
        }
        return new(names, names.SelectMany(name => byFile[name]).Distinct(StringComparer.Ordinal).ToArray())
        {
            PackagesByFile = byFile,
            MatchedEdition = edition
        };
    }

    private AssetFile[]? MatchingEditions(string name, string[] terms, string[] selected)
    {
        var details = FileDetails.Where(f => string.Equals(f.Name, name, StringComparison.OrdinalIgnoreCase))
            .Take(2).ToArray();
        if (details is not [var shared] || shared.Name != name || !shared.SharedName) return null;
        var editions = shared.Editions();
        if (editions.Length == 0) return null;
        // A legacy package without both registration fields may belong to
        // either edition. It can constrain package names, never prove a version.
        var names = selected.ToHashSet(StringComparer.Ordinal);
        var packages = Entries.Where(entry => entry.File == name && entry.Package != null && names.Contains(entry.Package)).ToArray();
        var filename = Workspace.Fold(name);
        var required = terms.Where(term => !filename.Contains(term)).ToArray();
        var internalTerms = required.Where(term => packages.Any(package => package.Text.Contains(term))).ToArray();
        var specific = required.Except(internalTerms).ToArray();
        return editions.Where(file => specific.All(Workspace.Fold(file.Variation).Contains) &&
            internalTerms.All(term => packages.Any(package => package.Text.Contains(term) &&
                (package.Edition == null || package.Edition == file.Variation)))).ToArray();
    }

    private static string[] MatchingPackages(IEnumerable<Entry> group, string[] terms)
    {
        var packages = group.Where(hit => hit.Package != null).ToArray();
        if (packages.Length == 0) return [];
        // A term present in the edition name can also appear on an unrelated
        // package. Prefer one entry matching all terms, then the terms that
        // can only be explained by an entry in this particular archive.
        var file = group.FirstOrDefault(hit => hit.Package == null);
        var matched = terms.Where(t => packages.Any(hit => hit.Text.Contains(t))).ToArray();
        var exact = packages.Where(hit => matched.All(hit.Text.Contains)).ToArray();
        if (exact.Length == 0 && file != null)
        {
            var required = matched.Where(t => !file.Text.Contains(t)).ToArray();
            exact = packages.Where(hit => required.All(hit.Text.Contains)).ToArray();
            if (exact.Length == 0) exact = packages.Where(hit => required.Any(hit.Text.Contains)).ToArray();
        }
        return (exact.Length == 0 ? packages : exact).Select(hit => hit.Package!).Distinct(StringComparer.Ordinal).ToArray();
    }

    private static string[] Tokens(string query) =>
        Workspace.Fold(query).Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);

    internal static string SourceName(JsonElement package) => package.Text("file") is { Length: > 0 } file
        ? file : SourceNameFromPath(package.Text("sourcePath"));
    internal static string SourceNameFromPath(string path) => path[(path.LastIndexOfAny(['/', '\\']) + 1)..];

    // Only the host can associate a variation with a registered file. A
    // basename from an index path is useful as a label, never as proof of one.
    internal static string SourceCaption(JsonElement package, bool includeFile)
    {
        var file = SourceNameFromPath(SourceName(package));
        var variation = package.Text("file").Length > 0 ? package.Text("variation") : "";
        var label = includeFile && file.Length > 0
            ? (variation.Length > 0 ? $"{variation}　{file}" : file)
            : variation;
        return InspectionDisplay.Label(label);
    }

    internal IEnumerable<JsonElement> VisiblePackages(ProjectFileHit? hit = null)
    {
        foreach (var package in Product.Rows("packages"))
        {
            if (hit == null)
            {
                if (package.Text("verdict") != "missing" || Product.Text("verdict") == "missing")
                    yield return package;
                continue;
            }
            // Disk names can differ from the registered distribution. A
            // path alone cannot establish which edition was installed.
            if (hit.MatchedEdition is { } edition &&
                (package.Text("file") != edition.Name || package.Text("variation") != edition.Variation)) continue;
            string name = SourceName(package);
            if (!hit.Names.Contains(name)) continue;
            var entries = hit.PackagesFor(name);
            if (entries.Length == 0 || entries.Contains(package.Text("name"))) yield return package;
        }
    }

    internal static ProjectMatch[] Filter(ProjectMatch[] rows, string query, string status)
    {
        var terms = Tokens(query);
        return rows.Where(row => (status switch
        {
            "すべて" => true,
            "未導入の対応アセット" => row.Suggested,
            _ => row.Label == status
        }) && terms.All(term => row.Search.Contains(term, StringComparison.Ordinal)))
            .OrderBy(row => row.Product.Text("title"), StringComparer.Create(
                System.Globalization.CultureInfo.GetCultureInfo("ja-JP"), false)).ToArray();
    }

    // Count only products matching this same query. A missing package inside
    // an installed product is not evidence that the product is missing.
    internal static (string Status, int Count)[] OtherStatuses(ProjectMatch[] results, string active, ProjectScan scan)
    {
        if (!scan.Current || active == "すべて" || results.Length == 0) return [];
        string current = active == "プロジェクト内" ? "導入済み" : active;
        var counts = results.ToLookup(row => row.Label);
        return new[] { "導入済み", "一部", "未導入" }
            .Where(status => status != current && (status != "未導入" || scan.Complete) && counts.Contains(status))
            .Select(status => (status, counts[status].Count())).ToArray();
    }
}

// Keep an edition for display, never an earlier path, timestamp, archive
// index, or permission to send. Only a unique, fresh host row can be shown.
internal sealed record FileEdition(string Title, string Name, string Variation, string DownloadId, bool LocalOnly)
{
    internal bool SharedLocal { get; init; }
    internal string DisplayLabel => string.Join(" ／ ", new[] { Title, SharedLocal ? SharedLocalFile.Label : Variation, Path.GetFileName(Name) }
        .Where(text => !string.IsNullOrWhiteSpace(text)).Select(InspectionDisplay.Label));

    // The host drops the usable path when the recorded file cannot be verified.
    // A download record alone cannot authorize a launch or prove deletion.
    internal static bool NeedsLocalCheck(JsonElement file) =>
        file.Flag("saved") && file.Text("path") == "";

    internal static FileEdition From(string title, JsonElement file) =>
        new(title, file.Text("file"), file.Text("variation"), file.Text("downloadId"), file.Flag("localOnly"))
            { SharedLocal = file.Flag("sharedLocal") && file.Text("path") != "" };

    internal bool MatchesLocal(JsonElement listing, string path, string stamp) =>
        path.Length > 0 && stamp.Length > 0 && Resolve(listing) is { } current &&
        current.Flag("canUnityOpen") && current.Text("path") == path && current.Text("stamp") == stamp &&
        current.Flag("sharedLocal") == SharedLocal &&
        (!SharedLocal || SharedLocalFile.Verified(SharedLocalFile.AtPath(listing.EnumerateArray(), path)));

    internal JsonElement? Resolve(JsonElement listing)
    {
        if (Name.Length == 0 || listing.ValueKind != JsonValueKind.Array) return null;
        var matches = listing.EnumerateArray().Where(f => f.Text("file") == Name && f.Text("variation") == Variation &&
            f.Text("downloadId") == DownloadId && f.Flag("localOnly") == LocalOnly).Take(2).ToArray();
        return matches.Length == 1 ? matches[0] : null;
    }
}

internal readonly record struct ProjectScan(long Time, bool Current, bool Complete)
{
    // projectScan omits the extra fields of projectContents. A collapsed
    // suggestion list is rebuilt on expansion, so its old rows don't matter.
    internal static bool SameContents(JsonElement displayed, JsonElement snapshot, bool suggest)
    {
        if (displayed.ValueKind != JsonValueKind.Object || snapshot.ValueKind != JsonValueKind.Object)
            return false;
        if (suggest) return JsonElement.DeepEquals(displayed, snapshot);
        static bool Visible(JsonProperty field) =>
            !field.NameEquals("suggestions") && !field.NameEquals("suggestedIds") &&
            !(field.NameEquals("deferred") && field.Value.ValueKind == JsonValueKind.False);
        int count = 0;
        foreach (var field in displayed.EnumerateObject())
        {
            if (!Visible(field)) continue;
            if (!snapshot.TryGetProperty(field.Name, out var value) || !JsonElement.DeepEquals(field.Value, value))
                return false;
            count++;
        }
        return count == snapshot.EnumerateObject().Count(Visible);
    }

    // Mirror project_installed_counts using only verdicts supplied by the host.
    // A missing or stale result must not appear as a fresh count of zero.
    internal void Apply(UnityProject project, JsonElement data)
    {
        project.ScannedAt = Time;
        project.InstalledCount = Current && !data.Flag("deferred") &&
            data.TryGetProperty("products", out var products) && products.ValueKind == JsonValueKind.Array
            ? products.EnumerateArray().LongCount(p => p.Text("verdict") is "installed" or "partial") : null;
    }

    internal static ProjectScan Read(JsonElement data)
    {
        long time = data.Number("scannedAt");
        if (time <= 0 || time > DateTimeOffset.MaxValue.ToUnixTimeSeconds()) return default;
        bool current = data.TryGetProperty("stale", out var stale) && stale.ValueKind == JsonValueKind.False;
        return new(time, current, current && data.Flag("complete"));
    }

    internal string Label(string verdict) => Current ? verdict switch
    {
        "installed" => "導入済み", "partial" => "一部", "bundled" => "同梱",
        "missing" when Complete => "未導入", _ => "不明"
    } : "";

    internal string PackageLine(JsonElement package, JsonElement data)
    {
        if (!Current) return "";
        string verdict = package.Text("verdict");
        string text = Label(verdict);
        if (verdict == "bundled")
        {
            string owner = package.Text("bundledWith");
            string display = owner.Length == 0 ? "VPM パッケージ" :
                data.TryGetProperty("packageNames", out var names) && names.Text(owner) is { Length: > 0 } name ? name : owner;
            text = display + " の同梱版";
        }
        else if (package.Number("uniqueTotal") > 0)
        {
            string kind = package.Flag("loose") ? "、名前と大きさで照合" : "";
            text += $"（{package.Number("uniqueMatched")} / {package.Number("uniqueTotal")} ファイル{kind}）";
        }
        return $"{package.Text("name")} — {text}";
    }
}
