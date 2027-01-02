using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using System.Text.Json;

namespace LibManor;

public sealed partial class MainPage
{
    private Action? clearPreview;

    private void ClearLargePreview()
    {
        previewInstalls?.Stop();
        previewInstalls = null;
        hidePendingInstalls = null;
        var stop = clearPreview;
        clearPreview = null;
        stop?.Invoke();
    }

    private bool PreviewHidden(Asset item) =>
        item.IsAdult && (client.Host == null || !workspace.State.ShowAdultImages);

    private void OpenImageSettings() => Navigate(new(Screen.Settings, "adult-images"));

    // The artwork and footer use the same scoped navigation. The title still
    // exposes the full product or project menu, including the other editions.
    private MenuFlyout PreviewImageMenu(Asset item, Action? files, string filesLabel, int revision)
    {
        var menu = new MenuFlyout();
        void Add(string label, Action action) => ActionItem(menu, label, () =>
        {
            if (details && panel == Panel.Preview && panelRevision == revision) action();
        });
        if (client.Host != null && PreviewHidden(item)) Add("画像の表示設定を開く", OpenImageSettings);
        var url = BoothProductUrl(item);
        if (url != null) Add("BOOTH で開く", () => OpenBoothProduct(item));
        if (files != null) Add(filesLabel, files);
        if (menu.Items.Count != 0) menu.Items.Add(new MenuFlyoutSeparator());
        Add("商品名をコピー", () => CopyLibraryText("商品名", item.Title));
        if (url != null) Add("BOOTH URL をコピー", () => CopyLibraryText("BOOTH URL ", url));
        if (item.Shop.Length > 0) Add("ショップ名をコピー", () => CopyLibraryText("ショップ名", item.Shop));
        Add("商品ID をコピー", () => CopyLibraryText("商品ID ", item.Id));
        return menu;
    }

    private Action PreviewFilesAction(Asset item)
    {
        if (client.Host == null) return PanelFilesAction(item);
        const string label = "ファイルタブで見る";
        var scope = ExplorerEntry.From(PanelFileMatch(item));
        if (PanelProject(item) is { } project)
        {
            // A project can restrict the package inside a ZIP. Keep that selection
            // even when the user enters the archive through the preview footer.
            return () => LiveWork(label, async () =>
            {
                int revision = panelRevision;
                var filter = PreviewTarget(item);
                void Files() => ShowPanelProduct(item, Panel.Files, target: filter, project: project);
                if (filter is { Preferred: null } || filter == null && scope is not [{ Folder: false }])
                {
                    Files();
                    return;
                }
                var config = workspace.State.RemoteConfigured && scope is not [{ Saved: true }] ? await Request("status") : default;
                if (!details || revision != panelRevision || PreviewTarget(item) != filter) return;
                var listing = await FileChoices(item.Id, config);
                if (!details || revision != panelRevision || PreviewTarget(item) != filter) return;
                var rows = project.Files(listing.EnumerateArray().ToArray());
                if (filter != null)
                {
                    if (filter.Archive(listing) is not { } chosen) { Files(); return; }
                    rows = rows.Where(row => row.Equals(chosen)).ToArray();
                }
                if (rows is [var file])
                {
                    if (file.Text("stamp") != "" && FilePlace.IsArchive(file.Text("path")))
                    {
                        await BrowseSavedArchive(item.Id, file, origin: project);
                        return;
                    }
                    if (file.Flag("copyAllowed") && ProjectTransfer.IsRemoteSource(file) && FilePlace.IsArchive(file.Text("remotePath")))
                    {
                        await BrowseSavedArchive(item.Id, file, config.Text("remote"), project);
                        return;
                    }
                }
                Files();
            }, compact: true);
        }
        if (scope is [{ Folder: true } folderEntry])
            return () =>
            {
                if (PreviewTarget(item) is { } filter) ShowPanelProduct(item, Panel.Files, target: filter);
                else LiveWork(label, () => ShowProductFile(item, folderEntry.Name, FileMenuSource.Folder), compact: true);
            };
        // The footer is built before the user narrows the preview. Look up
        // the current choice when either the footer or image menu is used.
        if (scope.Length > 0 && (scope.Length != 1 || scope[0].Ambiguous || !FilePlace.IsArchive(scope[0].Name)))
        {
            if (scope.Length == 1) return PanelFilesAction(item);
            var list = PanelFilesAction(item);
            return () =>
            {
                if (PreviewTarget(item) is { Preferred: { } edition } filter && FilePlace.IsArchive(edition.Name))
                    OpenArchive(filter);
                else list();
            };
        }
        return () => OpenArchive(PreviewTarget(item));

        bool StillUnique(JsonElement listing, FilePanelTarget filter, JsonElement match)
        {
            var query = new LibrarySearch(filter.Name);
            var rows = ExplorerEntry.ForStatus(listing.EnumerateArray().ToArray(), item.FolderNames, scope).Files;
            return rows.Where(file => FileActionFilter.Matches(file, query, filter.Scope, item.Title))
                .Take(2).ToArray() is [var only] && only.Equals(match);
        }

        void OpenArchive(FilePanelTarget? filtered) => LiveWork(label, async () =>
        {
            int revision = panelRevision;
            bool Current() => details && panel == Panel.Preview && revision == panelRevision && PreviewTarget(item) == filtered;
            if (filtered is { Preferred: null })
            {
                ShowPanelProduct(item, Panel.Files, target: filtered);
                return;
            }
            var config = workspace.State.RemoteConfigured && scope is not [{ Saved: true }] ? await Request("status") : default;
            if (!Current()) return;
            var listing = await FileChoices(item.Id, config);
            if (!Current()) return;
            if (filtered != null)
            {
                // Never use the product's first ZIP after a narrower preview selection.
                if (filtered.Archive(listing) is { } match && !match.Flag("ambiguous") && StillUnique(listing, filtered, match))
                {
                    if (match.Text("stamp") != "" && FilePlace.IsArchive(match.Text("path")))
                    {
                        await BrowseSavedArchive(item.Id, match);
                        return;
                    }
                    if (match.Flag("copyAllowed") && ProjectTransfer.IsRemoteSource(match) && FilePlace.IsArchive(match.Text("remotePath")))
                    {
                        await BrowseSavedArchive(item.Id, match, config.Text("remote"));
                        return;
                    }
                }
                ShowPanelProduct(item, Panel.Files, target: filtered);
                return;
            }
            var files = listing.EnumerateArray().ToArray();
            if (scope is [var entry])
            {
                var matched = ExplorerEntry.ForStatus(files, item.FolderNames, scope).Files;
                if (matched is [var file])
                {
                    if (entry.Saved && file.Text("stamp") != "" && FilePlace.IsArchive(file.Text("path")))
                    {
                        await BrowseSavedArchive(item.Id, file);
                        return;
                    }
                    if (entry.Probe && ProjectTransfer.IsRemoteSource(file) && FilePlace.IsArchive(file.Text("remotePath")))
                    {
                        await BrowseSavedArchive(item.Id, file, config.Text("remote"));
                        return;
                    }
                }
                ShowPanelProduct(item, Panel.Files);
                return;
            }
            var local = files.Where(f => f.Text("stamp") != "" && f.Text("path") != "").ToArray();
            var archive = local.FirstOrDefault(f => FilePlace.IsArchive(f.Text("path")));
            if (archive.Text("path") != "")
            {
                await BrowseSavedArchive(item.Id, archive);
                return;
            }
            var remote = ProjectTransfer.RemoteSources(files).FirstOrDefault(f => FilePlace.IsArchive(f.Text("remotePath")));
            if (remote.Text("remotePath") != "")
            {
                await BrowseSavedArchive(item.Id, remote, config.Text("remote"));
                return;
            }
            if (local.Length > 0 && Path.GetDirectoryName(local[0].Text("path")) is { Length: > 0 } folder)
            {
                await BrowseSavedFile(new(folder));
                return;
            }
            if (item.FolderNames.Length > 0)
            {
                var folders = await Request("productFolders", item.Id);
                if (!Current()) return;
                var path = ProjectTransfer.MatchingFiles(folders, null, item.FolderNames).FirstOrDefault().Text("path");
                if (Path.IsPathFullyQualified(path))
                {
                    await BrowseSavedFile(new(path));
                    return;
                }
            }
            ShowPanelProduct(item, Panel.Files);
        }, compact: true);
    }

    private static bool LocalPicture(string? path, out Uri uri)
    {
        uri = null!;
        if (string.IsNullOrWhiteSpace(path) || !Path.IsPathFullyQualified(path) ||
            !Uri.TryCreate(path, UriKind.Absolute, out var local) || !local.IsFile || local.IsUnc) return false;
        uri = local;
        return true;
    }

    // Keep the previous layer in place until the next image has decoded.
    // A late thumbnail failure must not replace a successful large preview.
    private Border PreviewArt(StackPanel info, Asset item, int revision)
    {
        var letter = InspectorHeading(ExplorerLabels.ArtworkInitial(item.Title), 48);
        letter.HorizontalAlignment = HorizontalAlignment.Center;
        letter.VerticalAlignment = VerticalAlignment.Center;
        letter.IsTextSelectionEnabled = false;
        var frame = new Border { CornerRadius = new(8), Child = letter, Height = 208,
            Background = (Brush)Application.Current.Resources["ArtworkBrush"] };
        BindProductDrag(frame, item);
        info.Children.Add(frame);

        if (PreviewHidden(item))
        {
            info.Children.Add(InspectorNote("年齢制限のある商品の画像は非表示です。"));
            if (client.Host != null) info.Children.Add(LiveButton("画像の表示設定を開く", OpenImageSettings));
            return frame;
        }

        var host = client.Host;
        var note = InspectorNote("");
        note.Visibility = Visibility.Collapsed;
        info.Children.Add(note);
        void Status(string message)
        {
            note.Text = message;
            note.Visibility = If(message.Length != 0);
        }

        var source = new CancellationTokenSource();
        var token = source.Token;
        clearPreview = () =>
        {
            source.Cancel();
            source.Dispose();
            frame.Child = letter;
            Status("");
        };
        bool Current() => !token.IsCancellationRequested && details && panel == Panel.Preview &&
            panelRevision == revision && client.Host == host && !PreviewHidden(item);
        if (LocalPicture(item.Thumbnail, out var thumbUri))
        {
            var thumb = new Image { Stretch = Stretch.Uniform };
            AutomationProperties.SetName(thumb, item.Title + " のサムネイル");
            frame.Child = thumb;
            thumb.ImageFailed += (_, _) =>
            {
                if (!Current() || frame.Child != thumb) return;
                frame.Child = letter;
                if (note.Text != "読み込み中") Status("");
            };
            thumb.Source = new BitmapImage { DecodePixelWidth = 720, UriSource = thumbUri };
        }
        if (host != null) _ = Load();
        return frame;

        async Task Load()
        {
            try
            {
                var path = await host!.PreviewAsync(item.Id, () =>
                {
                    if (Current()) Status("読み込み中");
                }, token);
                if (!Current()) return;
                if (LocalPicture(path, out var uri) && Path.GetFileNameWithoutExtension(uri.LocalPath) == item.Id)
                {
                    var picture = new BitmapImage { CreateOptions = BitmapCreateOptions.IgnoreImageCache };
                    using var stream = await (await Windows.Storage.StorageFile.GetFileFromPathAsync(uri.LocalPath)).OpenReadAsync();
                    if (!Current()) return;
#if WINDOWS
                    // Bound the long edge, including portrait and panoramic images.
                    var decoder = await Windows.Graphics.Imaging.BitmapDecoder.CreateAsync(stream);
                    if (decoder.PixelWidth >= decoder.PixelHeight)
                        picture.DecodePixelWidth = (int)Math.Min(1440u, decoder.PixelWidth);
                    else picture.DecodePixelHeight = (int)Math.Min(1440u, decoder.PixelHeight);
                    stream.Seek(0);
#else
                    picture.DecodePixelWidth = 1440;
#endif
                    if (!Current()) return;
                    await picture.SetSourceAsync(stream);
                    if (!Current()) return;
                    if (picture.PixelWidth > 0 && picture.PixelHeight > 0)
                    {
                        var image = new Image { Stretch = Stretch.Uniform, Source = picture };
                        AutomationProperties.SetName(image, item.Title + " の大きい画像");
                        frame.Child = image;
                        Status("");
                        return;
                    }
                }
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception) { /* Missing or undecodable images leave the thumbnail in place. */ }
            if (Current()) Status(frame.Child is Image ?
                "大きい画像は表示できないため、小さい画像を出しています。" : "");
        }
    }

    private static void PreviewTitle(StackPanel info, Asset item)
    {
        info.Children.Add(InspectorHeading(item.Title, 16));
        if (!item.IsFree && !item.Unpublished && !item.IsAdult) return;
        var labels = new CommandStrip { Spacing = 5 };
        void Badge(string name) => labels.Children.Add(new Border
        {
            Child = Paragraph(name, 12), Background = (Brush)Application.Current.Resources["ArtworkBrush"],
            Padding = new(6, 2, 6, 2), CornerRadius = new(5)
        });
        if (item.Unpublished) Badge("非公開");
        if (item.IsFree) Badge("無料");
        if (item.IsAdult) Badge("R-18");
        info.Children.Add(labels);
    }
}
