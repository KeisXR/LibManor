using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json.Nodes;
using Windows.ApplicationModel.DataTransfer;

namespace LibManor;

public sealed partial class MainPage
{
    private Border MaintenanceSettings(string title, string note, out FrameworkElement action, string? shortcut)
    {
        static StackPanel Caption(string label, string detail)
        {
            var text = new StackPanel { Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
            var heading = Paragraph(label);
            heading.IsTextSelectionEnabled = false;
            heading.FontWeight = Microsoft.UI.Text.FontWeights.SemiBold;
            text.Children.Add(heading);
            text.Children.Add(InspectorNote(detail));
            return text;
        }

        var body = new StackPanel { Spacing = 12 };
        string[] scopes = ["other", "unclassified", "both"];
        int selected = 2;
        var scope = LibraryPages.Choices("書き出す対象", ["その他", "未分類", "両方"], selected, i => selected = i);
        body.Children.Add(LibraryPages.Band(Caption("対象",
            "「その他」はカテゴリがその他の商品です。未分類はカテゴリが決まっていない商品です。"), scope, 530));

        var actions = new CommandStrip();
        Button Export(string label, Func<string, Task> run) => Operation(label, async () =>
        {
            scope.IsEnabled = false;
            foreach (Button button in actions.Children) button.IsEnabled = false;
            try { await run(scopes[selected]); }
            finally
            {
                scope.IsEnabled = true;
                foreach (Button button in actions.Children) button.IsEnabled = true;
            }
        });
        actions.Children.Add(Export("分類改善用データを書き出す", SaveClassificationFeedback));
#if WINDOWS
        actions.Children.Add(Export("クリップボードにコピー", CopyClassificationFeedback));
#endif
        body.Children.Add(new Border { Height = 1, Background = SettingsBrush("RuleBrush") });
        body.Children.Add(LibraryPages.Band(Caption("分類改善用データ",
            "説明の先頭、手動で移した履歴、いま固定している分類を JSON にします。接続用のコードやファイルの場所は含めません。自動送信はしません。"),
            actions, 720));

        var maintenance = new CommandStrip();
        maintenance.Children.Add(Operation("初期データを追加", RestoreSeed));
        maintenance.Children.Add(Operation("対応表を再適用", ResolveKnowledge));
        body.Children.Add(new Border { Height = 1, Background = SettingsBrush("RuleBrush") });
        body.Children.Add(LibraryPages.Band(Caption("メンテナンス",
            "不足している初期データの追加や、商品の対応アバターの見直しを行います。通常は更新・編集時に自動で見直します。"),
            maintenance, 600));

        var section = new Expander
        {
            Header = Caption(title, note), Content = body,
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
        };
        AutomationProperties.SetName(section, title);
        section.IsExpanded = shortcut != null;
        action = shortcut switch
        {
            "classification-feedback" => (Button)actions.Children[0],
            "maintenance-tools" => (Button)maintenance.Children[0],
            _ => section
        };
        return new Border { Padding = new(0, 8, 0, 8), CornerRadius = new(6), Child = section };
    }

    private async Task SaveClassificationFeedback(string scope)
    {
#if WINDOWS
        // PickFileResult supplies the chosen path without first creating or truncating a file.
        var picker = new Microsoft.Windows.Storage.Pickers.FileSavePicker(
            Microsoft.UI.Win32Interop.GetWindowIdFromWindow(pickerOwner)) { Title = "分類改善用データを保存" };
#else
        var picker = new Windows.Storage.Pickers.FileSavePicker();
#endif
        picker.SuggestedFileName = "vrclibman-classification-feedback";
        picker.FileTypeChoices.Add("JSON", new List<string> { ".json" });
        picker.DefaultFileExtension = ".json";
        var file = await picker.PickSaveFileAsync();
        if (file == null) return;
        await Host.Send(new JsonObject
        {
            ["op"] = "saveClassificationFeedback", ["scope"] = scope,
            ["path"] = LocalImportPath(file.Path), ["confirmed"] = true
        });
        LiveMessage("分類改善用データを保存しました");
    }

#if WINDOWS
    private async Task CopyClassificationFeedback(string scope)
    {
        var json = await Host.Send(new JsonObject { ["op"] = "classificationFeedback", ["scope"] = scope });
        bool copied;
        try
        {
            var data = new DataPackage();
            data.SetText(json.GetString()!);
            var options = new ClipboardContentOptions { IsAllowedInHistory = false, IsRoamable = false };
            copied = Clipboard.SetContentWithOptions(data, options);
        }
        catch (Exception) { copied = false; }
        if (!copied) throw new InvalidOperationException("クリップボードにコピーできません");
        LiveMessage("分類改善用データをクリップボードにコピーしました");
    }
#endif
}
