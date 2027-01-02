using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed partial class TrialHistoryView
    {
        internal enum PhotoMode { Timeline, Compare, Album, List }
        private PhotoMode? photoMode;
        private PhotoMode returnTo = PhotoMode.Timeline;
        private string photoAvatar = "", leftPhoto = "", rightPhoto = "";
        private JsonElement[] historyPhotos = [];
        private int photoAngle, timelineFilter, albumFilter, photoOffset, compareRevision;
        private string scrubId = "";
        private bool scrubbing;
        private bool collapseLooks = true;
        private Dictionary<string, int> expandedLooks = new();
        private double beforeCompare;
        private double? restorePhotoOffset;

        private static string AvatarLabel(JsonElement avatar) =>
            avatar.Text("displayName") is { Length: > 0 } name ? InspectionDisplay.Label(name) : "改変アルバム";

        private static string PhotoLabel(JsonElement item)
        {
            string kind = item.Flag("uncapturedPoint") ? "未撮影" :
                item.Text("kind") == "manual_photo" ? "お気に入り写真" : "自動撮影";
            string point = item.Text("pointId") != "" && item.TryGetProperty("generation", out var generation)
                && generation.ValueKind == JsonValueKind.Number ? $"　世代 {item.Number("generation")}" : "";
            return $"{HistoryTime(item.Text("capturedAt"))}{point}　{kind}";
        }

        private async Task LoadVisuals(StackPanel area, StackPanel records, JsonElement[] points, int ticket)
        {
            bool Current() => Active && ticket == revision;
            area.Children.Add(InspectorNote("見た目の履歴を確認しています…"));
            try
            {
                var photos = await Send("visuals");
                if (!Current()) return;
                if (!photos.TryGetProperty("items", out var items) || items.ValueKind != JsonValueKind.Array ||
                    !photos.TryGetProperty("avatars", out var avatars) || avatars.ValueKind != JsonValueKind.Array)
                    throw new InvalidOperationException("写真の一覧を確認できません。");
                area.Children.Clear();
                VisualViews(area, records, points, photos, ticket);
                if (restorePhotoOffset is { } offset)
                {
                    restorePhotoOffset = null;
                    page.DispatcherQueue.TryEnqueue(() =>
                    {
                        if (!Current() || !area.IsLoaded) return;
                        area.UpdateLayout();
                        page.CurrentScroll()?.ChangeView(null, offset, null, true);
                    });
                }
            }
            catch (Exception error)
            {
                if (!Current()) return;
                records.Visibility = Visibility.Visible;
                area.Children.Clear();
                area.Children.Add(InspectorNote("見た目の履歴を開けません。"
                    + (error is InvalidOperationException ? error.Message : "「読み直す」で再試行できます。")));
                area.Children.Add(VisualSettingsButton(""));
            }
        }

        private void VisualViews(StackPanel area, StackPanel records, JsonElement[] points, JsonElement photos, int ticket)
        {
            var avatars = photos.Rows("avatars").Where(a => a.Text("avatarId") != "").DistinctBy(a => a.Text("avatarId")).ToArray();
            var items = photos.Rows("items").Where(i => i.Text("visualId") != "" && i.Text("avatarId") != "").ToArray();
            historyPhotos = items;
            Dictionary<string, JsonElement> LivePoints() => points.Where(p => p.Text("pointId") != "" && p.Text("status") != "missing")
                .GroupBy(p => p.Text("pointId")).Where(g => g.Count() == 1).ToDictionary(g => g.Key, g => g.First());
            int avatarIndex = Array.FindIndex(avatars, a => a.Text("avatarId") == photoAvatar);
            if (avatarIndex < 0)
            {
                avatarIndex = Array.FindIndex(avatars, a => a.Text("avatarId") == photos.Text("selectedAvatarId"));
                if (avatarIndex < 0 && avatars.Length > 0) avatarIndex = 0;
                photoAvatar = avatarIndex < 0 ? "" : avatars[avatarIndex].Text("avatarId");
                ClearComparison();
                photoOffset = 0;
            }

            bool hasItems = items.Length > 0;
            PhotoMode[] modes = hasItems ? [PhotoMode.Timeline, PhotoMode.Compare, PhotoMode.Album, PhotoMode.List]
                : [PhotoMode.Album, PhotoMode.List];
            var mode = photoMode ?? (hasItems ? PhotoMode.Timeline : PhotoMode.List);
            if (!modes.Contains(mode)) mode = PhotoMode.List;
            var regular = points.Count(p => p.Text("reason") != "working_backup");
            var labels = modes.Select(m => m switch
            {
                PhotoMode.Timeline => $"タイムライン　{items.Length:N0}", PhotoMode.Compare => "2時点比較",
                PhotoMode.Album => "アルバム", _ => $"一覧表示　{regular:N0}"
            }).ToArray();
            var nav = new BrowseControls.Choices("改変履歴の表示切替", labels, true, Array.IndexOf(modes, mode));
            var content = new StackPanel { Spacing = 9 };
            area.Children.Add(LibraryPages.Band(nav.Panel, VisualSettingsButton(photos.Text("storePath")), 735));
            area.Children.Add(content);
            bool Current() => Active && ticket == revision;
            void Switch(PhotoMode next)
            {
                if (!Current()) return;
                bool back = mode == PhotoMode.Compare && next == returnTo;
                if (next == PhotoMode.Compare && mode != PhotoMode.Compare)
                {
                    returnTo = mode;
                    beforeCompare = page.CurrentScroll()?.VerticalOffset ?? 0;
                }
                else if (!back) photoOffset = 0;
                mode = next;
                photoMode = mode;
                nav.Mark(Array.IndexOf(modes, mode));
                Draw();
                page.DispatcherQueue.TryEnqueue(() =>
                {
                    if (!Current() || !content.IsLoaded || mode != next) return;
                    if (back)
                    {
                        content.UpdateLayout();
                        page.CurrentScroll()?.ChangeView(null, beforeCompare, null, true);
                    }
                    else if (next != PhotoMode.Compare) ShowSection(nav.Panel);
                });
            }
            nav.Changed += choice => Switch(modes[choice]);

            void Draw()
            {
                if (!Current()) return;
                compareRevision++;
                records.Visibility = mode == PhotoMode.List ? Visibility.Visible : Visibility.Collapsed;
                content.Children.Clear();
                var scoped = items.Where(item => item.Text("avatarId") == photoAvatar).ToArray();
                if (!scoped.Any(item => item.Text("visualId") == leftPhoto)) ClearComparison();
                if (!scoped.Any(item => item.Text("visualId") == rightPhoto)) rightPhoto = "";
                var add = Action("お気に入り写真を追加…", () => AttachPhoto(avatars, LivePoints().Values.ToArray()));
                if (mode == PhotoMode.List)
                {
                    content.Children.Add(add);
                    return;
                }
                var attached = LivePoints();
                var avatar = avatarIndex < 0 ? default : avatars[avatarIndex];
                var avatarPicker = new ComboBox
                {
                    ItemsSource = avatars.Select(a => $"{AlbumName(a)}　{a.Number("recordCount"):N0} 件").ToArray(),
                    SelectedIndex = avatarIndex, HorizontalAlignment = HorizontalAlignment.Stretch
                };
                AutomationProperties.SetName(avatarPicker, "アバターを切り替え");
                avatarPicker.SelectionChanged += (_, _) =>
                {
                    int index = avatarPicker.SelectedIndex;
                    if (!Current() || index < 0 || index == avatarIndex) return;
                    avatarIndex = index;
                    photoAvatar = avatars[index].Text("avatarId");
                    expandedLooks.Clear();
                    ClearComparison();
                    scrubId = "";
                    photoOffset = 0;
                    Draw();
                };
                FrameworkElement who = avatars.Length > 1 ? avatarPicker : InspectorHeading(AlbumName(avatar), 16);
                if (mode == PhotoMode.Compare)
                {
                    content.Children.Add(LibraryPages.Band(who, page.LiveButton("戻る", () => Switch(returnTo)), 365));
                    VisualCompare(content, scoped, ticket, attached);
                    return;
                }
                AlbumHeader(content, avatar, scoped, who, add, mode == PhotoMode.Album);
                if (scoped.Length == 0)
                {
                    content.Children.Add(InspectorNote("このアバターの写真はまだありません。PNG・JPEG・WebP の写真を追加できます。"));
                    return;
                }
                void Pick(string id)
                {
                    if (!Current()) return;
                    if (leftPhoto == id) { leftPhoto = rightPhoto; rightPhoto = ""; }
                    else if (rightPhoto == id) rightPhoto = "";
                    else if (leftPhoto == "" || rightPhoto != "") { leftPhoto = id; rightPhoto = ""; }
                    else { rightPhoto = id; Switch(PhotoMode.Compare); return; }
                    Draw();
                }
                void Initial(string first, string selected)
                {
                    leftPhoto = first;
                    rightPhoto = selected;
                    Switch(PhotoMode.Compare);
                }
                PhotoBrowser(content, avatar, scoped, attached, mode == PhotoMode.Album, Pick, Initial, Draw, avatars);
            }
            Draw();
        }

        private static void ShowSection(FrameworkElement anchor)
        {
            if (!anchor.IsLoaded) return;
            // Project headers stay fixed. Use the scrolling body containing the
            // pictures, never a nested selector's own horizontal ScrollViewer.
            for (DependencyObject? p = anchor; p != null; p = Microsoft.UI.Xaml.Media.VisualTreeHelper.GetParent(p))
            {
                if (p is not ScrollViewer scroller || scroller.Content is not FrameworkElement body) continue;
                scroller.UpdateLayout();
                var y = anchor.TransformToVisual(body).TransformPoint(default).Y;
                scroller.ChangeView(null, Math.Clamp(y - 6, 0, scroller.ScrollableHeight), null, true);
                return;
            }
        }

        private void ClearComparison()
        {
            leftPhoto = rightPhoto = "";
            compareRevision++;
        }

        private async Task AttachPhoto(JsonElement[] avatars, JsonElement[] points, string? selectedPoint = null)
        {
            int selected = selectedPoint == null ? -1 : Array.FindIndex(points, p => p.Text("pointId") == selectedPoint);
            if (selectedPoint != null && selected < 0)
                throw new InvalidOperationException("追加先の世代を確認できません。履歴を読み直してください。");
            string? filePath = await page.PickPicture();
            if (string.IsNullOrEmpty(filePath) || !Active) return;
            var form = new StackPanel { Spacing = 10, MinWidth = Math.Clamp(page.ActualWidth - 110, 270, 415) };
            form.Children.Add(InspectorHeading(project.Name, 16));
            form.Children.Add(Paragraph(filePath));
            var who = new ComboBox
            {
                Header = "追加先のアバター", HorizontalAlignment = HorizontalAlignment.Stretch,
                ItemsSource = avatars.Select(AvatarLabel).ToArray(), SelectedIndex = Array.FindIndex(avatars, a => a.Text("avatarId") == photoAvatar)
            };
            if (avatars.Length > 0) form.Children.Add(who);
            else form.Children.Add(Paragraph("追加先　改変アルバム"));
            var target = new ComboBox
            {
                Header = "写真と結び付ける時点", HorizontalAlignment = HorizontalAlignment.Stretch,
                ItemsSource = points.Select(p => $"世代 {p.Number("generation")}　{HistoryTime(p.Text("capturedAt"))}　{HistoryReason(p)}")
                    .Prepend("写真だけを残す").ToArray(), SelectedIndex = 0
            };
            if (selected >= 0) target.SelectedIndex = selected + 1;
            form.Children.Add(target);
            form.Children.Add(InspectorNote("写真だけからはプロジェクトを復元できません。世代を選ぶと、その記録から別フォルダへ復元できます。"));
            form.Children.Add(InspectorNote("試用版の履歴に画像を保存します。元の写真と通常版の履歴は変更しません。対応形式は PNG・JPEG・WebP、上限は 20 MB です。"));
            var dialog = page.Prompt("お気に入り写真を追加", Scroll(form), "追加する", true);
            if (await dialog.ShowAsync() != ContentDialogResult.Primary || !Active || target.SelectedIndex < 0) return;
            if (avatars.Length > 0 && who.SelectedIndex < 0) return;
            string avatar = avatars.Length == 0 ? "" : avatars[who.SelectedIndex].Text("avatarId");
            var args = new JsonObject { ["filePath"] = filePath, ["avatarId"] = avatar, ["confirmed"] = true };
            if (target.SelectedIndex > 0) args["pointId"] = points[target.SelectedIndex - 1].Text("pointId");
            var item = await Send("visualAttach", args);
            if (!Active) return;
            if (item.Text("visualId") == "" || item.Text("avatarId") == "" || avatar != "" && item.Text("avatarId") != avatar ||
                item.Text("pointId") != (target.SelectedIndex == 0 ? "" : points[target.SelectedIndex - 1].Text("pointId")))
                throw new InvalidOperationException("写真の追加結果を確認できません。再度追加する前に一覧を確認してください。");
            photoAvatar = item.Text("avatarId");
            photoMode = PhotoMode.Timeline;
            timelineFilter = photoOffset = 0;
            ClearComparison();
            page.LiveMessage("お気に入り写真を追加しました。");
        }

        private async Task StarPhoto(JsonElement item)
        {
            if (item.Flag("uncapturedPoint") || item.Text("avatarId") != photoAvatar || item.Text("visualId") == "") return;
            restorePhotoOffset = page.CurrentScroll()?.VerticalOffset;
            bool starred = !item.Flag("starred");
            var saved = await Send("visualStar", new JsonObject
            {
                ["visualId"] = item.Text("visualId"), ["starred"] = starred, ["confirmed"] = true
            });
            if (!Active) return;
            if (saved.Text("visualId") != item.Text("visualId") || saved.Text("avatarId") != photoAvatar ||
                !saved.TryGetProperty("starred", out var state) || state.ValueKind != (starred ? JsonValueKind.True : JsonValueKind.False))
                throw new InvalidOperationException("お気に入りの変更結果を確認できません。履歴を読み直してください。");
            page.LiveMessage(starred ? "お気に入りに登録しました。" : "お気に入りを解除しました。");
        }

        private static bool PhotoCanRestore(JsonElement item, IReadOnlyDictionary<string, JsonElement> attached) =>
            item.Text("pointStatus") != "missing" &&
            item.Text("restoreState") is ("restorable" or "working_backup" or "manual_attached_live") &&
            attached.ContainsKey(item.Text("pointId"));

        private static FrameworkElement PhotoThumb(JsonElement item, int angle, double height)
        {
            FrameworkElement Image(bool face)
            {
                string thumb = item.Text(face ? "faceCloseupThumbPath" : "fullBodyThumbPath");
                string full = item.Text(face ? "faceCloseupPath" : "fullBodyPath");
                string path = height > 200 && full != "" ? full : thumb != "" ? thumb : full;
                if (item.Flag("uncapturedPoint")) path = "";
                return HistoryVisualImage(path, height, PhotoLabel(item) + (face ? "　顔アップ" : "　全身"));
            }
            if (item.Text("kind") == "manual_photo") return Image(false);
            if (angle != 2) return Image(angle == 1);
            var both = new Grid { ColumnSpacing = 4 };
            both.ColumnDefinitions.Add(new ColumnDefinition { Width = new(1, GridUnitType.Star) });
            both.ColumnDefinitions.Add(new ColumnDefinition { Width = new(1, GridUnitType.Star) });
            both.Children.Add(Image(false));
            var face = Image(true);
            Grid.SetColumn(face, 1);
            both.Children.Add(face);
            return both;
        }

        private void PhotoBrowser(StackPanel content, JsonElement avatar, JsonElement[] scoped,
            IReadOnlyDictionary<string, JsonElement> attached, bool album, Action<string> pick, Action<string, string> initial,
            Action draw, JsonElement[] avatars)
        {
            if (album)
                content.Children.Add(LibraryPages.Choices("アルバム表示モード", ["成長ギャラリー", "変遷スクラブ"], scrubbing ? 1 : 0,
                    choice => { scrubbing = choice == 1; draw(); }));
            var angle = LibraryPages.Choices("表示アングル", ["全身", "顔アップ", "両方"], photoAngle, value =>
            {
                photoAngle = value;
                draw();
            });
            string[] labels = album ? ["すべて", "節目とお気に入り", "お気に入り写真のみ"]
                : ["すべて", "復元できる時点", "お気に入り・保護", "導入前・手動", "お気に入り写真"];
            // The host returns newest first. Choose the album baseline before
            // filtering, so an earlier manual upload doesn't displace a capture.
            var ordered = album ? scoped.Reverse().ToArray() : scoped;
            string firstId = "";
            if (album)
            {
                var first = ordered.FirstOrDefault(i => i.Text("reason") == "initial" && !i.Flag("uncapturedPoint"));
                if (first.ValueKind != JsonValueKind.Object)
                    first = ordered.FirstOrDefault(i => i.Text("kind") == "auto_capture" && !i.Flag("uncapturedPoint"));
                if (first.ValueKind != JsonValueKind.Object) first = ordered.FirstOrDefault(i => !i.Flag("uncapturedPoint"));
                firstId = first.Text("visualId");
            }
            bool InFilter(JsonElement item, int choice)
            {
                if (choice == 0) return true;
                bool Favorite() => item.Flag("starred") || item.Flag("protected");
                bool Manual() => item.Text("kind") == "manual_photo";
                if (album) return choice switch
                {
                    1 => Favorite() || Manual() || item.Text("reason") == "initial" ||
                        item.Text("visualId") == firstId || item.Text("visualId") == avatar.Text("coverVisualId"),
                    2 => Manual(), _ => false
                };
                return choice switch
                {
                    1 => PhotoCanRestore(item, attached), 2 => Favorite(),
                    3 => item.Text("reason") is "before_import" or "manual" or "initial" or "saved_backup",
                    4 => Manual(), _ => false
                };
            }
            // Counts refer to individual records for this avatar, before
            // identical looks are collapsed or the result is paged.
            var options = labels.Select((label, index) =>
                $"{label}　{scoped.Count(item => InFilter(item, index)):N0} 件").ToArray();
            int filter = album ? albumFilter : timelineFilter;
            void SelectFilter(int index)
            {
                if (index < 0 || index == filter) return;
                if (album) albumFilter = index;
                else timelineFilter = index;
                photoOffset = 0;
                scrubId = "";
                draw();
            }
            if (album)
            {
                var segments = LibraryPages.Choices("アルバム絞り込み", options, filter, SelectFilter);
                content.Children.Add(LibraryPages.Band(segments, angle, 775));
            }
            else
            {
                var pickFilter = new ComboBox { ItemsSource = options, SelectedIndex = filter, MinWidth = 195 };
                AutomationProperties.SetName(pickFilter, "表示絞り込み");
                pickFilter.SelectionChanged += (_, _) => SelectFilter(pickFilter.SelectedIndex);
                var collapse = new CheckBox { Content = "同じ見た目をまとめる", IsChecked = collapseLooks };
                collapse.Click += (_, _) =>
                {
                    collapseLooks = collapse.IsChecked == true;
                    photoOffset = 0;
                    draw();
                };
                var filters = new CommandStrip { Spacing = 12 };
                filters.Children.Add(pickFilter);
                filters.Children.Add(collapse);
                content.Children.Add(LibraryPages.Band(angle, filters, 640));
            }
            var a = scoped.FirstOrDefault(i => i.Text("visualId") == leftPhoto);
            if (a.ValueKind == JsonValueKind.Object)
            {
                string notice = rightPhoto == "" ? "比較 A　" + PhotoLabel(a) + "\nもう 1 件を選ぶと 2時点比較を開きます。" : "比較する 2 件を選択中";
                var reset = page.LiveButton("選択を解除", () => { ClearComparison(); draw(); });
                content.Children.Add(LibraryPages.Band(InspectorNote(notice), reset, 390));
            }

            bool Matches(JsonElement item) => InFilter(item, filter);
            var rows = ordered.Where(Matches).ToArray();
            if (rows.Length == 0)
            {
                content.Children.Add(InspectorNote("絞り込みに一致する時点はありません。"));
                content.Children.Add(page.LiveButton("絞り込みを解除", () => SelectFilter(0)));
                return;
            }
            if (album && scrubbing)
            {
                AlbumScrub(content, rows, Card);
                return;
            }
            const int pageSize = 12;
            var groups = !album && collapseLooks ? HistoryVisualDisplay.GroupLooks(rows) : null;
            int total = groups?.Length ?? rows.Length;
            photoOffset = Math.Min(photoOffset, (total - 1) / pageSize * pageSize);
            int end = Math.Min(total, photoOffset + pageSize);
            var paging = new CommandStrip { Spacing = 6 };
            var count = InspectorNote($"{photoOffset + 1:N0} ～ {end:N0} / {total:N0}" +
                (total == rows.Length ? " 件" : $" 組（全 {rows.Length:N0} 件）"));
            count.VerticalAlignment = VerticalAlignment.Center;
            paging.Children.Add(count);
            if (total > pageSize)
            {
                void Move(int to) { photoOffset = to; draw(); }
                var previous = page.LiveButton("前へ", () => Move(photoOffset - pageSize));
                previous.IsEnabled = photoOffset > 0;
                var next = page.LiveButton("次へ", () => Move(end));
                next.IsEnabled = end < total;
                paging.Children.Add(previous);
                paging.Children.Add(next);
            }
            content.Children.Add(paging);
            if (album)
            {
                var cards = rows[photoOffset..end].Select(Card).ToArray();
                content.Children.Add(LibraryPages.Tiles(cards, 225));
            }
            else for (int index = photoOffset; index < end; index++)
            {
                var group = groups?[index] ?? new HistoryVisualDisplay.LookGroup(index, 1, false);
                content.Children.Add(ImportDivider());
                content.Children.Add(Card(rows[group.Start]));
                if (group.Count > 1)
                    content.Children.Add(SameLookDetails(rows, group, item => RenderCard(item, true)));
            }
            FrameworkElement Card(JsonElement item) => RenderCard(item, false);
            FrameworkElement RenderCard(JsonElement item, bool compact)
            {
                var id = item.Text("visualId");
                var description = PhotoLabel(item);
                var caption = new StackPanel { Spacing = 5 };
                caption.Children.Add(Paragraph(description));
                bool restorable = PhotoCanRestore(item, attached);
                string status = restorable ? HistoryReason(attached[item.Text("pointId")]) : item.Text("restoreState") switch
                {
                    "expired_backup" => "バックアップ期限切れ", "deleted_point" => "記録削除済み",
                    "visual_only" or "manual_only" => "見た目のみ", _ => "復元点を確認できません"
                };
                if (item.Flag("protected")) status += "　保護中";
                if (album && id == firstId) status += "　初期";
                bool cover = album && id == avatar.Text("coverVisualId");
                if (cover) status += "　表紙";
                caption.Children.Add(InspectorNote(status));
                var actions = new CommandStrip { Spacing = 5 };
                bool starred = item.Flag("starred");
                string favorite = starred ? "お気に入りを解除" : "お気に入りに登録";
                var star = Action(favorite, () => StarPhoto(item));
                star.Content = starred ? "★" : "☆";
                star.IsEnabled = !item.Flag("uncapturedPoint");
                ToolTipService.SetToolTip(star, star.IsEnabled ? favorite : "未撮影の時点にはお気に入りを付けられません");
                AutomationProperties.SetName(star, description + "　" + favorite);
                actions.Children.Add(star);
                string label = id == leftPhoto ? "比較 A を解除" : id == rightPhoto ? "比較 B を解除" : "比較に選ぶ";
                var compare = page.LiveButton(label, () => pick(id));
                AutomationProperties.SetName(compare, description + "　" + label);
                Highlight(compare, id == leftPhoto || id == rightPhoto);
                actions.Children.Add(compare);
                if (album && firstId != "" && firstId != id)
                    actions.Children.Add(page.LiveButton("初期と比較", () => initial(firstId, id)));
                if (album)
                {
                    var pin = Action(cover ? "表紙に設定中" : "表紙に設定", () => SetCover(avatar, item), false);
                    pin.IsEnabled = !cover && !item.Flag("uncapturedPoint");
                    if (item.Flag("uncapturedPoint")) ToolTipService.SetToolTip(pin, "未撮影の時点は表紙に設定できません");
                    AutomationProperties.SetName(pin, description + (cover ? "　表紙に設定中" : "　表紙に設定"));
                    actions.Children.Add(pin);
                }
                if (restorable) actions.Children.Add(Action("別フォルダへ復元…", () => Restore(attached[item.Text("pointId")], item)));
                else actions.Children.Add(Action("前後の復元点を探す…", () => ChooseNearbyPoint(item, attached)));
                if (compact) return WithMenu(LibraryPages.Band(caption, actions, 650));
                caption.Children.Add(actions);
                var thumb = PhotoThumb(item, photoAngle, album ? scrubbing ? 285 : 154 : 115);
                if (!item.Flag("uncapturedPoint"))
                {
                    var zoom = Action("写真を拡大", () => OpenFullPhoto(item), false);
                    zoom.Content = thumb;
                    zoom.Padding = new Thickness(0);
                    zoom.HorizontalAlignment = zoom.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                    AutomationProperties.SetName(zoom, description + "　写真を拡大");
                    ToolTipService.SetToolTip(zoom, "写真を拡大");
                    thumb = zoom;
                }
                if (album)
                {
                    var card = new StackPanel { Spacing = 8 };
                    card.Children.Add(thumb);
                    card.Children.Add(caption);
                    return new Border { Child = card, Padding = new(9), BorderBrush = SettingsBrush("RuleBrush"),
                        BorderThickness = new(1), CornerRadius = new(8) };
                }
                return WithMenu(LibraryPages.Band(caption, thumb, 490, photoAngle == 2 ? 200 : 126));
                Grid WithMenu(Grid row)
                {
                    var menu = TimelineMenu(row, item, attached, avatars, label, pick);
                    var more = new Button { Flyout = menu };
                    LibraryPages.IconButton(more, description + " のその他の操作", "\uE712");
                    actions.Children.Add(more);
                    row.Background = new Microsoft.UI.Xaml.Media.SolidColorBrush(Microsoft.UI.Colors.Transparent);
                    row.ContextFlyout = menu;
                    return row;
                }
            }
        }

        private FrameworkElement SameLookDetails(JsonElement[] rows, HistoryVisualDisplay.LookGroup group,
            Func<JsonElement, FrameworkElement> compactCard)
        {
            string key = rows[group.Start].Text("visualId");
            int count = group.Count - 1;
            const int size = 12;
            var panel = new StackPanel { Spacing = 6, Margin = new Thickness(16, 0, 0, 0) };
            var entries = new StackPanel { Spacing = 8 };
            AutomationProperties.SetName(entries, "折りたたまれた同一見た目の履歴");
            var toggle = new Button();
            toggle.Click += (_, _) =>
            {
                if (!expandedLooks.Remove(key)) expandedLooks[key] = 0;
                Show();
            };
            panel.Children.Add(toggle);
            panel.Children.Add(entries);
            void Show()
            {
                entries.Children.Clear();
                bool open = expandedLooks.TryGetValue(key, out int start);
                toggle.Content = open ? $"同じ見た目 {count:N0} 件を閉じる"
                    : $"同じ見た目 +{count:N0} 件" + (group.HiddenFavorite ? " · ★/保護あり" : "");
                entries.Visibility = open ? Visibility.Visible : Visibility.Collapsed;
                if (!open) return;
                start = Math.Min(start, (count - 1) / size * size);
                int end = Math.Min(count, start + size);
                if (count > size)
                {
                    void Move(int offset) { expandedLooks[key] = offset; Show(); }
                    var previous = page.LiveButton("前へ", () => Move(start - size));
                    var next = page.LiveButton("次へ", () => Move(end));
                    previous.IsEnabled = start > 0;
                    next.IsEnabled = end < count;
                    entries.Children.Add(LibraryPages.Strip(previous, InspectorNote($"{start + 1:N0} ～ {end:N0} / {count:N0} 件"), next));
                }
                for (int i = start; i < end; i++)
                {
                    entries.Children.Add(ImportDivider());
                    entries.Children.Add(compactCard(rows[group.Start + 1 + i]));
                }
            }
            Show();
            return panel;
        }

        private void AlbumScrub(StackPanel content, JsonElement[] rows, Func<JsonElement, FrameworkElement> card)
        {
            int start = Math.Max(0, Array.FindIndex(rows, i => i.Text("visualId") == scrubId));
            int current = -1;
            var scrub = new StackPanel { Spacing = 6 };
            AutomationProperties.SetName(scrub, "変遷スクラブ");
            var picture = new ContentControl { HorizontalContentAlignment = HorizontalAlignment.Stretch };
            var range = new Slider
            {
                Minimum = 0, Maximum = Math.Max(1, rows.Length - 1), StepFrequency = 1, SmallChange = 1,
                IsEnabled = rows.Length > 1, Value = start, IsThumbToolTipEnabled = false
            };
            AutomationProperties.SetName(range, "アルバムの時点を移動");
            var count = InspectorNote("");
            var previous = page.LiveButton("← 前へ", () => range.Value = current - 1);
            var next = page.LiveButton("次へ →", () => range.Value = current + 1);
            AutomationProperties.SetName(previous, "前の時点へ");
            AutomationProperties.SetName(next, "次の時点へ");
            var controls = BrowseControls.Line(GridLength.Auto, BrowseControls.Star, GridLength.Auto);
            BrowseControls.Place(controls, previous, 0);
            BrowseControls.Place(controls, range, 1);
            BrowseControls.Place(controls, next, 2);
            var dates = BrowseControls.Line(BrowseControls.Star, BrowseControls.Star);
            BrowseControls.Place(dates, InspectorNote("初期　" + HistoryTime(rows[0].Text("capturedAt"))), 0);
            var latest = InspectorNote("最新　" + HistoryTime(rows[^1].Text("capturedAt")));
            latest.HorizontalAlignment = HorizontalAlignment.Right;
            BrowseControls.Place(dates, latest, 1);
            Action<int> highlight = _ => { };
            var film = AlbumFilmstrip(rows, photoAngle, Show, out highlight);
            void Show(int index)
            {
                index = Math.Clamp(index, 0, rows.Length - 1);
                if (current == index) return;
                current = index;
                range.Value = index;
                previous.IsEnabled = index > 0;
                next.IsEnabled = index < rows.Length - 1;
                scrubId = rows[index].Text("visualId");
                count.Text = $"{index + 1:N0} / {rows.Length:N0} 件　古い順";
                AutomationProperties.SetItemStatus(range, count.Text + "　" + PhotoLabel(rows[index]));
                picture.Content = card(rows[index]);
                highlight(index);
            }
            range.ValueChanged += (_, args) => Show((int)Math.Round(args.NewValue));
            scrub.PreviewKeyDown += (_, e) =>
            {
                if (e.Handled || rows.Length < 2 || MultiKey() || Down(Windows.System.VirtualKey.Menu)) return;
                int index = e.Key switch
                {
                    Windows.System.VirtualKey.Left => current - 1,
                    Windows.System.VirtualKey.Right => current + 1,
                    Windows.System.VirtualKey.Home => 0,
                    Windows.System.VirtualKey.End => rows.Length - 1,
                    _ => int.MinValue
                };
                if (index == int.MinValue) return;
                e.Handled = true;
                // The card and its focused action may be removed by Show.
                range.Focus(FocusState.Keyboard);
                Show(index);
            };
            scrub.Children.Add(count);
            scrub.Children.Add(picture);
            scrub.Children.Add(controls);
            scrub.Children.Add(dates);
            scrub.Children.Add(film);
            content.Children.Add(scrub);
            Show(start);
        }

        private void VisualCompare(StackPanel content, JsonElement[] scoped, int ticket,
            IReadOnlyDictionary<string, JsonElement> attached)
        {
            if (scoped.Length < 2)
            {
                content.Children.Add(InspectorNote("同じアバターで 2 件以上の時点があると、見た目を比較できます。"));
                return;
            }
            var names = scoped.Select((item, n) => $"{scoped.Length - n}　{PhotoLabel(item)}").ToArray();
            int a = Array.FindIndex(scoped, i => i.Text("visualId") == leftPhoto);
            var photographed = Enumerable.Range(0, scoped.Length).Where(i => !scoped[i].Flag("uncapturedPoint")).Take(2).ToArray();
            if (a < 0) a = photographed.Length == 2 ? photographed[1] : 1;
            int b = Array.FindIndex(scoped, i => i.Text("visualId") == rightPhoto);
            if (b < 0 || a == b) b = photographed.FirstOrDefault(i => i != a, a == 0 ? 1 : 0);
            ComboBox Choice(string header, int selected) => new()
            {
                Header = header, ItemsSource = names, SelectedIndex = selected,
                HorizontalAlignment = HorizontalAlignment.Stretch
            };
            var left = Choice("比較 A", a);
            var right = Choice("比較 B", b);
            var choices = BrowseControls.Line(BrowseControls.Star, GridLength.Auto, BrowseControls.Star);
            choices.ColumnSpacing = 8;
            choices.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            choices.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            BrowseControls.Place(choices, left, 0);
            BrowseControls.Place(choices, right, 2);
            bool swapping = false;
            var options = new VisualComparisonOptions();
            var output = new StackPanel { Spacing = 8 };
            string avatar = photoAvatar;
            var order = HistoryVisualDisplay.ComparisonOrder(scoped);
            var presets = new ComboBox
            {
                PlaceholderText = "比較先を変更…", ItemsSource = new[] { "直前と比較", "初期状態と比較", "最新と比較" },
                IsEnabled = order.Length >= 2, VerticalAlignment = VerticalAlignment.Bottom, MinWidth = 160
            };
            AutomationProperties.SetName(presets, "比較のクイック切替");
            presets.SelectionChanged += (_, _) =>
            {
                if (presets.SelectedIndex < 0 || !presets.IsLoaded) return;
                var pair = HistoryVisualDisplay.ComparisonPair(order, presets.SelectedIndex, left.SelectedIndex, right.SelectedIndex);
                presets.SelectedIndex = -1;
                if (pair == (left.SelectedIndex, right.SelectedIndex)) return;
                swapping = true;
                (left.SelectedIndex, right.SelectedIndex) = pair;
                swapping = false;
                _ = CompareSelection();
            };
            content.Children.Add(LibraryPages.Band(choices, presets, 800));
            async Task CompareSelection()
            {
                if (swapping || !Active || revision != ticket || avatar != photoAvatar || photoMode != PhotoMode.Compare ||
                    left.SelectedIndex < 0 || right.SelectedIndex < 0) return;
                int request = ++compareRevision;
                var leftItem = scoped[left.SelectedIndex];
                var rightItem = scoped[right.SelectedIndex];
                string leftId = leftPhoto = leftItem.Text("visualId");
                string rightId = rightPhoto = rightItem.Text("visualId");
                bool Current() => Active && revision == ticket && compareRevision == request &&
                    avatar == photoAvatar && leftPhoto == leftId && rightPhoto == rightId;
                output.Children.Clear();
                var status = InspectorNote("2 時点の画像と変更点を確認しています…");
                output.Children.Add(status);
                if (leftId == rightId) { status.Text = "比較 A と比較 B に異なる時点を選んでください。"; return; }
                try
                {
                    await Task.Delay(120);
                    if (!Current()) return;
                    var data = await Send("visualCompare", new JsonObject
                    {
                        ["leftId"] = leftId, ["rightId"] = rightId, ["avatarId"] = avatar
                    });
                    if (!Current()) return;
                    if (data.Text("avatarId") != avatar ||
                        !data.TryGetProperty("left", out var first) || !data.TryGetProperty("right", out var second) ||
                        first.Text("visualId") != leftId || second.Text("visualId") != rightId ||
                        first.Text("pointId") != leftItem.Text("pointId") || second.Text("pointId") != rightItem.Text("pointId") ||
                        first.Text("avatarId") != avatar || second.Text("avatarId") != avatar)
                        throw new InvalidOperationException("選択した写真と比較結果が一致しません。履歴を読み直してください。");
                    var comparison = HistoryVisualComparison(data, options);
                    output.Children.Clear();
                    Button RestoreSide(string side, JsonElement item, JsonElement result)
                    {
                        bool linked = PhotoCanRestore(item, attached) && PhotoCanRestore(result, attached);
                        string label = side + (linked ? "を別フォルダへ復元…" : "の前後の復元点を探す…");
                        var button = Action(label, async () =>
                        {
                            if (!Current() || !comparison.IsLoaded) return;
                            if (linked) await Restore(attached[item.Text("pointId")], item);
                            else await ChooseNearbyPoint(item, attached);
                        });
                        AutomationProperties.SetName(button, label + "　" + PhotoLabel(item));
                        return button;
                    }
                    var actions = new CommandStrip { Spacing = 6 };
                    actions.Children.Add(RestoreSide("左", leftItem, first));
                    actions.Children.Add(RestoreSide("右", rightItem, second));
                    output.Children.Add(actions);
                    // The result arrives asynchronously. Only now is there
                    // enough scroll range to show both the choices and the image.
                    comparison.Loaded += (_, _) => page.DispatcherQueue.TryEnqueue(() =>
                    {
                        if (Current() && comparison.IsLoaded) ShowSection(content);
                    });
                    output.Children.Add(comparison);
                }
                catch (Exception error)
                {
                    if (!Current()) return;
                    status.Text = error is InvalidOperationException ? error.Message : "見た目を比較できませんでした。";
                    output.Children.Add(page.LiveButton("もう一度比較", () => _ = CompareSelection()));
                }
            }
            left.SelectionChanged += async (_, _) => await CompareSelection();
            right.SelectionChanged += async (_, _) => await CompareSelection();
            var swap = page.LiveButton("左右を入れ替える", () =>
            {
                swapping = true;
                (left.SelectedIndex, right.SelectedIndex) = (right.SelectedIndex, left.SelectedIndex);
                swapping = false;
                _ = CompareSelection();
            });
            swap.Content = "⇄";
            AutomationProperties.SetName(swap, "左右を入れ替える");
            ToolTipService.SetToolTip(swap, "左右を入れ替える");
            swap.VerticalAlignment = VerticalAlignment.Bottom;
            BrowseControls.Place(choices, swap, 1);
            choices.SizeChanged += (_, e) =>
            {
                bool narrow = e.NewSize.Width < 610;
                Grid.SetColumnSpan(left, narrow ? 2 : 1);
                Grid.SetColumn(swap, narrow ? 2 : 1);
                Grid.SetRow(right, narrow ? 1 : 0);
                Grid.SetColumn(right, narrow ? 0 : 2);
                Grid.SetColumnSpan(right, narrow ? 3 : 1);
                choices.ColumnDefinitions[1].Width = narrow ? BrowseControls.Star : GridLength.Auto;
                choices.ColumnDefinitions[2].Width = narrow ? GridLength.Auto : BrowseControls.Star;
            };
            content.Children.Add(output);
            _ = CompareSelection();
        }
    }
}
