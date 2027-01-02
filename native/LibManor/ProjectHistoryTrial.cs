using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private TrialHistoryView? activeHistory;
    private TrialHistoryView.Position? pendingHistoryPosition;

    private sealed partial class TrialHistoryView
    {
        // Only presentation state belongs in Back/Forward. Reload the current
        // points, permissions and photo paths from the host on every visit.
        internal sealed record Position(string ProjectId, PhotoMode? Mode, PhotoMode ReturnTo,
            string Avatar, string Left, string Right, int Angle, int TimelineFilter, int AlbumFilter,
            int Offset, string ScrubId, bool Scrubbing, double BeforeCompare, bool Backups,
            bool CollapseLooks, Dictionary<string, int> ExpandedLooks);

        internal Position? CapturePosition(string id) => Active && project.Id == id
            ? new(id, photoMode, returnTo, photoAvatar, leftPhoto, rightPhoto, photoAngle, timelineFilter,
                albumFilter, photoOffset, scrubId, scrubbing, beforeCompare, backups, collapseLooks, new(expandedLooks))
            : null;

        private readonly MainPage page;
        private readonly UnityProject project;
        private readonly DesktopHost host;
        private readonly SelectorBar tabs;
        private readonly StackPanel panel = new() { Spacing = 10 };
        private readonly StackPanel lastRestore = new() { Spacing = 5, Visibility = Visibility.Collapsed };
        private readonly StackPanel body = new() { Spacing = 10 };
        private readonly ContentControl section = new() { HorizontalContentAlignment = HorizontalAlignment.Stretch };
        private readonly Button reload = new() { Content = "読み直す" };
        private int revision;
        private int changeRevision;
        private bool observing;
        private bool backups;
        private bool Active => panel.IsLoaded && page.client.Host == host;

        internal TrialHistoryView(MainPage page, UnityProject project, DesktopHost host, SelectorBar tabs)
        {
            this.page = page;
            this.project = project;
            this.host = host;
            this.tabs = tabs;
            var saved = page.pendingHistoryPosition;
            page.pendingHistoryPosition = null;
            if (saved?.ProjectId == project.Id)
            {
                (photoMode, returnTo, photoAvatar, leftPhoto, rightPhoto) =
                    (saved.Mode, saved.ReturnTo, saved.Avatar, saved.Left, saved.Right);
                (photoAngle, timelineFilter, albumFilter, photoOffset) =
                    (saved.Angle, saved.TimelineFilter, saved.AlbumFilter, saved.Offset);
                (scrubId, scrubbing, beforeCompare, backups) =
                    (saved.ScrubId, saved.Scrubbing, saved.BeforeCompare, saved.Backups);
                collapseLooks = saved.CollapseLooks;
                expandedLooks = new(saved.ExpandedLooks);
            }
        }

        internal FrameworkElement Build()
        {
            panel.Children.Add(LibraryPages.Band(InspectorHeading("試用版の履歴", 17), reload, 260));
            panel.Children.Add(InspectorNote("この PC に保存した変更を記録します。通常版の履歴とは保存先が別です。"));
            panel.Children.Add(lastRestore);
            section.Content = body;
            panel.Children.Add(section);
            var queue = page.DispatcherQueue;
            void Changed() => queue.TryEnqueue(async () =>
            {
                if (!Active || !observing || !tabs.IsEnabled) return;
                // Coalesce the planned / started / completed notifications.
                // Don't replace a pending confirmation or verification.
                int ticket = ++changeRevision;
                await Task.Delay(450);
                while (Active && observing && ticket == changeRevision && !reload.IsEnabled)
                    await Task.Delay(200);
                if (Active && observing && ticket == changeRevision && tabs.IsEnabled)
                    await Read();
            });
            panel.Loaded += async (_, _) =>
            {
                page.activeHistory = this;
                host.HistoryChanged += Changed;
                await Read();
                page.RestoreLoadedPageOffset(panel);
            };
            panel.Unloaded += (_, _) =>
            {
                if (page.activeHistory == this) page.activeHistory = null;
                host.HistoryChanged -= Changed;
                revision++;
                changeRevision++;
                observing = false;
            };
            reload.Click += async (_, _) => await Read();
            return panel;
        }

        private Task<JsonElement> Send(string action, JsonObject? args = null)
        {
            if (!Active) throw new InvalidOperationException("プロジェクトを開き直してください。");
            args ??= new JsonObject();
            args["op"] = "historyWork";
            args["id"] = project.Id;
            args["action"] = action;
            if (action is ("preview" or "start") && initialParent != null) args["parent"] = initialParent;
            return host.Send(args);
        }

        private async Task<JsonElement> Job(string action, JsonObject? args = null)
        {
            var key = Guid.NewGuid().ToString("N");
            args ??= new JsonObject();
            args["jobKey"] = key;
            var request = Send(action, args);
            var stop = new Button { Content = "中止" };
            stop.Click += (_, _) =>
            {
                if (request.IsCompleted || !stop.IsEnabled) return;
                stop.IsEnabled = false;
                stop.Content = "中止しています…";
                host.CancelHistory(key);
            };
            page.Notice.ActionButton = stop;
            try { return await request; }
            finally { page.Notice.ClearValue(InfoBar.ActionButtonProperty); }
        }

        private Button Action(string label, Func<Task> work, bool refresh = true) =>
            page.LiveButton(label, () => RunAction(label, work, refresh));

        private void RunAction(string label, Func<Task> work, bool refresh = true) =>
            page.LiveWork(label.TrimEnd('…'), async () =>
            {
                if (!Active) return;
                changeRevision++;
                tabs.IsEnabled = reload.IsEnabled = section.IsEnabled = lastRestore.IsHitTestVisible = false;
                try { await work(); }
                finally
                {
                    if (Active && refresh) await Read();
                    tabs.IsEnabled = reload.IsEnabled = section.IsEnabled = lastRestore.IsHitTestVisible = true;
                }
            });

        private MenuFlyout TimelineMenu(FrameworkElement row, JsonElement item,
            IReadOnlyDictionary<string, JsonElement> attached, JsonElement[] avatars,
            string comparison, Action<string> pick)
        {
            var menu = new MenuFlyout();
            int ticket = revision;
            bool Current() => Active && ticket == revision && row.IsLoaded && section.IsEnabled &&
                !page.busy && photoAvatar == item.Text("avatarId");
            void Add(string label, Action run, bool enabled = true)
            {
                var command = new MenuFlyoutItem { Text = label, IsEnabled = enabled };
                command.Click += (_, _) => { if (Current()) run(); };
                menu.Items.Add(command);
            }
            void Work(string label, Func<Task> work, bool refresh = true, bool enabled = true) =>
                Add(label, () => RunAction(label, work, refresh), enabled);

            Add(comparison, () => pick(item.Text("visualId")));
            // Use the same unique, live generation as the timeline's Restore
            // button. A photo on its own never authorizes point mutations.
            string id = item.Text("pointId");
            bool linked = PhotoCanRestore(item, attached);
            if (linked) Work("別フォルダへ復元…", () => Restore(attached[id], item));
            else Work("前後の復元点を探す…", () => ChooseNearbyPoint(item, attached));
            menu.Items.Add(new MenuFlyoutSeparator());
            Work(item.Flag("starred") ? "お気に入りを解除" : "お気に入りに登録",
                () => StarPhoto(item), enabled: !item.Flag("uncapturedPoint"));
            if (linked)
            {
                var point = attached[id];
                bool working = point.Text("reason") == "working_backup";
                if (working && item.Text("restoreState") == "working_backup")
                    Work("履歴に残す", () => Promote(point));
                if (!working && item.Text("restoreState") is "restorable" or "manual_attached_live")
                    Work(point.Flag("protected") ? "保護を解除" : "保護する", () => Protect(point));
                if (attached.Values.Any(p => (working || p.Text("reason") != "working_backup") &&
                    p.Number("generation") < point.Number("generation")))
                    Work("変更点を見る", () => Compare(point, attached.Values
                        .Where(p => working || p.Text("reason") != "working_backup").ToArray(), working), refresh: false);
            }
            menu.Items.Add(new MenuFlyoutSeparator());
            Work(linked ? "この時点に写真を追加…" : "お気に入り写真を追加…",
                () => AttachPhoto(avatars, attached.Values.ToArray(), linked ? id : null));
            return menu;
        }

        private async Task Read(bool verify = false)
        {
            int ticket = ++revision;
            historyPhotos = [];
            bool Current() => Active && ticket == revision;
            reload.IsEnabled = section.IsEnabled = false;
            body.Children.Clear();
            var waiting = InspectorNote(verify ? "記録したファイルを検証しています…" : "試用版の履歴を確認しています…");
            body.Children.Add(waiting);
            try
            {
                var info = await Send("status");
                if (!Current()) return;
                if (!info.Flag("supported"))
                {
                    waiting.Text = "このビルドでは試用版の改変履歴を記録できません。対応する Windows 版を使用してください。";
                    return;
                }
                string root = info.Text("historyRoot");
                bool enabled = info.Flag("enabled");
                bool listening = info.Flag("unityListening");
                var settings = new StackPanel { Spacing = 8 };
                settings.Children.Add(InspectorNote("既定のバックアップ先　" + HistoryPath(root)));
                if (info.Text("storePath") is { Length: > 0 } store)
                    settings.Children.Add(InspectorNote("このプロジェクト　" + HistoryPath(store)));
                settings.Children.Add(page.LiveButton("バックアップ先の変更・一括移動", () => page.Navigate(new(Screen.Settings, "unity-history"))));
                if (enabled) settings.Children.Add(Action("試用版の履歴をオフにする…", () => Enable(false, root)));
                body.Children.Clear();
                if (info.Text("registryError") is { Length: > 0 } registryError)
                    ShowRegistryError(registryError);
                else if (enabled && info.Text("lastError") is { Length: > 0 } warning)
                    body.Children.Add(new InfoBar { IsOpen = true, IsClosable = false, Severity = InfoBarSeverity.Warning,
                        Title = "前回の記録に関するお知らせ", Message = warning });
                var alerts = new StackPanel { Spacing = 8, Visibility = Visibility.Collapsed };
                body.Children.Add(alerts);
                body.Children.Add(SavedDetails("試用版の保存先と設定", settings, !enabled));
                if (!enabled)
                {
                    body.Children.Add(Paragraph("試用版の改変履歴はオフです。有効にすると、以前の記録を確認したり、このプロジェクトで記録を始めたりできます。"));
                    body.Children.Add(Action("試用版の履歴を有効にする…", () => Enable(true, root)));
                    return;
                }

                string state = info.Text("state");
                observing = state is "active" or "paused";
                if (state != "none") initialParent = null;
                if (state == "none")
                {
                    if (IsTrial && info.Text("registryError") == "" && info.Rows("movedProjects") is { Length: > 0 } moved)
                        body.Children.Add(page.MovedProjectHistory(moved, Current, () => Read(), project.Id,
                            (label, work) => Action(label, work, refresh: false)));
                    InitialLocation(info);
                    waiting.Text = "対象ファイルと保存容量を確認しています…";
                    body.Children.Add(waiting);
                    var preview = await Send("preview");
                    if (!Current()) return;
                    body.Children.Remove(waiting);
                    Preview(preview, listening);
                    return;
                }
                if (state == "initializing")
                {
                    body.Children.Add(Paragraph("初回の記録が確定していません。保存先を確認し、しばらくしてから「読み直す」を押してください。自動では再保存しません。"));
                    return;
                }
                if (state is not ("active" or "paused"))
                {
                    // A path mismatch also reports needs_relink. Only the host can
                    // identify a repaired record that can be joined in place.
                    if (IsTrial && state == "needs_relink" && info.Text("registryError") == "" &&
                        info.Text("relinkKey") is { Length: > 0 } key &&
                        info.Text("storePath") is { Length: > 0 } path && project.ProjectFolder != "")
                    {
                        body.Children.Add(Paragraph("再紐付け待ちです。このプロジェクトと以前の履歴が一致することを確認してください。"));
                        body.Children.Add(InspectorNote("現在のフォルダ　" + HistoryPath(project.ProjectFolder)));
                        body.Children.Add(InspectorNote("履歴の保存先　" + HistoryPath(path)));
                        body.Children.Add(Action("現在のフォルダを旧履歴へ再紐付け…", () => Relink(key, path)));
                    }
                    else body.Children.Add(Paragraph("登録時と同じプロジェクトか確認できません。元のフォルダーと試用版の保存先を確認してください。"));
                    if (info.Text("registryError") == "")
                        body.Children.Add(page.LiveButton("保存済み履歴を別フォルダへ救出…", page.OpenRecovery));
                    return;
                }
                bool paused = state == "paused";
                bool automatic = info.Flag("automatic");
                var pending = info.Rows("alerts");
                var heading = new StackPanel { Spacing = 3 };
                heading.Children.Add(InspectorHeading(project.Name, 16));
                heading.Children.Add(InspectorNote((automatic ? "自動記録" : "手動記録") + (paused ? "　・　一時停止中" : "")));
                var change = Action(automatic ? "手動記録に戻す…" : "自動記録に切り替える…",
                    () => SetAutomatic(!automatic, paused, listening));
                body.Children.Add(LibraryPages.Band(heading, change, 370));
                var actions = new CommandStrip();
                if (paused) actions.Children.Add(Action("記録を再開", () => Pause(false, automatic)));
                else
                {
                    actions.Children.Add(Action("今の状態を残す", () => Capture(false)));
                    actions.Children.Add(Action("記録を一時停止", () => Pause(true, automatic)));
                }
                actions.Children.Add(Action("履歴を検証", () => Read(true), false));
                body.Children.Add(actions);
                if (paused) body.Children.Add(InspectorNote("記録を一時停止しています。以前の記録は確認・復元できます。"));
                else if (automatic) ShowAutomaticStatus(listening);
                else body.Children.Add(InspectorNote("Unity で保存してプロジェクトを閉じてから記録してください。未保存の変更は含まれません。"));
                body.Children.Add(waiting);
                JsonElement result;
                JsonElement[] points = [];
                try
                {
                    result = await Send("points", new JsonObject { ["verify"] = verify });
                    if (!Current()) return;
                    body.Children.Remove(waiting);
                    points = result.Rows("points").OrderByDescending(p => p.Number("generation")).ToArray();
                }
                finally
                {
                    // An unreadable point index must not hide an unresolved import.
                    if (Current() && pending.Length > 0) ShowImportAlerts(alerts, pending, points);
                }
                Timeline(result, points);
            }
            catch (Exception error)
            {
                if (!Current()) return;
                body.Children.Remove(waiting);
                if (error is InvalidOperationException && error.Message.StartsWith(RepairPrefix, StringComparison.Ordinal))
                    ShowRegistryError(error.Message);
                else body.Children.Add(Paragraph(error is InvalidOperationException ? error.Message : "試用版の履歴を確認できません。読み直してください。"));
            }
            finally { if (Current()) reload.IsEnabled = section.IsEnabled = true; }
        }

        private void ShowRegistryError(string error)
        {
            body.Children.Add(new InfoBar { IsOpen = true, IsClosable = false, Severity = InfoBarSeverity.Error,
                Message = RegistryMessage(error) });
            var actions = new CommandStrip();
            actions.Children.Add(page.LiveButton("改変履歴の設定を開く", () => page.Navigate(new(Screen.Settings, "unity-history"))));
            actions.Children.Add(page.LiveButton("保存済み履歴を別フォルダへ救出…", page.OpenRecovery));
            body.Children.Add(actions);
        }

        private async Task Relink(string key, string store)
        {
            if (!await page.ConfirmLive($"「{project.Name}」を以前の履歴に再紐付けしますか？",
                $"現在のフォルダ\n{HistoryPath(project.ProjectFolder)}\n\n履歴の保存先\n{HistoryPath(store)}\n\n" +
                "同じ名前の別プロジェクトでないことを確認してください。手動記録で再開し、自動記録やパッケージの再投入は行いません。",
                "再紐付けする") || !Active) return;
            await Send("relink", new JsonObject { ["expectedLocation"] = key, ["confirmed"] = true });
            if (Active) page.LiveMessage($"「{project.Name}」を以前の履歴に再紐付けしました。");
        }

        private static string Lines(JsonElement data, string field, string separator = " / ") =>
            string.Join(separator, data.Rows(field).Where(v => v.ValueKind == JsonValueKind.String).Select(v => v.GetString()));

        private static long? Bytes(JsonElement data, string field) =>
            data.TryGetProperty(field, out var value) && value.ValueKind == JsonValueKind.Number
            && value.TryGetInt64(out var size) && size >= 0 ? size : null;

        private async Task Enable(bool enabled, string root)
        {
            if (!await page.ConfirmTrialHistory(enabled, root)) return;
            await Send("enable", new JsonObject { ["enabled"] = enabled, ["confirmed"] = true });
            page.LiveMessage(enabled ? "試用版の履歴を有効にしました。" : "試用版の履歴をオフにしました。");
        }

        private void Preview(JsonElement preview, bool listening)
        {
            string root = preview.Text("historyRoot");
            long? size = Bytes(preview, "estimatedBytes"), free = Bytes(preview, "destinationFreeBytes");
            body.Children.Add(InspectorHeading("最初の履歴を作成", 16));
            body.Children.Add(Paragraph($"{project.Name}　{preview.Number("estimatedFiles"):N0} ファイル　{(size is long n ? FormatSize(n) : "容量不明")}"));
            body.Children.Add(InspectorNote("対象　" + Lines(preview, "targetFolders")));
            body.Children.Add(InspectorNote("除外　" + Lines(preview, "excludedItems")));
            body.Children.Add(InspectorNote("保存先　" + HistoryPath(root) + (free is long f ? "\n空き容量　" + FormatSize(f) : "")));
            var issues = new List<string>();
            if (preview.Flag("unityRunning")) issues.Add("Unity を閉じてから「読み直す」を押してください。");
            if (preview.Text("projectSyncConflict") is { Length: > 0 } conflict) issues.Add(conflict);
            if (preview.Text("unexpandedLfsError") is { Length: > 0 } lfs) issues.Add(lfs);
            if (root == "" || preview.Text("projectPath") == "" || size == null) issues.Add("対象または保存先を確認できません。");
            if (initialParent != null && !SameHistoryPath(root, HistoryRootUnder(initialParent)))
                issues.Add("個別に指定した保存先と一致しません。バックアップ先を選び直してください。");
            if (size > free) issues.Add("保存先の空き容量が見積もりを下回っています。");
            if (preview.Text("existingStorePath") != "") body.Children.Add(Paragraph("同じ場所の履歴があります。今回の記録は新しい履歴として開始します。"));
            foreach (var issue in issues) body.Children.Add(Paragraph(issue));
            bool automatic = false;
            var mode = InspectorNote(ManualScope);
            body.Children.Add(LibraryPages.Choices("初回保存後の記録方法", ["手動で記録", "自動で記録"], 0, choice =>
            {
                automatic = choice == 1;
                mode.Text = automatic ? AutomaticScope(listening) : ManualScope;
            }));
            body.Children.Add(mode);
            var start = Action("この PC で履歴を残す", async () =>
            {
                if (await page.ConfirmLive("最初の履歴を作成しますか？",
                    Scroll(Paragraph($"「{project.Name}」で保存済みのファイルを記録します。\n{preview.Text("projectPath")}\n\n対象　{Lines(preview, "targetFolders")}\n保存先　{root}\n\n{mode.Text}")),
                    automatic ? "自動記録を開始" : "手動記録を開始"))
                    await Capture(true, automatic);
            });
            start.IsEnabled = issues.Count == 0;
            body.Children.Add(start);
        }

        private async Task Capture(bool initial, bool automatic = false)
        {
            var result = initial ? await Job("start", new JsonObject { ["confirmed"] = true, ["automatic"] = automatic }) : await Job("capture");
            var capture = initial && result.TryGetProperty("capture", out var first) ? first : result;
            string status = capture.Text("publishStatus");
            bool saved = capture.Flag("published") && status is ("published" or "published_pending_post_process");
            string text = !saved ? "記録を確定できませんでした。保存を繰り返す前に履歴を読み直してください。"
                : status == "published_pending_post_process" ? "保存しました。索引などの更新が残っています。"
                : capture.Flag("reused") ? "前回と同じ内容のため、既存の記録を使用しました。" : "今の状態を履歴に残しました。";
            page.LiveMessage(text + capture.Text("message"), saved ? InfoBarSeverity.Success : InfoBarSeverity.Warning);
        }

        private async Task Pause(bool pause, bool automatic)
        {
            string label = pause ? "一時停止" : "再開";
            string effect = pause ? "保存済みの記録はそのまま残ります。"
                : automatic ? "このプロジェクトの自動記録も再開します。" : ManualScope;
            if (!await page.ConfirmLive($"「{project.Name}」の記録を{label}しますか？",
                effect, label)) return;
            await Send(pause ? "pause" : "resumeRecording", new JsonObject { ["confirmed"] = true });
            page.LiveMessage($"記録を{label}しました。");
        }

        private async Task Protect(JsonElement point)
        {
            bool protect = !point.Flag("protected");
            string label = protect ? "この時点を保護" : "保護を解除";
            if (!await page.ConfirmLive(label, $"「{project.Name}」の世代 {point.Number("generation")}\n{HistoryTime(point.Text("capturedAt"))}\n\n" +
                (protect ? "この世代を保護します。" : "この世代の保護を解除します。記録は削除されません。"), label)) return;
            await Send("protect", new JsonObject { ["pointId"] = point.Text("pointId"), ["protected"] = protect, ["confirmed"] = true });
            page.LiveMessage($"世代 {point.Number("generation")} の" + (protect ? "記録を保護しました。" : "保護を解除しました。"));
        }

        private async Task Promote(JsonElement point)
        {
            if (point.Text("reason") != "working_backup" || point.Text("status") == "missing" || point.Text("pointId") == "") return;
            if (!await page.ConfirmLive("作業中のバックアップを履歴に残しますか？",
                $"「{project.Name}」の世代 {point.Number("generation")}\n{HistoryTime(point.Text("capturedAt"))}\n\nこの時点を改変履歴に移して自動整理の対象から外します。記録した日時と順序は変わりません。", "履歴に残す")) return;
            await Send("promote", new JsonObject { ["pointId"] = point.Text("pointId"), ["confirmed"] = true });
            backups = false;
            page.LiveMessage($"世代 {point.Number("generation")} を改変履歴に残しました。");
        }

        private async Task Compare(JsonElement point, JsonElement[] points, bool working, StackPanel? inline = null)
        {
            int ticket = revision;
            var reply = await host.Send(new JsonObject
            {
                ["op"] = "projectHistory", ["id"] = project.Id, ["backups"] = working, ["trialHistory"] = true
            });
            if (!Active || ticket != revision || inline is { IsLoaded: false }) return;
            if (!reply.Flag("trialHistory") || !reply.TryGetProperty("timeline", out var timeline) || timeline.Text("revision") == "")
                throw new InvalidOperationException(reply.Text("warning") is { Length: > 0 } reason ? reason : "試用版の履歴の索引を確認できません。");
            // The newer point determines the comparison kind. Older baselines
            // for a working backup may be either ordinary or working points.
            if (working) points = points.Where(p => p.Number("generation") < point.Number("generation")
                || p.Text("reason") == "working_backup").ToArray();
            await page.CompareHistory(project, timeline.Text("revision"), working, point, points, trialHistory: true,
                inline: inline, trial: this);
        }

        private void Timeline(JsonElement result, JsonElement[] all)
        {
            hasPendingExports = result.Rows("incompleteExports").Length > 0;
            if (result.Text("protectionWarning") is { Length: > 0 } warning) body.Children.Add(Paragraph(warning));
            if (result.Number("recoveredPublished") > 0) body.Children.Add(Paragraph($"前回処理中だった記録を {result.Number("recoveredPublished")} 件確認しました。"));
            if (result.Number("recoveredHeld") > 0) body.Children.Add(Paragraph($"保存結果を確認できない記録が {result.Number("recoveredHeld")} 件あります。"));
            foreach (var pending in result.Rows("incompleteExports"))
            {
                body.Children.Add(InspectorHeading("中断した復元があります"));
                var saved = all.FirstOrDefault(p => p.Text("pointId") == pending.Text("pointId"));
                if (saved.ValueKind == JsonValueKind.Object)
                    body.Children.Add(Paragraph($"世代 {saved.Number("generation")}　{HistoryTime(saved.Text("capturedAt"))}"));
                body.Children.Add(InspectorNote(pending.Text("destination")));
                var resume = Action("復元を再開…", () => Resume(pending));
                resume.IsEnabled = pending.Text("exportId") != "" && pending.Text("destination") != "";
                var discard = Action("取り消す…", () => Discard(pending));
                discard.IsEnabled = resume.IsEnabled;
                var interrupted = new CommandStrip();
                interrupted.Children.Add(resume);
                interrupted.Children.Add(discard);
                body.Children.Add(interrupted);
            }
            var targets = new StackPanel { Spacing = 6, Visibility = Visibility.Collapsed };
            body.Children.Add(targets);
            _ = LoadRestoreTargets(targets, revision);
            var regular = all.Where(p => p.Text("reason") != "working_backup").ToArray();
            var working = all.Where(p => p.Text("reason") == "working_backup").ToArray();
            var visuals = new StackPanel { Spacing = 10 };
            var records = new StackPanel { Spacing = 9 };
            var entries = new StackPanel { Spacing = 9 };
            void Draw(int choice)
            {
                backups = choice == 1;
                entries.Children.Clear();
                if (backups)
                    entries.Children.Add(InspectorNote("作業中のバックアップは古い世代から入れ替わります。「履歴に残す」を選んだ時点は自動整理されません。"));
                PointRows(entries, backups ? working : regular, backups ? all : regular, backups, all);
            }
            records.Children.Add(LibraryPages.Choices("試用版の履歴の種類",
                [$"改変履歴　{regular.Length:N0}", $"作業中のバックアップ　{working.Length:N0}"], backups ? 1 : 0,
                choice => { photoMode = PhotoMode.List; Draw(choice); }));
            records.Children.Add(entries);
            body.Children.Add(visuals);
            body.Children.Add(records);
            Draw(backups ? 1 : 0);
            // The recorded generations stay accessible even if photo loading fails.
            if (DesktopHost.IsTrial) _ = LoadVisuals(visuals, records, all, revision);
        }

        private void PointRows(StackPanel entries, JsonElement[] points, JsonElement[] candidates, bool working, JsonElement[] all)
        {
            if (points.Length == 0)
            {
                entries.Children.Add(InspectorNote(working ? "作業中のバックアップはありません。" : "改変履歴はありません。"));
                return;
            }
            var expansion = new HistoryExpansion();
            int shown = 0;
            void More()
            {
                int end = Math.Min(points.Length, shown + 20);
                for (; shown < end; shown++)
                {
                    int index = shown, ticket = revision;
                    var point = points[index];
                    var when = HistoryTime(point.Text("capturedAt"));
                    string Caption() => point.Text("status") switch
                    {
                        "verified" => "検証済み", "missing" => "欠損あり", _ => "未検証"
                    };
                    string label = $"世代 {point.Number("generation")}";
                    var row = new StackPanel();
                    var actions = new CommandStrip();
                    var restore = Action("別フォルダへ復元…", () => Restore(point));
                    restore.IsEnabled = point.Text("status") != "missing" && point.Text("pointId") != "";
                    AutomationProperties.SetName(restore, label + " を別フォルダへ復元");
                    actions.Children.Add(restore);
                    Button? promote = null;
                    if (working)
                    {
                        promote = Action("履歴に残す", () => Promote(point));
                        promote.IsEnabled = restore.IsEnabled;
                        AutomationProperties.SetName(promote, label + " を履歴に残す");
                        actions.Children.Add(promote);
                    }
                    if (candidates[^1].Number("generation") < point.Number("generation"))
                    {
                        var compare = expansion.Attach(row, point, details => Compare(point, candidates, working, details));
                        actions.Children.Add(compare);
                    }
                    if (!working)
                    {
                        var protect = Action(point.Flag("protected") ? "保護解除" : "保護", () => Protect(point));
                        AutomationProperties.SetName(protect, label + (point.Flag("protected") ? " の保護を解除" : " を保護"));
                        protect.IsEnabled = point.Text("pointId") != "";
                        actions.Children.Add(protect);
                    }
                    var text = new StackPanel { Spacing = 3 };
                    text.Children.Add(Paragraph(when));
                    string Description() => $"{label}　{HistoryReason(point)}　{Caption()}" + (point.Flag("protected") ? "　保護中" : "");
                    var description = InspectorNote(Description());
                    text.Children.Add(description);
                    var options = new Button();
                    LibraryPages.IconButton(options, label + " の操作", "\uE712");
                    actions.Children.Add(options);
                    bool Current() => Active && ticket == revision && row.IsLoaded;
                    async Task Verify()
                    {
                        var updated = await Send("describe", new JsonObject { ["pointId"] = point.Text("pointId") });
                        if (!Current()) return;
                        if (updated.Text("pointId") != point.Text("pointId") || updated.Number("generation") != point.Number("generation")
                            || updated.Text("contentId") != point.Text("contentId") || updated.Flag("protected") != point.Flag("protected")
                            || updated.Text("reason") != point.Text("reason"))
                            throw new InvalidOperationException("履歴が変わりました。読み直してください。");
                        int source = Array.IndexOf(all, point);
                        if (source < 0) throw new InvalidOperationException("履歴を読み直してください。");
                        all[source] = points[index] = point = updated;
                        description.Text = Description();
                        // The section is disabled while this action runs.
                        bool available = point.Text("status") != "missing" && point.Text("pointId") != "";
                        restore.IsEnabled = available;
                        if (promote != null) promote.IsEnabled = available;
                        page.LiveMessage($"{label}　{Caption()}", point.Text("status") == "missing" ? InfoBarSeverity.Warning : InfoBarSeverity.Informational);
                    }
                    MenuFlyout Menu()
                    {
                        var menu = new MenuFlyout();
                        void Add(string title, Func<Task> work, bool refresh, Func<bool>? allowed = null)
                        {
                            var item = new MenuFlyoutItem { Text = title };
                            bool Enabled() => point.Text("pointId") != "" && (allowed?.Invoke() ?? true);
                            menu.Opening += (_, _) => item.IsEnabled = Enabled();
                            item.Click += (_, _) =>
                            {
                                if (Current() && section.IsEnabled && !page.busy && Enabled()) RunAction(title, work, refresh);
                            };
                            menu.Items.Add(item);
                        }
                        Add("別フォルダへ復元…", () => Restore(point), true, () => restore.IsEnabled);
                        Add("この時点を検証", Verify, false);
                        if (candidates[^1].Number("generation") < point.Number("generation"))
                            Add("変更点を見る", () => Compare(point, candidates, working), false);
                        if (working) Add("履歴に残す", () => Promote(point), true, () => restore.IsEnabled);
                        else Add(point.Flag("protected") ? "この時点の保護を解除" : "この時点を保護", () => Protect(point), true);
                        return menu;
                    }
                    options.Flyout = row.ContextFlyout = Menu();
                    entries.Children.Add(ImportDivider());
                    row.Children.Add(LibraryPages.Band(text, actions, 510));
                    entries.Children.Add(row);
                }
                if (shown == points.Length) return;
                var more = page.LiveButton("もっと読む", () => { entries.Children.RemoveAt(entries.Children.Count - 1); More(); });
                entries.Children.Add(more);
            }
            More();
        }
    }
}
