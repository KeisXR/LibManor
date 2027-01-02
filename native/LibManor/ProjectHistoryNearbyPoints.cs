using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Globalization;
using System.Text.Json;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed partial class TrialHistoryView
    {
        // The catalog knows the neighbors even when a photo's own point has
        // expired. Fill only missing sides from the same project's live list.
        private static (JsonElement? Before, JsonElement? After) NearbyPoints(JsonElement item,
            IReadOnlyDictionary<string, JsonElement> attached)
        {
            string sourceId = item.Text("pointId");
            bool Eligible(JsonElement point) => HistoryVisualDisplay.CanOfferNeighbor(point, sourceId);
            JsonElement? Hint(string field) =>
                attached.TryGetValue(item.Text(field), out var point) && Eligible(point) ? point : null;
            var before = Hint("nearbyBeforePointId");
            var after = Hint("nearbyAfterPointId");
            bool findBefore = before == null, findAfter = after == null;
            if ((!findBefore && !findAfter) || !DateTimeOffset.TryParse(item.Text("capturedAt"),
                CultureInfo.InvariantCulture, DateTimeStyles.None, out var at)) return (before, after);

            DateTimeOffset earliestAfter = DateTimeOffset.MaxValue, latestBefore = DateTimeOffset.MinValue;
            foreach (var point in attached.Values)
            {
                if (!Eligible(point) || !DateTimeOffset.TryParse(point.Text("capturedAt"),
                    CultureInfo.InvariantCulture, DateTimeStyles.None, out var time)) continue;
                if (findBefore && time <= at && time > latestBefore)
                {
                    latestBefore = time;
                    before = point;
                }
                if (findAfter && time > at && time < earliestAfter)
                {
                    earliestAfter = time;
                    after = point;
                }
            }
            return (before, after);
        }

        private static string NearbyThumbnailPath(JsonElement photo)
        {
            if (photo.Flag("uncapturedPoint")) return "";
            foreach (string field in new[] { "fullBodyThumbPath", "fullBodyPath", "faceCloseupThumbPath", "faceCloseupPath" })
                if (photo.Text(field) is { Length: > 0 } path) return path;
            return "";
        }

        private JsonElement? NearbyPhoto(string avatarId, string pointId)
        {
            if (avatarId == "" || pointId == "") return null;
            JsonElement? manual = null;
            foreach (var photo in historyPhotos)
            {
                if (photo.Text("avatarId") != avatarId || photo.Text("pointId") != pointId ||
                    photo.Text("pointStatus") == "missing" || photo.Text("visualId") == "" ||
                    NearbyThumbnailPath(photo) == "") continue;
                if (photo.Text("kind") == "auto_capture") return photo;
                if (photo.Text("kind") == "manual_photo") manual ??= photo;
            }
            return manual;
        }

        private static Grid NearbyRecord(JsonElement? photo, string heading, string date, string detail, bool selectable)
        {
            var row = BrowseControls.Line(new GridLength(74), BrowseControls.Star, GridLength.Auto);
            string path = photo is { } image ? NearbyThumbnailPath(image) : "";
            BrowseControls.Place(row, HistoryVisualImage(path, 74, heading + "の写真"), 0);
            var text = new StackPanel { Spacing = 2, VerticalAlignment = VerticalAlignment.Center };
            text.Children.Add(InspectorHeading(heading));
            text.Children.Add(Paragraph(date));
            text.Children.Add(InspectorNote(detail));
            BrowseControls.Place(row, text, 1);
            if (selectable) BrowseControls.Place(row, new FontIcon { Glyph = "\uE76C", FontSize = 12 }, 2);
            return row;
        }

        private async Task ChooseNearbyPoint(JsonElement item, IReadOnlyDictionary<string, JsonElement> attached)
        {
            int ticket = revision;
            bool Current() => Active && ticket == revision && item.Text("avatarId") == photoAvatar;
            if (!Current()) return;
            var (before, after) = NearbyPoints(item, attached);
            var body = new StackPanel { Spacing = 10, MinWidth = Math.Clamp(page.ActualWidth - 150, 220, 390) };
            string reason = item.Text("pointStatus") == "missing" ? "復元に必要なデータが欠けています。" :
                item.Text("restoreState") switch
                {
                    "expired_backup" => "作業中のバックアップは保存世代数を超えて整理されました。",
                    "deleted_point" => "対応する復元点は削除されました。",
                    "manual_only" => "この写真には復元点がありません。",
                    "visual_only" => "見た目だけを記録した時点です。",
                    _ => "この時点の復元点を確認できません。"
                };
            body.Children.Add(NearbyRecord(item, "選択した記録", HistoryTime(item.Text("capturedAt")), reason, false));
            bool hasCandidates = before != null || after != null;
            body.Children.Add(Paragraph(hasCandidates
                ? "この時点は直接復元できません。別フォルダーに復元する世代を選んでください。写真と同じ状態とは限りません。"
                : "前後の復元点が見つかりませんでした。履歴一覧でほかの世代をご確認ください。"));
            var dialog = page.Prompt("前後の復元点を探す", Scroll(body), "", true);
            dialog.CloseButtonText = "閉じる";
            JsonElement? selected = null;
            JsonElement? candidatePhoto = null;
            void Offer(string when, JsonElement? candidate)
            {
                if (candidate is not { } point)
                {
                    body.Children.Add(InspectorNote(when + "の復元点はありません。"));
                    return;
                }
                var photo = NearbyPhoto(item.Text("avatarId"), point.Text("pointId"));
                string label = $"{when}の復元点　世代 {point.Number("generation")}";
                string date = HistoryTime(point.Text("capturedAt"));
                string detail = HistoryReason(point) +
                    (point.Text("status") == "verified" ? "　検証済み" : "　未検証");
                if (photo?.Text("kind") == "manual_photo") detail += "　手動写真";
                var button = new Button
                {
                    Content = NearbyRecord(photo, label, date, detail, true), Padding = new Thickness(8),
                    HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
                };
                AutomationProperties.SetName(button, $"{label}　{date}　{detail} の復元先を選ぶ");
                button.Click += (_, _) =>
                {
                    if (selected != null || !Current()) return;
                    selected = point;
                    candidatePhoto = photo;
                    dialog.Hide();
                };
                body.Children.Add(button);
            }
            if (hasCandidates)
            {
                Offer("直前", before);
                Offer("直後", after);
            }
            await dialog.ShowAsync();
            if (selected is { } chosen && Current()) await Restore(chosen, candidatePhoto);
        }
    }
}
