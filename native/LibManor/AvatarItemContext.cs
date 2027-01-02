using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private readonly Dictionary<string, string> avatarMarkProjects = [];
    private UnityIndexRefresh? avatarInstalls;
    private Action? hidePendingAvatarInstalls;

    // One view of the selected project's previous scan for the entire avatar.
    // Its marks are updated in place, including cards expanded after the read.
    internal sealed class AvatarItemContext(MainPage page, Avatar avatar, LibraryState state)
    {
        private readonly DesktopHost? host = page.client.Host;
        private readonly Dictionary<TextBlock, string> visibleMarks = [];
        private Dictionary<string, string> verdicts = [];
        private bool complete;
        private int filterRequest;

        private bool Current => ReferenceEquals(page.workspace.State, state) && page.client.Host == host;

        // One host projection per detail page, shared by the file header and
        // other outfits. No file lookups or remote probes for the latter.
        private Task<JsonElement>? avatarDetails;
        internal Task<JsonElement> Details()
        {
            if (!Current || host == null) throw new InvalidOperationException("アバターを読み直してください。");
            if (avatarDetails == null || avatarDetails.IsFaulted || avatarDetails.IsCanceled)
                avatarDetails = page.Request("avatar", avatar.Id);
            return avatarDetails;
        }

        internal bool CanLoadOutfits => host != null;
        internal FrameworkElement? ProjectLinks(LibraryPages.Position position) =>
            host == null ? null : page.AvatarProjectLinks(avatar, position);
        internal async Task<Asset[]> OtherOutfits()
        {
            var ids = (await Details()).Rows("otherOutfitIds");
            if (!Current || ids.Length == 0) return [];
            var products = state.Items.ToDictionary(p => p.Id, StringComparer.Ordinal);
            return ids.Select(id => products.GetValueOrDefault(id.GetString() ?? "")).OfType<Asset>().ToArray();
        }

        internal FrameworkElement Card(Asset item) => page.AvatarItem(avatar, item, this);
        internal FrameworkElement OtherCard(Asset item) => page.AvatarItem(avatar, item, this, independent: true);

        internal LibrarySearch? FileSearch { get; set; }
        internal static string ItemText(Asset item) => $"{item.Title} {item.Shop} {item.Genre} {item.Id}";

        internal LibrarySearch.Product? MatchAvatarFiles(Asset item)
        {
            if (FileSearch is not { } search) return null;
            var text = Workspace.Fold(ItemText(item));
            if (search.Terms.All(text.Contains)) return null;
            // Prefer the exact file-level result, including repeated names.
            // A catalog-only edition is informational, never a file choice.
            return search.MatchFiles(item, text, new(item, includeProductVariations: false))
                ?? new LibrarySearch.Product(item, null, false, 1, [], [], true);
        }

        internal TextBlock InstallMark(Asset item)
        {
            var mark = Label("", 12);
            mark.Foreground = SettingsBrush("GoodBrush");
            ShowMark(mark, item.Id);
            mark.Loaded += (_, _) =>
            {
                visibleMarks[mark] = item.Id;
                ShowMark(mark, item.Id);
            };
            mark.Unloaded += (_, _) => visibleMarks.Remove(mark);
            return mark;
        }

        private void ShowMark(TextBlock mark, string id)
        {
            mark.Text = verdicts.GetValueOrDefault(id) switch
            {
                "installed" => "導入済み", "partial" => "一部導入済み", _ => ""
            };
            mark.Visibility = mark.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        }

        internal FrameworkElement? ProjectChooser(Action<string, string?, bool> updateFilter)
        {
            var projects = state.Projects.Where(p => p.Kind != "world" && p.AvatarIds.Contains(avatar.Id)).ToArray();
            if (host == null || projects.Length == 0) return null;
            var selectedId = page.avatarMarkProjects.GetValueOrDefault(avatar.Id);
            int selected = Math.Max(0, Array.FindIndex(projects, p => p.Id == selectedId));
            var project = projects[selected];
            var row = new CommandStrip { Spacing = 8 };
            row.Children.Add(Label("「導入済み」の印", 13));
            var note = Label("", 12);
            note.Foreground = SettingsBrush("MutedBrush");
            note.TextWrapping = TextWrapping.Wrap;
            var refresh = new Button();
            LibraryPages.IconButton(refresh, "前回の照合結果を読み直す", "\uE72C");
            const string waiting = "Unity での導入後に照合し直してください。";
            var holds = page.client.Discovery.Deliveries;
            UnityIndexRefresh? watcher = null;
            int revision = 0;
            void ClearMarks(string message)
            {
                verdicts.Clear();
                complete = false;
                updateFilter(project.Id, null, true);
                foreach (var (mark, id) in visibleMarks) ShowMark(mark, id);
                note.Text = message;
            }
            void HidePending()
            {
                if (!Current || !row.IsLoaded || !holds.Pending(project.Id)) return;
                // A lost delivery reply can leave an older read in flight.
                revision++;
                ClearMarks(waiting);
                refresh.IsEnabled = true;
            }
            async Task Read(Func<bool>? latest = null)
            {
                if (!Current || !row.IsLoaded || page.avatarInstalls != watcher) return;
                if (holds.Cooling(project.Id, Environment.TickCount64)) { HidePending(); return; }
                int request = ++revision;
                bool Active() => request == revision && Current && row.IsLoaded && page.avatarInstalls == watcher &&
                    (latest == null || latest());
                if (latest == null)
                {
                    ClearMarks("前回の照合結果を確認中…");
                    refresh.IsEnabled = false;
                }
                try
                {
                    var data = await host.Send(new JsonObject { ["op"] = "projectContents", ["id"] = project.Id });
                    if (!Active()) return;
                    if (latest != null && page.busy) { _ = watcher?.Changed(); return; }
                    var scan = ProjectScan.Read(data);
                    bool held = holds.Pending(project.Id);
                    if (!scan.Current || data.Flag("deferred") ||
                        !holds.Accept(project.Id, data, false, Environment.TickCount64))
                    {
                        ClearMarks(held || data.Flag("deferred") ? waiting :
                            scan.Time == 0 ? "まだ照合していません。" : "照合し直してください。");
                        return;
                    }
                    if (held)
                    {
                        scan.Apply(project, data);
                        _ = page.previewInstalls?.Changed();
                    }
                    var next = new Dictionary<string, string>();
                    foreach (var product in data.Rows("products"))
                        next[product.Text("boothId")] = product.Text("verdict");
                    var time = DateTimeOffset.FromUnixTimeSeconds(scan.Time).LocalDateTime;
                    note.Text = $"前回の照合　{time:M/d HH:mm}" + (scan.Complete ? "" : "（一部のみ）");
                    // Index events can concern a different project. Keep the
                    // list, focus and active filter intact when nothing changed.
                    if (latest != null && complete == scan.Complete && next.Count == verdicts.Count &&
                        next.All(pair => verdicts.GetValueOrDefault(pair.Key) == pair.Value)) return;
                    if (latest != null) updateFilter(project.Id, null, true);
                    verdicts = next;
                    complete = scan.Complete;
                    foreach (var (mark, id) in visibleMarks) ShowMark(mark, id);
                    if (Active()) updateFilter(project.Id, complete ? project.Name : null, false);
                }
                catch (Exception)
                {
                    if (Active()) ClearMarks("照合結果を読み込めませんでした。");
                }
                finally
                {
                    if (latest == null && Active())
                    {
                        refresh.IsEnabled = true;
                        _ = watcher?.Resume();
                    }
                }
            }
            if (projects.Length > 1)
            {
                var picker = new ComboBox
                {
                    ItemsSource = projects.Select(p => p.Name).ToArray(),
                    MaxWidth = 260, SelectedIndex = selected
                };
                AutomationProperties.SetName(picker, "導入済みの印を表示するプロジェクト");
                picker.SelectionChanged += async (_, _) =>
                {
                    if (picker.SelectedIndex < 0 || picker.SelectedIndex == selected) return;
                    selected = picker.SelectedIndex;
                    project = projects[selected];
                    page.avatarMarkProjects[avatar.Id] = project.Id;
                    await Read();
                };
                row.Children.Add(picker);
            }
            else
            {
                var name = Label(project.Name, 13);
                name.MaxWidth = 240;
                ToolTipService.SetToolTip(name, project.Name);
                row.Children.Add(name);
            }
            row.Children.Add(note);
            row.Children.Add(refresh);
            row.Children.Add(page.FileLink("プロジェクトで確認", () => page.OpenProject(project.Id)));
            row.Loaded += async (_, _) =>
            {
                if (!Current) return;
                page.avatarInstalls?.Stop();
                watcher = page.avatarInstalls = new(() => page.busy || !refresh.IsEnabled, latest => Read(latest));
                page.hidePendingAvatarInstalls = HidePending;
                await Read();
            };
            row.Unloaded += (_, _) =>
            {
                revision++;
                watcher?.Stop();
                if (page.avatarInstalls != watcher) return;
                page.avatarInstalls = null;
                page.hidePendingAvatarInstalls = null;
            };
            refresh.Click += async (_, _) => await Read();
            return row;
        }

        private string? Hint(string id) =>
            ReferenceEquals(page.hintLibrary, state) && page.remoteHints.TryGetValue(id, out var hit) &&
            hit.Until > Environment.TickCount64 ? hit.Status : null;

        internal bool Matches(Asset item, int status) => status switch
        {
            1 => item.Saved,
            2 => !item.Saved && Hint(item.Id) is "remote" or "unity",
            3 => !item.Saved && item.Missing && item.Files.Length > 0 &&
                (!state.RemoteConfigured || Hint(item.Id) == "missing"),
            // No verdict, bundled, incomplete and stale scans are not evidence of absence.
            4 => complete && verdicts.GetValueOrDefault(item.Id) == "missing",
            _ => true
        };

        internal void StopChecking() => filterRequest++;

        // A viewport query alone cannot find items hidden by the active filter.
        // Check only matching candidates, using the same bounded batches and cache.
        internal async Task CheckRemote(Expander owner, IEnumerable<Asset> candidates, TextBlock note,
            Button retry, Action refresh)
        {
            if (host == null || !state.RemoteConfigured || !Current || !owner.IsExpanded || !owner.IsLoaded) return;
            int request = ++filterRequest;
            bool Active() => request == filterRequest && Current && owner.IsExpanded && owner.IsLoaded;
            page.PrepareRemoteHints();
            var ids = candidates.Where(a => !a.Saved && a.Files.Length > 0)
                .Select(a => a.Id).Distinct().ToArray();
            if (ids.Length == 0) return;
            var pending = new Queue<string>(ids.Where(id => Hint(id) == null));
            bool searched = pending.Count > 0 && !page.remoteUnavailable;
            void Progress()
            {
                note.Text = $"リモートを確認中…　{ids.Length - pending.Count} / {ids.Length} 件";
                note.Visibility = Visibility.Visible;
            }
            if (searched)
            {
                Progress();
                await Task.Delay(160);
                while (Active() && pending.Count > 0 && !page.remoteUnavailable)
                {
                    if (page.busy || page.checkingRemote)
                    {
                        await Task.Delay(150);
                        continue;
                    }
                    var batch = pending.Take(16).ToArray();
                    var missing = batch.Where(id => Hint(id) == null).ToArray();
                    if (missing.Length > 0)
                    {
                        page.checkingRemote = true;
                        try { await page.ReadRemoteBatch(host, missing, includeFiles: true); }
                        finally
                        {
                            page.checkingRemote = false;
                            page.QueueRemoteItems();
                        }
                    }
                    if (!Active()) return;
                    bool received = missing.Any(id => Hint(id) != null);
                    foreach (var id in batch)
                    {
                        pending.Dequeue();
                        // The host may defer the end of a slow batch. Only retry
                        // when at least one result was returned.
                        if (received && Hint(id) == null) pending.Enqueue(id);
                    }
                    Progress();
                }
                if (!Active()) return;
            }
            int unknown = ids.Count(id => Hint(id) is null or "offline");
            note.Text = unknown == 0 ? "" : $"リモートを確認できない {unknown} 件を除いています。";
            note.Visibility = retry.Visibility = unknown == 0 ? Visibility.Collapsed : Visibility.Visible;
            retry.Tag = ids.FirstOrDefault(id => Hint(id) is null or "offline");
            if (searched) refresh();
        }

        internal void Retry(string id) => page.RetryRemoteItem(id);
    }
}
