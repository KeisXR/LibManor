using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed partial class TrialHistoryView
    {
        // Refreshing the timeline immediately after a cache clear would
        // regenerate the thumbnails. Only request the read-only breakdown.
        private Button VisualSettingsButton(string path) =>
            Action("保存先・容量・設定", () => VisualOptions(path), false);

        private async Task VisualOptions(string path)
        {
            int ticket = revision;
            bool Current() => Active && revision == ticket;
            var status = await Send("status");
            if (!Current()) return;
            var form = new StackPanel { Spacing = 8, MinWidth = Math.Clamp(page.ActualWidth - 120, 265, 435) };
            var storage = new StackPanel { Spacing = 9 };
            var settings = new StackPanel { Spacing = 10, Visibility = Visibility.Collapsed };
            var sections = new StackPanel();
            sections.Children.Add(storage);
            sections.Children.Add(settings);
            var scroll = Scroll(sections);
            scroll.MaxHeight = Math.Clamp(page.ActualHeight - 310, 165, 425);
            var dialog = page.Prompt("保存先・容量・設定", form, "キャッシュのみクリア…", true);
            var choices = new BrowseControls.Choices("容量と設定の切替", ["保存先と使用容量", "自動撮影の設定・保持世代数"], true, 0);
            form.Children.Add(choices.Panel);
            form.Children.Add(scroll);
            bool editing = false;
            bool requestMove = false;
            long cache = 0;
            JsonObject? changes = null;
            var move = page.LiveButton("保存先を変更…", () => { requestMove = true; dialog.Hide(); });
            var projectLocation = LibraryPages.Line(InspectorHeading(project.Name, 16), move);
            var moveNotice = InspectorNote("");
            void Validate()
            {
                string reason = MoveRestriction(status);
                if (reason == "" && changes is { Count: > 0 }) reason = "移動の前に、変更した撮影設定を保存してください。";
                moveNotice.Text = reason;
                moveNotice.Visibility = reason == "" ? Visibility.Collapsed : Visibility.Visible;
                move.IsEnabled = reason == "";
                dialog.PrimaryButtonText = editing ? "設定を保存" : "キャッシュのみクリア…";
                dialog.IsPrimaryButtonEnabled = editing ? changes is { Count: > 0 } : cache > 0;
                dialog.CloseButtonText = changes is { Count: > 0 } ? "キャンセル" : "閉じる";
            }
            choices.Changed += choice =>
            {
                editing = choice == 1;
                storage.Visibility = editing ? Visibility.Collapsed : Visibility.Visible;
                settings.Visibility = editing ? Visibility.Visible : Visibility.Collapsed;
                scroll.ChangeView(null, 0, null, true);
                Validate();
            };
            try
            {
                var saved = await Send("visualSettings");
                if (!Current()) return;
                CaptureForm(settings, saved, status, patch => { changes = patch; Validate(); });
            }
            catch (InvalidOperationException error)
            {
                settings.Children.Clear();
                settings.Children.Add(Paragraph("撮影設定を確認できません。 " + error.Message));
            }
            async Task RefreshStorage(string notice)
            {
                storage.Children.Clear();
                cache = 0;
                if (notice != "") storage.Children.Add(Paragraph(notice));
                storage.Children.Add(projectLocation);
                string location = status.Text("storePath") is { Length: > 0 } current ? current : path;
                storage.Children.Add(Paragraph(HistoryPath(location == "" ? status.Text("historyRoot") : location), 13));
                storage.Children.Add(moveNotice);
                try
                {
                    var usage = await Send("visualStorage");
                    if (!Current()) return;
                    ShowVisualUsage(storage, usage);
                    cache = usage.Number("cacheBytes");
                }
                catch (InvalidOperationException error)
                {
                    storage.Children.Add(Paragraph("容量の内訳を確認できません。 " + error.Message));
                }
                Validate();
            }

            if (!Current()) return;
            await RefreshStorage("");
            while (Current())
            {
                if (await dialog.ShowAsync() != ContentDialogResult.Primary || !Current())
                {
                    if (!requestMove || !Current() || !move.IsEnabled) return;
                    requestMove = false;
                    if (await MoveProjectHistory(status)) return;
                    continue;
                }
                if (editing)
                {
                    var patch = changes;
                    if (patch is not { Count: > 0 }) return;
                    var saved = await Send("visualSettings", new JsonObject { ["patch"] = patch, ["confirmed"] = true });
                    if (!Current()) return;
                    foreach (var change in patch) CheckSavedField(saved, change.Key, change.Value);
                    page.LiveMessage("作業中のバックアップと自動撮影の設定を保存しました。");
                    return;
                }
                if (cache <= 0) return;
                if (!await page.ConfirmLive("キャッシュのみクリアしますか？",
                    $"「{project.Name}」の再生成できるサムネイルと表示用の画像（約 {FormatSize(cache)}）を削除します。\n\n元の画像、復元点、保護やお気に入りの設定は残ります。",
                    "キャッシュのみクリア")) continue;
                if (!Current()) return;
                string result;
                try
                {
                    var removed = await Send("visualClearCache", new JsonObject { ["confirmed"] = true });
                    long bytes = removed.Number("removedThumbBytes") + removed.Number("removedMirrorBytes");
                    result = $"キャッシュを {removed.Number("removedFiles"):N0} 件、{FormatSize(bytes)} 解放しました。";
                }
                catch (InvalidOperationException error) { result = "キャッシュをクリアできませんでした。 " + error.Message; }
                if (!Current()) return;
                await RefreshStorage(result);
            }
        }

        private static void ShowVisualUsage(StackPanel body, JsonElement data)
        {
            var parts = new[]
            {
                ("改変履歴本体", data.Number("historyBodyBytes"), "LibManorIndicator"),
                ($"自動撮影画像　{data.Number("autoCaptureCount"):N0} 件", data.Number("autoCaptureBytes"), "GoodBrush"),
                ($"手動追加写真　{data.Number("manualPhotoCount"):N0} 件", data.Number("manualPhotoBytes"), "PrimaryBrush"),
                ("サムネイルキャッシュ", data.Number("cacheBytes"), "MutedBrush")
            };
            long total = parts.Sum(part => part.Item2);
            body.Children.Add(InspectorHeading($"使用容量　{FormatSize(total)}"));
            var bar = new Grid { Height = 8, CornerRadius = new CornerRadius(4) };
            AutomationProperties.SetName(bar, "改変履歴本体・自動撮影画像・手動追加写真・サムネイルキャッシュの容量比率");
            if (total > 0) body.Children.Add(bar);
            foreach (var (name, amount, key) in parts)
            {
                var brush = SettingsBrush(key);
                if (amount > 0)
                {
                    bar.ColumnDefinitions.Add(new ColumnDefinition { Width = new((double)amount / total, GridUnitType.Star) });
                    BrowseControls.Place(bar, new Border { Background = brush }, bar.ColumnDefinitions.Count - 1);
                }
                var line = BrowseControls.Line(GridLength.Auto, BrowseControls.Star, GridLength.Auto);
                BrowseControls.Place(line, new Border { Width = 9, Height = 9, CornerRadius = new CornerRadius(2), Background = brush }, 0);
                BrowseControls.Place(line, Paragraph(name, 13), 1);
                BrowseControls.Place(line, Paragraph(FormatSize(amount), 13), 2);
                body.Children.Add(line);
            }
            if (data.Flag("overMaxLimit") || data.Flag("overWarnLimit"))
            {
                bool over = data.Flag("overMaxLimit");
                body.Children.Add(Paragraph($"画像容量が{(over ? "整理の目安" : "警告値")}に達しました。撮影は続き、画像は自動で削除されません。"));
                if (over && data.Number("reclaimableVisualOnlyCount") > 0)
                    body.Children.Add(InspectorNote($"整理候補　保護・お気に入りを除く見た目のみの記録 {data.Number("reclaimableVisualOnlyCount"):N0} 件（約 {FormatSize(data.Number("reclaimableVisualOnlyBytes"))}）"));
            }
            body.Children.Add(InspectorNote("キャッシュのクリアで削除するのは、再生成できるサムネイルと表示用の画像だけです。復元点と元画像は残ります。"));
        }

        private static void CaptureForm(StackPanel body, JsonElement saved, JsonElement status, Action<JsonObject?> changed)
        {
            const long mib = 1024 * 1024;
            if (Bytes(saved, "warnBytes") is not long warn || Bytes(saved, "maxBytes") is not long limit ||
                Bytes(saved, "maxCaptureDurationMs") is not long duration || Bytes(saved, "workingBackupLimit") == null ||
                Bytes(saved, "debounceSeconds") == null || Bytes(saved, "minIntervalSeconds") == null ||
                saved.Text("evalMode") == "" || !saved.TryGetProperty("enabled", out _) || !saved.TryGetProperty("captureInactiveAvatars", out _))
                throw new InvalidOperationException("現在の設定を読み直してください。");

            var optionValues = new Dictionary<ComboBox, long[]>();
            ComboBox Choice(string header, string field, long[] options, Func<long, string> label)
            {
                long current = saved.Number(field);
                var values = options.Append(current).Distinct().OrderBy(v => v == 0 ? long.MaxValue : v).ToArray();
                var box = new ComboBox
                {
                    Header = header, HorizontalAlignment = HorizontalAlignment.Stretch,
                    ItemsSource = values.Select(label).ToArray(), SelectedIndex = Array.IndexOf(values, current)
                };
                optionValues.Add(box, values);
                return box;
            }
            long Selected(ComboBox box) => optionValues[box][box.SelectedIndex];
            static TextBox Input(string label, string text) => new() { Header = label, Text = text };
            static string MiB(long value) => (value / (decimal)mib).ToString("0.####################", CultureInfo.InvariantCulture);
            static bool ReadMiB(string text, out long bytes)
            {
                bytes = 0;
                if (!decimal.TryParse(text.Trim(), NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var value)
                    || value <= 0 || value > long.MaxValue / mib) return false;
                decimal exact = value * mib;
                if (decimal.Truncate(exact) != exact) return false;
                bytes = (long)exact;
                return true;
            }

            var retention = Choice("作業中のバックアップの保持世代数", "workingBackupLimit", [5, 10, 30, 50, 100, 300, 500, 1000],
                v => v == 0 ? "無制限" : $"{v:N0} 世代" + (v == 100 ? "（既定）" : ""));
            var enabled = new ToggleSwitch { Header = "自動撮影を有効にする", IsOn = saved.Flag("enabled") };
            var inactive = new ToggleSwitch { Header = "非表示のアバターも撮影する", IsOn = saved.Flag("captureInactiveAvatars") };
            var debounce = Choice("保存後の待機時間", "debounceSeconds", [3, 5, 10], v => $"{v} 秒");
            var interval = Choice("最小撮影間隔", "minIntervalSeconds", [30, 60, 180, 300], v => $"{v} 秒");
            var mode = EvaluationMode(saved.Text("evalMode"));
            int originalMode = mode.SelectedIndex;
            var freeze = Input("撮影時の停止時間の上限目安（ms）", duration.ToString(CultureInfo.InvariantCulture));
            var warning = Input("画像容量の警告値（MiB）", MiB(warn));
            var cleanup = Input("画像を整理する目安（MiB）", MiB(limit));
            var error = Paragraph("");
            body.Children.Add(retention);
            body.Children.Add(InspectorNote("定期記録と自動撮影で共通です。次に新しい世代を作るとき、上限を超えた古い時点から整理します。「履歴に残す」で保存した時点は対象外です。"));
            body.Children.Add(ImportDivider());
            body.Children.Add(InspectorNote(CameraNotice(status)));
            body.Children.Add(enabled);
            body.Children.Add(InspectorNote("対応する試用版の Unity 拡張が保存後に全身と顔を撮影し、作業中のバックアップも作ります。この設定でプロジェクトの自動記録は開始しません。"));
            body.Children.Add(inactive);
            body.Children.Add(LibraryPages.Tiles(new FrameworkElement[] { debounce, interval }, 150));
            body.Children.Add(mode);
            body.Children.Add(InspectorNote("隔離ビルド後の撮影は明示的に撮影するときや節目だけです。通常の保存時は保存済み素材を使います。"));
            body.Children.Add(freeze);
            body.Children.Add(InspectorNote("Unity の停止時間が目安を超えると撮影頻度を自動調整します。"));
            body.Children.Add(LibraryPages.Tiles(new FrameworkElement[] { warning, cleanup }, 182));
            body.Children.Add(InspectorNote("整理の目安を超えても撮影は続きます。画像を自動で削除することはありません。"));
            body.Children.Add(error);

            void Validate()
            {
                inactive.IsEnabled = debounce.IsEnabled = interval.IsEnabled = enabled.IsOn;
                void Invalid(string reason)
                {
                    error.Text = reason;
                    error.Visibility = Visibility.Visible;
                    changed(null);
                }
                if (retention.SelectedIndex < 0 || debounce.SelectedIndex < 0 || interval.SelectedIndex < 0 || mode.SelectedIndex < 0)
                {
                    Invalid("選択していない設定があります。");
                    return;
                }
                if (!long.TryParse(freeze.Text.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out long ms) || ms is < 50 or > 60000)
                {
                    Invalid("停止時間の上限目安は 50～60,000 ms の整数で入力してください。");
                    return;
                }
                if (!ReadMiB(warning.Text, out long lower) || !ReadMiB(cleanup.Text, out long upper) || lower > upper)
                {
                    Invalid("容量を正の数で入力し、警告値は整理の目安以下にしてください。");
                    return;
                }
                error.Visibility = Visibility.Collapsed;
                var patch = new JsonObject();
                if (enabled.IsOn != saved.Flag("enabled")) patch["enabled"] = enabled.IsOn;
                if (inactive.IsOn != saved.Flag("captureInactiveAvatars")) patch["captureInactiveAvatars"] = inactive.IsOn;
                if (Selected(retention) != saved.Number("workingBackupLimit")) patch["workingBackupLimit"] = Selected(retention);
                if (Selected(debounce) != saved.Number("debounceSeconds")) patch["debounceSeconds"] = Selected(debounce);
                if (Selected(interval) != saved.Number("minIntervalSeconds")) patch["minIntervalSeconds"] = Selected(interval);
                if (mode.SelectedIndex != originalMode) patch["evalMode"] = mode.SelectedIndex == 1 ? "post_build" : "saved_assets";
                if (ms != duration) patch["maxCaptureDurationMs"] = ms;
                if (lower != warn) patch["warnBytes"] = lower;
                if (upper != limit) patch["maxBytes"] = upper;
                changed(patch);
            }
            foreach (var box in new[] { retention, debounce, interval, mode }) box.SelectionChanged += (_, _) => Validate();
            foreach (var box in new[] { warning, cleanup, freeze }) box.TextChanged += (_, _) => Validate();
            enabled.Toggled += (_, _) => Validate();
            inactive.Toggled += (_, _) => Validate();
            Validate();
        }
    }
}
