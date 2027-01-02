using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed partial class TrialHistoryView
    {
        private static string AlbumName(JsonElement avatar) =>
            AvatarLabel(avatar) + (avatar.Flag("isPrimary") ? "　代表" : "");

        private static bool HasUnityAvatar(JsonElement avatar, JsonElement[] scoped) =>
            avatar.Text("avatarId") is not ("" or "av_album" or "default") &&
            (avatar.Text("globalObjectId") != "" || avatar.Text("scenePath") != "" ||
             scoped.Any(i => i.Text("kind") == "auto_capture" && !i.Flag("uncapturedPoint")));

        private void AlbumHeader(StackPanel content, JsonElement avatar, JsonElement[] scoped,
            FrameworkElement who, Button add, bool album)
        {
            bool camera = HasUnityAvatar(avatar, scoped);
            var actions = new CommandStrip { Spacing = 5 };
            if (avatar.Text("avatarId") != "")
                actions.Children.Add(Action("アバター設定…", () => AvatarOptions(avatar, camera), false));
            if (camera)
                actions.Children.Add(Action(avatar.Flag("recaptureRequested") ? "再撮影の予約を変更…" : "再撮影を予約…",
                    () => Recapture(avatar), false));
            actions.Children.Add(add);
            if (album && avatar.Text("coverImagePath") is { Length: > 0 } path)
            {
                var cover = HistoryVisualImage(path, 46, AvatarLabel(avatar) + " の表紙");
                cover.Width = 46;
                var row = BrowseControls.Line(GridLength.Auto, BrowseControls.Star);
                row.ColumnSpacing = 8;
                BrowseControls.Place(row, cover, 0);
                BrowseControls.Place(row, who, 1);
                who.VerticalAlignment = VerticalAlignment.Center;
                who = row;
            }
            content.Children.Add(LibraryPages.Band(who, actions, camera ? 795 : 605));
            if (!camera) return;
            if (avatar.Flag("recaptureRequested"))
                content.Children.Add(InspectorNote("再撮影を予約中　" + (avatar.Text("requestedEvalMode") == "post_build" ? "隔離ビルド後" : "保存済み素材")
                    + "　Unity 拡張で撮影が完了すると履歴に反映されます。"));
            if (avatar.Flag("needsFramingReset"))
                content.Children.Add(InspectorNote("次回の撮影で基準構図を再調整します。"));
            else if (avatar.Flag("hasOverflow"))
                content.Children.Add(LibraryPages.Band(InspectorNote("衣装やアクセサリーが基準構図からはみ出しています。"),
                    Action("基準構図を再調整…", () => AvatarOptions(avatar, true, true), false), 520));
        }

        private async Task AvatarOptions(JsonElement avatar, bool camera, bool reset = false)
        {
            var form = new StackPanel { Spacing = 10, MinWidth = Math.Clamp(page.ActualWidth - 110, 265, 410) };
            string original = avatar.Text("displayName");
            var name = new TextBox { Header = "アバターの表示名", Text = original };
            form.Children.Add(name);
            form.Children.Add(InspectorNote("このプロジェクトのアルバム内で使う名前です。Unity 側の名前は変更しません。"));
            var primary = new CheckBox { Content = "代表に設定", IsChecked = avatar.Flag("isPrimary") };
            form.Children.Add(primary);
            form.Children.Add(InspectorNote("次回はこのアバターを優先して表示します。別の代表があれば固定を解除します。"));
            var clear = new CheckBox { Content = "表紙の固定を解除" };
            if (avatar.Text("coverVisualId") != "")
            {
                var cover = HistoryVisualImage(avatar.Text("coverImagePath"), 76, "現在の表紙");
                cover.Width = 76;
                form.Children.Add(LibraryPages.Strip(cover, clear));
            }
            else form.Children.Add(InspectorNote("「アルバム」の写真から表紙に設定できます。"));
            var framing = new CheckBox
            {
                Content = "基準構図を次回撮影で再調整", IsChecked = reset || avatar.Flag("needsFramingReset")
            };
            if (camera)
            {
                form.Children.Add(ImportDivider());
                form.Children.Add(InspectorHeading($"基準構図　Rev.{avatar.Number("framingRevision")}"));
                if (avatar.TryGetProperty("lastActiveInScene", out var active) && active.ValueKind == JsonValueKind.False)
                    form.Children.Add(InspectorNote("前回のシーンでは非表示でした。"));
                form.Children.Add(framing);
                form.Children.Add(InspectorNote("対応する Unity 拡張が次に撮影するときに構図を調整します。調整前後の写真は位置や大きさがずれる場合があります。"));
            }
            else form.Children.Add(InspectorNote("手動写真のアルバムです。再撮影と構図の調整は Unity 拡張で検出したアバターで使えます。"));

            JsonObject Changes()
            {
                var patch = new JsonObject();
                if (name.Text.Trim() != original) patch["displayName"] = name.Text.Trim();
                if (primary.IsChecked != avatar.Flag("isPrimary")) patch["setPrimary"] = primary.IsChecked == true;
                if (clear.IsChecked == true) patch["coverVisualId"] = "";
                if (camera && framing.IsChecked != avatar.Flag("needsFramingReset")) patch["resetFraming"] = framing.IsChecked == true;
                return patch;
            }
            var dialog = page.Prompt("アバター設定", Scroll(form), "変更を保存", true);
            void Validate() => dialog.IsPrimaryButtonEnabled = !string.IsNullOrWhiteSpace(name.Text) && Changes().Count > 0;
            name.TextChanged += (_, _) => Validate();
            foreach (var box in new[] { primary, clear, framing })
            {
                box.Checked += (_, _) => Validate();
                box.Unchecked += (_, _) => Validate();
            }
            Validate();
            if (await dialog.ShowAsync() != ContentDialogResult.Primary || !Active || string.IsNullOrWhiteSpace(name.Text)) return;
            await UpdateAvatar(avatar, Changes(), "アバターの設定を保存しました。");
        }

        private async Task SetCover(JsonElement avatar, JsonElement item)
        {
            string id = item.Text("visualId");
            if (id == "" || item.Flag("uncapturedPoint") || item.Text("avatarId") != photoAvatar || id == avatar.Text("coverVisualId")) return;
            await UpdateAvatar(avatar, new JsonObject { ["coverVisualId"] = id }, "アルバムの表紙を更新しました。");
        }

        private static ComboBox EvaluationMode(string selected) => new()
        {
            Header = "NDMF 評価モード", HorizontalAlignment = HorizontalAlignment.Stretch,
            ItemsSource = new[] { "保存済み素材（標準・高速）", "隔離ビルド後（MA / NDMF 反映）" },
            SelectedIndex = selected == "post_build" ? 1 : 0
        };

        private static string CameraNotice(JsonElement status)
        {
            if (!status.Flag("automatic") || status.Text("state") != "active")
                return "撮影には、このプロジェクトの自動記録をオンにして一時停止を解除し、試用版の Unity 連携を有効にする必要があります。";
            return status.Flag("unityListening") ? "試用版の Unity 連携はオンです。"
                : "現在、試用版の Unity 連携はオフです。アプリの起動ごとに Unity 連携を有効にしてください。";
        }

        private async Task Recapture(JsonElement avatar)
        {
            var status = await Send("status");
            if (!Active || avatar.Text("avatarId") != photoAvatar) return;
            var form = new StackPanel { Spacing = 10 };
            form.Children.Add(InspectorHeading(AvatarLabel(avatar), 16));
            form.Children.Add(Paragraph(CameraNotice(status)));
            form.Children.Add(Paragraph("対応する試用版の Unity 拡張が、開いているシーンでこのアバターを検出すると撮影します。予約だけでは写真は増えません。再撮影で新しい復元点は作りません。"));
            var mode = EvaluationMode(avatar.Text("requestedEvalMode"));
            form.Children.Add(mode);
            form.Children.Add(InspectorNote("隔離ビルド後の撮影は Unity の処理に時間がかかることがあります。"));
            bool pending = avatar.Flag("recaptureRequested");
            var dialog = page.Prompt("再撮影を予約", Scroll(form), pending ? "予約を変更" : "予約する", true);
            string Selected() => mode.SelectedIndex == 1 ? "post_build" : "saved_assets";
            void Validate() => dialog.IsPrimaryButtonEnabled = status.Flag("automatic") && status.Text("state") == "active"
                && mode.SelectedIndex >= 0 && (!pending || avatar.Text("requestedEvalMode") != Selected());
            mode.SelectionChanged += (_, _) => Validate();
            Validate();
            if (await dialog.ShowAsync() != ContentDialogResult.Primary || !Active || !dialog.IsPrimaryButtonEnabled) return;
            await UpdateAvatar(avatar, new JsonObject { ["evalMode"] = Selected() }, "再撮影を予約しました。Unity 拡張での撮影を待っています。", true);
        }

        private async Task UpdateAvatar(JsonElement avatar, JsonObject patch, string message, bool recapture = false)
        {
            if (!Active || patch.Count == 0 || photoAvatar == "" || avatar.Text("avatarId") != photoAvatar) return;
            var args = (JsonObject)patch.DeepClone();
            args["avatarId"] = photoAvatar;
            args["confirmed"] = true;
            restorePhotoOffset = page.CurrentScroll()?.VerticalOffset;
            try
            {
                var saved = await Send(recapture ? "visualRecapture" : "visualUpdateAvatar", args);
                if (!Active) return;
                if (saved.Text("avatarId") != photoAvatar || recapture && !saved.Flag("recaptureRequested"))
                    throw new InvalidOperationException("アバターの変更結果を確認できません。履歴を読み直してください。");
                foreach (var change in patch)
                {
                    string field = change.Key switch
                    {
                        "setPrimary" => "isPrimary", "resetFraming" => "needsFramingReset",
                        "evalMode" => "requestedEvalMode", _ => change.Key
                    };
                    if (field == "coverVisualId" && saved.Text(field) == change.Value?.GetValue<string>()) continue;
                    CheckSavedField(saved, field, change.Value);
                }
                page.LiveMessage(message);
            }
            finally { if (Active) await Read(); }
        }

        private static void CheckSavedField(JsonElement saved, string field, JsonNode? expected)
        {
            if (!saved.TryGetProperty(field, out var value) || !JsonNode.DeepEquals(JsonNode.Parse(value.GetRawText()), expected))
                throw new InvalidOperationException("変更結果を確認できません。履歴を読み直してください。");
        }
    }
}
