using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Windows.Storage.Pickers;
#if WINDOWS
using Windows.ApplicationModel.DataTransfer;
using Windows.Storage;
#endif
using System.Text;

namespace LibManor;

public sealed partial class MainPage
{
    private string LibraryLabel => IsTrial ? "Windows 試用版" : client.Host != null ? "連携ライブラリ" : workspace.State.Sample ? "見本データ" :
        client.DatabasePath == LibraryClient.Imports().DatabasePath ? "取り込み用ライブラリ" : "2.x のコピー";

    private sealed record FileOption(ImportMatch Match)
    {
        public override string ToString() => $"{Match.Title}\n{Match.Relative}　{Match.Bytes:N0} バイト";
    }

    private async Task<string?> PickImportPath(bool folder)
    {
        if (folder)
        {
            var picker = new FolderPicker();
            picker.FileTypeFilter.Add("*");
#if WINDOWS
            WinRT.Interop.InitializeWithWindow.Initialize(picker, pickerOwner);
#endif
            return (await picker.PickSingleFolderAsync())?.Path;
        }
        var file = new FileOpenPicker();
        file.FileTypeFilter.Add(".json");
#if WINDOWS
        WinRT.Interop.InitializeWithWindow.Initialize(file, pickerOwner);
#endif
        return (await file.PickSingleFileAsync())?.Path;
    }

    private static string LocalImportPath(string value)
    {
        var path = value.Trim().Trim('"');
        if (!Path.IsPathFullyQualified(path) || path.StartsWith(@"\\") || path.StartsWith("//"))
            throw new InvalidOperationException("ローカルの絶対パスを指定してください。");
        return path;
    }

    private static bool PastedJson(string input)
    {
        var text = input.AsSpan().TrimStart();
        if (!text.IsEmpty && text[0] == '\uFEFF') text = text[1..].TrimStart();
        return !text.IsEmpty && text[0] is '{' or '[';
    }

    private static async Task<string> ReadImport(string input)
    {
        if (PastedJson(input)) return input.TrimStart().TrimStart('\uFEFF');
        if (string.IsNullOrWhiteSpace(input)) throw new InvalidOperationException("JSON ファイルを選ぶか、内容を貼り付けてください。");
        var path = LocalImportPath(input);
        if (!string.Equals(Path.GetExtension(path), ".json", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("拡張子が .json のファイルを選んでください。");
        try
        {
            return await Task.Run(async () =>
            {
                await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
                if (stream.Length > 64 * 1024 * 1024)
                    throw new InvalidOperationException("JSON は 64 MB 以下に分けてください。");
                var bytes = new byte[checked((int)stream.Length)];
                await stream.ReadExactlyAsync(bytes);
                return new UTF8Encoding(false, true).GetString(bytes);
            });
        }
        catch (DecoderFallbackException)
        {
            throw new InvalidOperationException("UTF-8 で保存した JSON ファイルを選んでください。");
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw new InvalidOperationException("JSON ファイルを読み取れません。ファイルの場所と読み取り権限を確認してから、選び直してください。");
        }
    }

    private void SwitchLibrary(LibraryClient next, LibraryState state)
    {
        var updated = new Workspace();
        updated.Update(state);
        FlushPreferences();
        libraryView = new();
        editingSetId = null;
        editingFolderId = null;
        ClearProductDrag();
        maximized = filtersOpen = details = false;
        ClearLargePreview();
        browseStates.Clear();
        if (client.Host != next.Host) client.Host?.Dispose();
        ResetNotices();
        pendingImportChecks.Clear();
        client = next;
#if WINDOWS
        Presence?.SetSyncSummary(next.Host?.SyncTrayLabel);
#endif
        ShowClassification();
        projectSource = null;
        orders = new();
        purchaseRead = new();
        downloads.Clear();
        refreshDownloads = null;
        hiddenProjects = [];
        openPending = externalChange = false;
        Notice.ClearValue(InfoBar.ActionButtonProperty);
        Notice.IsOpen = false;
        workspace = updated;
        LoadPreferences();
        history.Clear();
        future.Clear();
        SetSource(new(next.Host != null ? Screen.Import : state.Items.Length > 0 ? Screen.Assets : state.Worlds.Length > 0 ? Screen.Worlds :
            state.Avatars.Length > 0 ? Screen.Avatars : Screen.Assets));
        Refresh();
        DiscoverPinnedProjects();
        if (state.Report is { Applied: true } report)
        {
            LiveMessage(report.Matches.Length > 0
                ? $"{report.Matches.Length} 件のファイルを結び付けました。元のファイルは移動していません。"
                : $"取り込みが完了しました。{report.Summary}");
        }
    }

    private FrameworkElement ImportPage()
    {
        var body = new StackPanel { Spacing = 14, Padding = new Thickness(0, 0, 12, 24) };
        var page = new ScrollViewer { Content = body, HorizontalContentAlignment = HorizontalAlignment.Stretch,
            HorizontalScrollMode = ScrollMode.Disabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled };
        if (client.Host == null) body.Children.Add(Paragraph("インポート", 23));
        var imports = LibraryClient.Imports();
        var progress = new ProgressBar { IsIndeterminate = true, Visibility = Visibility.Collapsed };
        var message = Paragraph("");
        message.Visibility = Visibility.Collapsed;
        body.Children.Add(progress);
        body.Children.Add(message);
        var fields = new StackPanel { Spacing = 12 };
        body.Children.Add(fields);

        async Task Run(string status, Func<Task> work)
        {
            if (busy) return;
            busy = true;
            fields.IsHitTestVisible = false;
            message.Text = status;
            message.Visibility = progress.Visibility = Visibility.Visible;
            try
            {
                await work();
                message.Visibility = Visibility.Collapsed;
            }
            catch (Exception ex)
            {
                message.Text = ex is InvalidOperationException ? ex.Message :
                    "読み込めませんでした。ファイルの形式、場所、アクセス権を確認してください。";
                page.ChangeView(null, 0, null, true);
            }
            finally
            {
                progress.Visibility = Visibility.Collapsed;
                fields.IsHitTestVisible = true;
                busy = false;
            }
        }

        Button ActionButton(string text, Func<Task> act, bool primary = false)
        {
            var button = new Button { Content = text };
            if (primary) button.Style = (Style)Application.Current.Resources["PrimaryButtonStyle"];
            button.Click += async (_, _) => await act();
            return button;
        }

        TextBox Source(StackPanel host, string hint, bool folder)
        {
            var row = new Grid { ColumnSpacing = 8 };
            row.ColumnDefinitions.Add(new());
            row.ColumnDefinitions.Add(new() { Width = GridLength.Auto });
            var input = new TextBox { PlaceholderText = hint, MaxHeight = 96, AcceptsReturn = !folder,
                TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Top };
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(input, hint);
#if WINDOWS
            input.AllowDrop = true;
            input.DragOver += (_, e) =>
            {
                if (!e.DataView.Contains(StandardDataFormats.StorageItems)) return;
                e.AcceptedOperation = DataPackageOperation.Copy;
                e.Handled = true;
            };
            input.Drop += async (_, e) =>
            {
                if (!e.DataView.Contains(StandardDataFormats.StorageItems)) return;
                e.Handled = true;
                var deferred = e.GetDeferral();
                try
                {
                    await Run("ドロップした項目を確認しています…", async () =>
                    {
                        var entries = await e.DataView.GetStorageItemsAsync();
                        if (entries.Count != 1 || (folder ? entries[0] is not StorageFolder :
                            entries[0] is not StorageFile file || !file.FileType.Equals(".json", StringComparison.OrdinalIgnoreCase)))
                            throw new InvalidOperationException(folder ? "フォルダーを1つ指定してください。" : "JSON ファイルを1つ指定してください。");
                        input.Text = LocalImportPath(entries[0].Path);
                    });
                }
                finally { deferred.Complete(); }
            };
#endif
            var browse = ActionButton(folder ? "フォルダーを選択" : "ファイルを選択", () =>
                Run("選択しています…", async () =>
                {
                    if (await PickImportPath(folder) is { Length: > 0 } path) input.Text = path;
                }));
            Grid.SetColumn(browse, 1);
            row.Children.Add(input);
            row.Children.Add(browse);
            host.Children.Add(row);
            return input;
        }

        async Task Open(LibraryClient library)
        {
            var state = await library.LoadAsync();
            if (page.IsLoaded) SwitchLibrary(library, state);
        }

        if (client.Host != null)
        {
            LiveImport(page, fields, () => Run("読み込み中…", () => Open(new LibraryClient())));
            return page;
        }
        fields.Children.Add(Paragraph("BOOTH・Unity 連携", 18));
        fields.Children.Add(Paragraph("拡張機能による新着確認、購入履歴、ファイル整理、Unity を利用できます。連携用データは 2.x と見本から独立しています。"));
        fields.Children.Add(ActionButton("連携ライブラリを開く", () => Run("連携ライブラリを開いています…", async () =>
        {
            var next = CreateLiveClient();
            try { await Open(next); }
            finally { if (client != next) next.Host?.Dispose(); }
        }), true));
        var current = client.DatabasePath == imports.DatabasePath;
        fields.Children.Add(Paragraph(current ? "取り込み用ライブラリを表示中" :
            "取り込み先は Uno 専用です。見本や 2.x のライブラリには書き込みません。"));
        var open = ActionButton("取り込み済みのライブラリを開く", () => Run("読み込み中…", () => Open(imports)));
        open.Visibility = If(!current && File.Exists(imports.DatabasePath));
        fields.Children.Add(open);
        fields.Children.Add(Paragraph("BOOTH の書き出し JSON", 18));
        fields.Children.Add(Paragraph("商品 ID が同じものはまとめます。確認してから商品と配布ファイルの情報を登録します。"));
        var json = Source(fields, "JSON ファイルのパス、または JSON を貼り付け", false);
        var check = ActionButton("取り込み内容を確認", () => Run("商品を確認しています…", async () =>
        {
            var text = await ReadImport(json.Text);
            var report = (await imports.ImportAsync(text)).Report!;
            if (!page.IsLoaded) return;
            var panel = new StackPanel { Spacing = 10 };
            panel.Children.Add(Paragraph(report.Summary));
            foreach (var example in report.Examples) panel.Children.Add(Paragraph(example));
            foreach (var warning in report.Warnings) panel.Children.Add(Paragraph(warning));
            var dialog = new ContentDialog
            {
                XamlRoot = XamlRoot, Title = "取り込み内容の確認",
                Content = new ScrollViewer { Content = panel, MaxHeight = 360 },
                PrimaryButtonText = report.Added + report.Updated > 0 ? "取り込む" : "一覧を開く",
                CloseButtonText = "キャンセル"
            };
            message.Text = report.Summary;
            progress.Visibility = Visibility.Collapsed;
            if (await dialog.ShowAsync() != ContentDialogResult.Primary || !page.IsLoaded) return;
            if (report.Added + report.Updated == 0) { await Open(imports); return; }
            progress.Visibility = Visibility.Visible;
            message.Text = $"{report.Added + report.Updated} 件を取り込んでいます…";
            var state = await imports.ImportAsync(text, report.Revision);
            if (page.IsLoaded) SwitchLibrary(imports, state);
            else if (client.DatabasePath == imports.DatabasePath) { workspace.Update(state); Refresh(); }
        }), true);
        fields.Children.Add(check);
        fields.Children.Add(Paragraph("PC のファイルを結び付ける", 18));
        fields.Children.Add(Paragraph("取り込み済みの商品と、サブフォルダー内のファイルを名前とサイズで照合します。ファイルのコピーや移動は行いません。"));
        var folder = Source(fields, "配布ファイルのあるフォルダー", true);
        fields.Children.Add(ActionButton("照合する", () => Run("ファイルを照合しています…", async () =>
        {
            if (!File.Exists(imports.DatabasePath)) throw new InvalidOperationException("先に商品を JSON から取り込んでください。");
            var root = LocalImportPath(folder.Text);
            var report = (await imports.MatchAsync(root)).Report!;
            if (!page.IsLoaded) return;
            progress.Visibility = Visibility.Collapsed;
            var chosen = await ChooseFiles(report);
            if (chosen.Length == 0 || !page.IsLoaded) return;
            progress.Visibility = Visibility.Visible;
            message.Text = $"{chosen.Length} 件を再確認して結び付けています…";
            var state = await imports.MatchAsync(root, report.Revision, chosen);
            if (page.IsLoaded) SwitchLibrary(imports, state);
            else if (client.DatabasePath == imports.DatabasePath) { workspace.Update(state); Refresh(); }
        })));

        var copy = new StackPanel { Spacing = 10 };
        copy.Children.Add(Paragraph("2.x のバックアップを library-copy.sqlite として置いたフォルダーを指定します。初回のみ読み込み、変更は開発用データに保存します。"));
        var directory = Source(copy, "検証用フォルダー", true);
        copy.Children.Add(ActionButton("コピーを開く", () => Run("コピーを読み込んでいます…", async () =>
        {
            var path = LocalImportPath(directory.Text);
            if (!File.Exists(Path.Combine(path, "library-copy.sqlite")) && !File.Exists(Path.Combine(path, "uno-review.sqlite")))
                throw new InvalidOperationException("library-copy.sqlite または uno-review.sqlite があるか確認してください。");
            await Open(new LibraryClient(path));
        })));
        fields.Children.Add(new Expander { Header = "2.x のライブラリを開く", Content = copy,
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch });
        fields.Children.Add(ActionButton("起動時のライブラリに戻す", () => Run("読み込み中…", () => Open(new LibraryClient()))));
        return page;
    }

    private async Task<ImportMatch[]> ChooseFiles(ImportReport report)
    {
        var panel = new StackPanel { Spacing = 8 };
        panel.Children.Add(Paragraph($"候補 {report.Matches.Length} 件　結び付け済み {report.Unchanged} 件　スキップ {report.Skipped} 件"));
        if (report.Warnings.Length > 0)
            panel.Children.Add(new ScrollViewer { Content = Paragraph(string.Join("\n", report.Warnings)), MaxHeight = 88 });
        var list = new ListView { SelectionMode = ListViewSelectionMode.Multiple, MaxHeight = 292,
            ItemsSource = report.Matches.Select(m => new FileOption(m)).ToArray() };
        var dialog = new ContentDialog { XamlRoot = XamlRoot, Title = "結び付けるファイルを選択", Content = panel, CloseButtonText = "閉じる" };
        if (report.Matches.Length > 0)
        {
            var all = new CheckBox { Content = "候補をすべて選択" };
            all.Click += (_, _) =>
            {
                if (all.IsChecked != true) { list.SelectedItems.Clear(); return; }
#if WINDOWS
                list.SelectAll();
#else
                foreach (var row in list.Items)
                    if (!list.SelectedItems.Contains(row)) list.SelectedItems.Add(row);
#endif
            };
            dialog.IsPrimaryButtonEnabled = false;
            dialog.PrimaryButtonText = "結び付ける";
            list.SelectionChanged += (_, _) =>
            {
                int count = list.SelectedItems.Count;
                all.IsChecked = count == report.Matches.Length;
                dialog.IsPrimaryButtonEnabled = count > 0;
                dialog.PrimaryButtonText = $"{count} 件を結び付ける";
            };
            panel.Children.Add(all);
            panel.Children.Add(list);
        }
        if (await dialog.ShowAsync() != ContentDialogResult.Primary) return [];
        return list.SelectedItems.OfType<FileOption>().Select(row => row.Match).ToArray();
    }
}
