using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed partial class TrialHistoryView
    {
        private FrameworkElement RestoreHeader(HistoryVisualDisplay.RestorePair pair, JsonElement point, long? missing = null)
        {
            var panel = new StackPanel { Spacing = 6 };
            AutomationProperties.SetName(panel, "復元前後の見た目確認");
            var sides = BrowseControls.Line(BrowseControls.Star, BrowseControls.Star);
            sides.ColumnSpacing = 12;
            bool HasAngle(bool face) => HistoryVisualDisplay.RestoreImage(pair.Target, face) != "" ||
                HistoryVisualDisplay.RestoreImage(pair.Latest, face) != "";
            bool hasBody = HasAngle(false), hasFace = HasAngle(true);
            bool face = hasFace && (!hasBody || photoAngle == 1);
            var heading = InspectorHeading("見た目の確認", 16);
            var images = new List<(Border Frame, string Title, JsonElement Item)>();
            void Draw()
            {
                foreach (var (frame, title, photo) in images)
                {
                    string path = HistoryVisualDisplay.RestoreImage(photo, face);
                    frame.Child = HistoryVisualImage(path, missing.HasValue ? 98 : 150, title + (face ? "　顔アップ" : "　全身"));
                }
            }
            if (hasBody && hasFace)
            {
                var angles = LibraryPages.Choices("確認アングル", ["全身", "顔アップ"], face ? 1 : 0,
                    index => { face = index == 1; Draw(); });
                panel.Children.Add(LibraryPages.Band(heading, angles, 365));
            }
            else panel.Children.Add(heading);
            void Side(string title, JsonElement photo, int column)
            {
                var side = new StackPanel { Spacing = 4 };
                side.Children.Add(InspectorHeading(title));
                var frame = new Border();
                images.Add((frame, title, photo));
                side.Children.Add(frame);
                string mode = photo.Text("evalMode") switch
                {
                    "saved_assets" => "　保存済み素材", "post_build" => "　隔離ビルド後", _ => ""
                };
                string state = photo.Text("pointStatus") switch
                {
                    "missing" => "欠損あり", "unverified" => "未検証", "verified" => "検証済み",
                    _ => photo.Text("restoreState") switch
                    {
                        "expired_backup" => "期限切れ", "deleted_point" => "記録削除済み",
                        "working_backup" => "作業中バックアップ", "restorable" or "manual_attached_live" => "復元可",
                        _ => "見た目のみ"
                    }
                };
                // The catalog snapshot can still say unverified. The plan
                // only checked the selected generation, not every photo.
                if (missing.HasValue && photo.Text("pointId") == point.Text("pointId"))
                    state = missing == 0 ? "欠損なし" : "欠損あり";
                string reason = column == 0 ? HistoryReason(point) :
                    photo.Text("reason") == "" ? "" : HistoryReason(photo);
                side.Children.Add(InspectorNote(PhotoLabel(photo)));
                side.Children.Add(InspectorNote((reason == "" ? "" : reason + "　") + state + mode));
                BrowseControls.Place(sides, side, column);
            }
            Side("選んだ頃の見た目", pair.Target, 0);
            Side("直近の撮影画像", pair.Latest, 1);
            Draw();
            panel.Children.Add(sides);
            panel.Children.Add(InspectorNote("撮影後に作業フォルダーが変更されている場合があります。"));
            if (HistoryVisualDisplay.RestoreNote(pair) is { Length: > 0 } note)
                panel.Children.Add(Paragraph(note));
            return panel;
        }
    }
}
