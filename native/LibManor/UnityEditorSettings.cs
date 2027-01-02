using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;
using Windows.Storage.Pickers;

namespace LibManor;

public sealed partial class MainPage
{
    // Both the settings row and the import picker have an explicit "unset"
    // choice. A missing saved editor must never silently select that choice.
    private sealed class UnityEditorChoices(JsonElement status)
    {
        internal JsonElement[] Editors { get; } = status.Rows("editors")
            .Where(editor => !string.IsNullOrWhiteSpace(editor.Text("path"))).ToArray();
        internal string SelectedPath { get; } = status.Text("selectedPath");
        internal string PathAt(int index) => index == 0 ? "" : Editors[index - 1].Text("path");
        internal int SelectedIndex
        {
            get
            {
                if (SelectedPath.Length == 0) return 0;
                if (status.Flag("selectedMissing")) return -1;
                for (int i = 1; i <= Editors.Length; i++)
                {
                    string path = PathAt(i);
                    if (OperatingSystem.IsWindows()
                        ? string.Equals(path.Replace('/', '\\'), SelectedPath.Replace('/', '\\'), StringComparison.OrdinalIgnoreCase)
                        : path == SelectedPath) return i;
                }
                return -1;
            }
        }
    }

    private static string UnityEditorLabel(JsonElement editor)
    {
        string source = editor.Text("source") switch
        {
            "hub" => "Unity Hub", "folder" => "インストール先", "manual" => "手動で指定", _ => "検出元不明"
        };
        string version = editor.Text("version");
        return $"{(version.Length > 0 ? version : "バージョン不明")}（{source}）";
    }

    private async Task<string?> BrowseUnityEditor()
    {
        try
        {
            var picker = new FileOpenPicker();
            picker.FileTypeFilter.Add(".exe");
#if WINDOWS
            WinRT.Interop.InitializeWithWindow.Initialize(picker, pickerOwner);
#endif
            string? chosen = (await picker.PickSingleFileAsync())?.Path;
            return string.IsNullOrWhiteSpace(chosen) ? null : chosen;
        }
        catch (OperationCanceledException) { return null; }
        catch (Exception)
        {
            throw new InvalidOperationException("Unity を選ぶ画面を開けませんでした。「パスを指定」から入力してください。");
        }
    }

    private static Task<JsonElement> SaveUnityEditor(DesktopHost owner, string path) =>
        owner.Send(new JsonObject { ["op"] = "editor", ["path"] = path });

    private Border UnityEditorSettings(Setting setting, out FrameworkElement action, string? shortcut)
    {
        var owner = Host;
        var body = new StackPanel { Spacing = 9 };
        var select = new ComboBox { HorizontalAlignment = HorizontalAlignment.Stretch, MinWidth = 0,
            IsEnabled = false, PlaceholderText = "確認中…" };
        AutomationProperties.SetName(select, setting.Title);
        var heading = new StackPanel { Spacing = 4, Children = { InspectorHeading(setting.Title), InspectorNote(setting.Note) } };
        body.Children.Add(LibraryPages.Band(heading, select, 520, 256));
        var path = Paragraph("", 13);
        path.Visibility = Visibility.Collapsed;
        body.Children.Add(path);

        var summary = InspectorNote("確認中…");
        AutomationProperties.SetLiveSetting(summary, AutomationLiveSetting.Polite);
        var search = new StackPanel { Spacing = 4, Children = { InspectorHeading("Unity を探す"), summary } };
        var detect = new Button { Content = "再検出", IsEnabled = false };
        var browse = new Button { Content = "参照…", IsEnabled = false, Visibility = If(OperatingSystem.IsWindows()) };
        AutomationProperties.SetName(detect, "Unity を再検出");
        AutomationProperties.SetName(browse, "Unity.exe を参照");
        ToolTipService.SetToolTip(browse, "Unity.exe を選び、既定の Unity に設定します。");
        var buttons = new CommandStrip { Spacing = 8, Children = { detect, browse } };
        body.Children.Add(LibraryPages.Band(search, buttons, 440));
        action = shortcut == "unity-detect" ? detect : select;

        var details = new StackPanel { Spacing = 8 };
        details.Children.Add(InspectorNote("Unity Hub の記録とインストール先を調べます。Unity Hub や Unity は起動しません。"));
        var locations = Paragraph("", 13);
        details.Children.Add(locations);
        var manual = new TextBox { Header = "Unity エディターのパス", IsSpellCheckEnabled = false };
        var apply = new Button { Content = "設定", IsEnabled = false, VerticalAlignment = VerticalAlignment.Bottom };
        AutomationProperties.SetName(apply, "入力した Unity を既定に設定");
        details.Children.Add(LibraryPages.Band(manual, apply, 380));
        body.Children.Add(new Expander
        {
            Header = "Unity の検出について・パスを指定", Content = details,
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
        });

        UnityEditorChoices? choices = null;
        bool pending = false, rendering = false;
        int revision = 0;
        bool Active() => body.IsLoaded && client.Host == owner;
        void Enable()
        {
            select.IsEnabled = !pending && choices != null;
            detect.IsEnabled = browse.IsEnabled = manual.IsEnabled = !pending;
            apply.IsEnabled = !pending && !string.IsNullOrWhiteSpace(manual.Text) && manual.Text.Trim() != choices?.SelectedPath;
        }
        void Draw(JsonElement status, bool saved)
        {
            var next = new UnityEditorChoices(status);
            if (saved || choices == null || manual.Text == choices.SelectedPath) manual.Text = next.SelectedPath;
            choices = next;
            rendering = true;
            try
            {
                select.Items.Clear();
                select.Items.Add("未設定");
                foreach (var editor in next.Editors)
                {
                    var item = new ComboBoxItem { Content = UnityEditorLabel(editor) };
                    ToolTipService.SetToolTip(item, editor.Text("path"));
                    AutomationProperties.SetName(item, $"{item.Content}　{editor.Text("path")}");
                    select.Items.Add(item);
                }
                select.SelectedIndex = next.SelectedIndex;
                select.PlaceholderText = "保存した Unity が見つかりません";
            }
            finally { rendering = false; }
            path.Text = (next.SelectedIndex < 0 ? "保存した Unity が見つかりません。選び直してください。\n" : "") + next.SelectedPath;
            path.Visibility = If(next.SelectedPath.Length != 0);
            summary.Text = next.Editors.Length == 0 ? "見つかりませんでした。" : $"{next.Editors.Length:N0} 件見つかりました。";
            var lines = status.Rows("searched").Select(row => row.GetString()).ToList();
            if (lines.Count > 0) lines.Insert(0, "調べた場所");
            if (!status.Flag("hubFound")) lines.Add("Unity Hub の設定フォルダーが見つかりませんでした。");
            locations.Text = string.Join("\n", lines);
            locations.Visibility = If(lines.Count > 0);
        }
        async Task Detect()
        {
            if (pending || !Active()) return;
            int request = ++revision;
            pending = true;
            Enable();
            summary.Text = "確認中…";
            try
            {
                var status = await owner.Send(new JsonObject { ["op"] = "editors" });
                if (Active() && request == revision) Draw(status, false);
            }
            catch (Exception)
            {
                if (!Active() || request != revision) return;
                summary.Text = "Unity の検出に失敗しました。再検出するか、パスを指定してください。";
                if (choices == null) select.PlaceholderText = "検出できませんでした";
            }
            finally
            {
                if (request == revision) { pending = false; Enable(); }
            }
        }
        // Only the explicit unset option sends an empty path. Cancelling a
        // picker must preserve the old selection, including a missing one.
        void Save(string? chosen)
        {
            if (pending || !Active()) return;
            if (busy) { summary.Text = "実行中の作業が終わってから設定してください。"; return; }
            LiveWork("既定の Unity を設定", async () =>
            {
                int request = ++revision;
                pending = true;
                Enable();
                try
                {
                    string? target = chosen ?? await BrowseUnityEditor();
                    if (target == null || !Active() || request != revision) return;
                    var status = await SaveUnityEditor(owner, target);
                    // Refresh project availability on the next visit without replacing this page.
                    if (owner == client.Host) projectSource = null;
                    if (Active() && request == revision) Draw(status, true);
                }
                finally
                {
                    if (request == revision) { pending = false; Enable(); }
                }
            }, compact: true);
        }
        select.SelectionChanged += (_, _) =>
        {
            if (rendering || choices == null || select.SelectedIndex < 0) return;
            int index = select.SelectedIndex;
            if (index == choices.SelectedIndex) return;
            rendering = true;
            select.SelectedIndex = choices.SelectedIndex;
            rendering = false;
            Save(choices.PathAt(index));
        };
        manual.TextChanged += (_, _) => Enable();
        apply.Click += (_, _) => { if (!string.IsNullOrWhiteSpace(manual.Text)) Save(manual.Text.Trim()); };
        detect.Click += async (_, _) => await Detect();
        browse.Click += (_, _) => Save(null);
        body.Loaded += async (_, _) => await Detect();
        body.Unloaded += (_, _) => { revision++; pending = false; };
        return new Border { Padding = new(0, 8, 0, 8), CornerRadius = new(6), Child = body };
    }
}
