using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using System.Text.Json.Nodes;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed record FolderDrafts(DesktopHost Host, FolderDraft Local, FolderDraft Remote);
    private FolderDrafts? folderDrafts;

    // One status reply describes all three rows. A retry reads only this snapshot.
    private sealed partial class SettingsLibraryStatus
    {
        private readonly MainPage page;
        private readonly LibraryClient owner;
        private readonly DesktopHost host;
        private CancellationTokenSource? pending;
        private bool rendering;
        private bool Active => Folder.IsLoaded && page.route.Kind == Screen.Settings &&
            page.client == owner && owner.Host == host;

        private readonly FolderDrafts drafts;
        private bool ready, saving;
        private event Action? UpdateEditors;
        internal TextBox Folder { get; } = new() { IsEnabled = false, PlaceholderText = "ダウンロードしたファイルの移動先" };
        internal TextBox Remote { get; } = new() { IsEnabled = false, PlaceholderText = "リモートのフォルダ" };
        internal TextBlock Feedback { get; } = Paragraph("保存先を確認しています…", 13);
        internal ToggleSwitch Routing { get; } = new() { IsEnabled = false, OnContent = "", OffContent = "", MinWidth = 48 };
        internal Button Retry { get; } = new() { Content = "もう一度読み込む", Visibility = Visibility.Collapsed };

        internal SettingsLibraryStatus(MainPage page)
        {
            this.page = page;
            owner = page.client;
            host = page.Host;
            drafts = page.folderDrafts?.Host == host ? page.folderDrafts :
                page.folderDrafts = new(host, new(false), new(true));
            AutomationProperties.SetLiveSetting(Feedback, AutomationLiveSetting.Polite);
            Folder.Loaded += async (_, _) => await Read();
            Folder.Unloaded += (_, _) => CancelRead();
            Retry.Click += async (_, _) =>
            {
                if (pending == null) await Read();
            };
            Routing.Toggled += (_, _) =>
            {
                if (rendering || !Active || !Routing.IsEnabled) return;
                bool requested = Routing.IsOn;
                DisplayRouting(!requested);
                page.LiveWork("ダウンロードを自動整理", async () =>
                {
                    var status = await page.Request("status");
                    if (!Active) return;
                    if (status.Flag("routeDownloads") != requested) await page.ToggleRouting(status);
                    await Read();
                });
            };
        }

        internal FrameworkElement Editor(TextBox field, string title)
        {
            bool remote = field == Remote;
            var draft = remote ? drafts.Remote : drafts.Local;
            var apply = new Button { Content = "確定" };
            var browse = new Button { Content = "選ぶ" };
            var clear = new Button { Content = "解除" };
            var row = ImportRow(field, ImportButtons(apply, browse, clear), 440);
            field.TextWrapping = TextWrapping.Wrap;
            field.MaxHeight = 100;
            field.VerticalAlignment = VerticalAlignment.Center;
            field.IsSpellCheckEnabled = false;
            AutomationProperties.SetName(field, title);
            AutomationProperties.SetName(browse, title + "を選ぶ");
            AutomationProperties.SetName(clear, "リモートライブラリの設定を解除");
            bool edited = false;
            void Update()
            {
                field.IsEnabled = browse.IsEnabled = ready && !saving;
                if (field.Text != draft.Text) field.Text = draft.Text;
                ToolTipService.SetToolTip(field, draft.Saved.Length == 0 ? "未設定" : "現在の設定　" + draft.Saved);
                apply.Visibility = If(draft.Changed);
                apply.IsEnabled = field.IsEnabled && draft.CanApply;
                apply.Content = remote && draft.Text.Trim().Length == 0 ? "解除する" : "確定";
                AutomationProperties.SetName(apply, title + "を" + apply.Content);
                clear.Visibility = If(remote && draft.Saved.Length > 0 && !draft.Changed);
                clear.IsEnabled = field.IsEnabled;
            }
            UpdateEditors += Update;
            var input = field.WatchFilter(value =>
            {
                if (!ready || saving || !Active || value == draft.Text) return;
                draft.Text = value;
                edited = true;
                Update();
            });
            void Commit(bool pick = false, bool remove = false)
            {
                if (!Active || !ready || saving || page.busy || input.Composing ||
                    !pick && !remove && !draft.CanApply) return;
                edited = false;
                page.LiveWork(title, async () =>
                {
                    saving = true;
                    UpdateEditors?.Invoke();
                    try
                    {
                        if (pick)
                        {
                            if (await page.PickImportPath(true) is not { Length: > 0 } path || !Active) return;
                            draft.Text = path;
                        }
                        var target = remove ? "" : draft.Target();
                        if (target == draft.Saved) { draft.Reset(target); return; }
                        if (remote && target.Length == 0 && !await page.ConfirmLive("リモートライブラリの設定を解除",
                            "リモートの設定を解除しますか？ 保存済みのファイルは残ります。", "解除する")) return;
                        if (!remote && IsTrial && Routing.IsOn && !await page.ConfirmLive("ライブラリのフォルダを変更",
                            $"変更先\n{target}\n\n自動整理がオフになります。登録済みのファイルは移動しません。", "変更してスキャン")) return;
                        if (!Active) return;
                        await SavePath(draft, target, remote);
                    }
                    finally
                    {
                        saving = false;
                        if (Active) UpdateEditors?.Invoke();
                    }
                });
            }
            apply.Click += (_, _) => Commit();
            browse.Click += (_, _) => Commit(pick: true);
            clear.Click += (_, _) => Commit(remove: true);
            field.PreviewKeyDown += (_, e) =>
            {
                if (input.Composing) return;
                if (e.Key == VirtualKey.Enter)
                {
                    e.Handled = true;
                    Commit();
                }
                else if (e.Key == VirtualKey.Escape && draft.Changed)
                {
                    e.Handled = true;
                    edited = false;
                    draft.Reset(draft.Saved);
                    Update();
                }
            };
            // A remote path requires an explicit choice. Local focus changes
            // within the same row (including the native picker) must not save twice.
            if (!remote) field.LostFocus += (_, _) =>
            {
                if (!edited || input.Composing || saving || !Active) return;
                field.DispatcherQueue.TryEnqueue(() =>
                {
                    if (!edited || !Active || !field.IsLoaded || field.XamlRoot == null || input.Composing) return;
                    var focus = FocusManager.GetFocusedElement(field.XamlRoot) as DependencyObject;
                    if (focus == null) return;
                    while (focus != null && focus != row) focus = VisualTreeHelper.GetParent(focus);
                    if (focus == null) Commit();
                });
            };
            Update();
            return row;
        }

        private async Task SavePath(FolderDraft draft, string target, bool remote)
        {
            var current = await page.Request("status");
            if (!Active) return;
            if (current.Text(remote ? "remote" : "folder") != draft.Saved ||
                !remote && current.Flag("routeDownloads") != Routing.IsOn)
            {
                await Read();
                throw new InvalidOperationException("保存先または自動整理の設定が変わりました。現在の設定を確認してください。");
            }
            if (remote)
            {
                await page.SaveRemotePath(draft.Saved, target, draft);
                return;
            }
            var saved = await host.Send(new JsonObject { ["op"] = "folder", ["path"] = target });
            draft.Reset(target);
            if (page.client != owner || owner.Host != host) return;
            page.liveFolder = target;
            if (saved.Flag("routeDisabled")) DisplayRouting(false);
            page.LiveMessage("保存先フォルダをスキャンしています…", InfoBarSeverity.Informational);
            try { await page.ScanLibraryFolder(false, saved.Flag("routeDisabled")); }
            catch (Exception)
            {
                await Read();
                throw new InvalidOperationException("保存先は変更しました。スキャン結果を確認できません。インポート画面で保存先を再スキャンしてください。");
            }
        }

        private void DisplayRouting(bool value)
        {
            rendering = true;
            try { Routing.IsOn = value; }
            finally { rendering = false; }
        }

        internal void CancelRead()
        {
            var prior = pending;
            pending = null;
            prior?.Cancel();
        }

        internal async Task Read()
        {
            if (!Active) return;
            CancelRead();
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            pending = deadline;
            bool Current() => pending == deadline && Active;
            Retry.IsEnabled = Routing.IsEnabled = false;
            ready = false;
            UpdateEditors?.Invoke();
            Feedback.Text = "保存先を確認しています…";
            Feedback.Visibility = Visibility.Visible;
            try
            {
                // Cancel a queued request. For a sent request, stop waiting in the UI
                // while DesktopHost still drains the reply in protocol order.
                var status = await host.Send(new JsonObject { ["op"] = "status" }, deadline.Token)
                    .WaitAsync(deadline.Token);
                if (!Current()) return;
                deadline.Token.ThrowIfCancellationRequested();
                var folder = status.GetProperty("folder").GetString();
                var remote = status.GetProperty("remote").GetString();
                bool enabled = status.GetProperty("routeDownloads").GetBoolean();
                bool listening = status.GetProperty("listening").GetBoolean();
                drafts.Local.Read(folder ?? "");
                drafts.Remote.Read(remote ?? "");
                Feedback.Visibility = Visibility.Collapsed;
                ready = true;
                UpdateEditors?.Invoke();
                DisplayRouting(enabled);
                Routing.IsEnabled = listening && (enabled || !string.IsNullOrEmpty(folder));
                Retry.Visibility = Visibility.Collapsed;
            }
            catch (Exception)
            {
                if (!Current()) return;
                Feedback.Text = deadline.IsCancellationRequested
                    ? "保存先と自動整理の設定を10秒以内に読み込めませんでした。"
                    : "保存先と自動整理の設定を読み込めませんでした。";
                Retry.IsEnabled = true;
                Retry.Visibility = Visibility.Visible;
            }
            finally
            {
                if (pending == deadline) pending = null;
            }
        }
    }
}
