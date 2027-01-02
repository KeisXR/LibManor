using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // Leave room for Back and Cancel. Loose assets count as one package.
    private static string UnityHandoffButton(int count, bool allowDirect) =>
        !allowDirect ? "検査に進む" : count > 1 ? $"{count:N0} 件を渡す" : "Unity に渡す";

    private static string UnityHandoffNote(int count, bool scoped, bool allowDirect) =>
        (scoped ? "登録先と一致したら、" : "起動中の Unity を確認し、") +
        $"パッケージ {count:N0} 件を検査します。" + (allowDirect
            ? "追加の確認が不要なら、そのまま Unity に渡します。"
            : "検査結果を確認するまで Unity には渡しません。");

    private async Task<(bool Accepted, JsonObject? Target, bool Back, bool HadChoice)?> ProjectTarget(
        UnityProject expected, bool canBack, int count, UnityLaunchChoice launch,
        Func<UnityProject?, Task<System.Text.Json.JsonElement>> discover, string? changed, string[] entries, bool allowDirect)
    {
        while (true)
        {
            var owner = Host;
            var check = await AwaitUnityPreparation(owner, discover(expected), canBack, expected.Name, count);
            if (check.Stopped) return (false, null, check.Back, false);
            if (!IsLoaded || client.Host != owner) return (false, null, false, false);
            var data = check.Value;
            int index = UnityDestination.ProjectWindow(data, expected);
            if (index >= 0 && changed == null)
            {
                var window = data.Rows("instances")[index];
                return (true, new JsonObject
                {
                    ["window"] = window.Text("window"), ["pid"] = window.Number("pid")
                }, false, launch.CanReselect);
            }

            var panel = new StackPanel { Spacing = 10 };
            if (changed != null) panel.Children.Add(Paragraph(changed));
            panel.Children.Add(InspectorHeading(InspectionDisplay.Label(expected.Name)));
            panel.Children.Add(InspectorNote($"Unity {InspectionDisplay.Label(expected.Version)}"));
            if (!string.IsNullOrWhiteSpace(expected.ProjectFolder))
                panel.Children.Add(InspectorNote(InspectionDisplay.Label(expected.ProjectFolder)));
            ShowSelectedEntries(panel, entries);
            var status = Paragraph(UnityDestination.ProjectStatusMessage(data, expected));
            panel.Children.Add(status);
            var dialog = Prompt("渡す先のプロジェクトを確認", new ScrollViewer { Content = panel, MaxHeight = 360 }, UnityHandoffButton(count, allowDirect));
            bool reselect = false;
            if (launch.CanReselect)
            {
                var change = new Button { Content = "渡す先を選び直す" };
                change.Click += (_, _) =>
                {
                    if (!change.IsLoaded || !dialog.IsPrimaryButtonEnabled) return;
                    reselect = true;
                    dialog.Hide();
                };
                // The existing launch action disables the dialog while opening.
                dialog.RegisterPropertyChangedCallback(ContentDialog.IsPrimaryButtonEnabledProperty,
                    (_, _) => change.IsEnabled = dialog.IsPrimaryButtonEnabled);
                panel.Children.Add(change);
            }
            if (data.Text("projectStatus") == "closed" &&
                await ImportProjectOptions(null, null, dialog, expected, choose: _ => status.Visibility = Visibility.Collapsed) is { } options)
                panel.Children.Add(options);
            if (!IsLoaded || client.Host != owner) return (false, null, false, false);
            panel.Children.Add(InspectorNote(UnityHandoffNote(count, scoped: true, allowDirect)));
            dialog.DefaultButton = ContentDialogButton.None;
            if (canBack) dialog.SecondaryButtonText = "戻る";
            var result = await dialog.ShowAsync();
            if (!IsLoaded || client.Host != owner) return (false, null, false, false);
            if (reselect)
            {
                launch.Reselect();
                return null;
            }
            if (result != ContentDialogResult.Primary)
                return (false, null, result == ContentDialogResult.Secondary, false);
            changed = null;
        }
    }

    // Part of the existing retry dialog. Opening a project never triggers
    // inspection, confirmation, a transfer or a second dialog.
    private async Task<FrameworkElement?> ImportProjectOptions(string? id, string[]? avatars, ContentDialog dialog,
        UnityProject? expected = null, Action<UnityProject>? choose = null, Button? refresh = null,
        Action? reselect = null)
    {
        if (!IsTrial || (expected == null && (choose == null || (string.IsNullOrWhiteSpace(id) && avatars == null)))) return null;
        var owner = client.Host;
        async Task<UnityDestination.LaunchOption[]> Candidates()
        {
#if LIBMANOR_TRIAL_SMOKE
            if (dialog.Tag is SetLaunchSample sample)
                return UnityDestination.LaunchOptions(sample.Options, avatars, expected);
#endif
            var request = new JsonObject
            {
                ["op"] = "instances", ["includeProjects"] = true, ["includeLaunchProjects"] = true,
                ["boothId"] = id
            };
            if (expected != null) request["projectId"] = expected.Id;
            if (owner == null || owner != client.Host) return [];
            var response = await owner.Send(request);
            return owner == client.Host ? UnityDestination.LaunchOptions(response, avatars, expected) : [];
        }

        UnityDestination.LaunchOption[] projects;
        try { projects = await Candidates(); }
        catch (Exception ex) when (ex is InvalidOperationException or FormatException or System.Text.Json.JsonException or IOException)
        {
            return null;
        }
        if (projects.Length == 0) return null;

        var panel = new StackPanel { Spacing = 8 };
        var rows = new StackPanel { Spacing = 6 };
        // Disable both keyboard and pointer interaction, including "さらに表示".
        // A new batch shares this container after the user changes destination.
        var choices = new ContentControl
        {
            Content = rows, IsTabStop = false, HorizontalContentAlignment = HorizontalAlignment.Stretch
        };
        var originalTitle = dialog.Title;
        var heading = InspectorHeading(avatars == null && expected == null ? "関連するプロジェクトを Unity で開く" : "プロジェクトを Unity で開く");
        panel.Children.Add(heading);
        const string conflict = "同じ名前と Unity の版の登録が複数あるため、ここからは開けません。プロジェクト一覧で保存場所を確認してください。";
        var note = InspectorNote(projects.All(p => p.Ambiguous) ? conflict :
            "「開く」で実際のプロジェクトが起動します。ファイルはまだ渡しません。");
        AutomationProperties.SetLiveSetting(note, AutomationLiveSetting.Polite);
        panel.Children.Add(note);
        panel.Children.Add(choices);
        bool opening = false;
        bool alternatives = false;
        // Failed launches must not automatically release their registered
        // target. Offer fresh rows, but change it only on an explicit click.
        void ShowAlternatives(UnityDestination.LaunchOption[] available)
        {
            if (reselect == null || !available.Any(p => !p.Ambiguous)) return;
            rows.Children.Clear();
            AppendBatch(rows, available, Draw);
            alternatives = true;
            note.Text += "\n「開く」でプロジェクトを選び直せます。ファイルはまだ渡していません。";
        }
        var again = new Button { Content = "渡す先を選び直す", Visibility = Visibility.Collapsed };
        if (reselect != null)
        {
            panel.Children.Add(again);
            again.Click += async (_, _) =>
            {
                if ((!opening && !alternatives) || !again.IsEnabled || !again.IsLoaded || owner != client.Host) return;
                choices.IsEnabled = again.IsEnabled = dialog.IsPrimaryButtonEnabled = false;
                note.Text = "起動中の Unity とプロジェクトを確認しています…";
                try
                {
                    var available = await Candidates();
                    if (!panel.IsLoaded) return;
                    rows.Children.Clear();
                    AppendBatch(rows, available, Draw);
                    dialog.Title = originalTitle;
                    heading.Visibility = Visibility.Visible;
                    reselect();
                    alternatives = false;
                    opening = false;
                    again.Visibility = Visibility.Collapsed;
                    choices.IsEnabled = true;
                    choices.Visibility = Visibility.Visible;
                    note.Text = available.Length == 0
                        ? $"新しく開ける候補はありません。「{dialog.PrimaryButtonText}」で起動中の Unity を確認してください。"
                        : available.All(p => p.Ambiguous) ? conflict
                        : $"「開く」でプロジェクトを起動します。すでに開いている場合は「{dialog.PrimaryButtonText}」を押してください。";
                }
                catch (Exception ex)
                {
                    if (panel.IsLoaded) note.Text = ex is InvalidOperationException ? ex.Message : "候補を確認できませんでした。";
                }
                finally
                {
                    if (alternatives) choices.IsEnabled = true;
                    if (panel.IsLoaded) again.IsEnabled = dialog.IsPrimaryButtonEnabled = true;
                }
            };
        }
        AppendBatch(rows, projects, Draw);
        return panel;

        UIElement Draw(UnityDestination.LaunchOption option)
        {
            var project = option.Project;
            var name = InspectionDisplay.Label(project.Name);
            var version = InspectionDisplay.Label(project.Version);
            var folder = InspectionDisplay.Label(project.ProjectFolder);
            var caption = new StackPanel { Spacing = 2 };
            caption.Children.Add(Paragraph(name));
            caption.Children.Add(InspectorNote("Unity " + version));
            if (!string.IsNullOrWhiteSpace(folder)) ToolTipService.SetToolTip(caption, folder);
            if (option.Ambiguous)
            {
                if (!string.IsNullOrWhiteSpace(folder)) caption.Children.Add(InspectorNote(folder));
                caption.Children.Add(InspectorNote("同名・同一バージョンのため起動できません"));
                return caption;
            }
            var open = new Button { Content = "開く", VerticalAlignment = VerticalAlignment.Center };
            AutomationProperties.SetName(open, name + " を Unity " + version + " で開く");
            if (!string.IsNullOrWhiteSpace(folder))
            {
                ToolTipService.SetToolTip(open, folder);
                AutomationProperties.SetHelpText(open, folder);
            }
            open.Click += async (_, _) =>
            {
                if (opening || !open.IsLoaded || !choices.IsEnabled || owner != client.Host) return;
                opening = true;
                choices.IsEnabled = false;
                again.Visibility = Visibility.Collapsed;
                open.Content = "確認しています…";
                dialog.IsPrimaryButtonEnabled = dialog.IsSecondaryButtonEnabled = false;
                if (refresh != null) refresh.IsEnabled = false;
                note.Text = name + " の起動状況を確認しています…";
                bool requested = false;
                try
                {
                    // Bind the user's choice before the first await. A slow
                    // launch or a missing reply must never select another editor.
                    if (alternatives)
                    {
                        alternatives = false;
                        reselect?.Invoke();
                    }
                    choose?.Invoke(project);
                    // Choosing a project can change the primary action. The set
                    // picker has its own refresh button and never sends on refresh.
                    string nextAction = refresh?.Content as string ?? dialog.PrimaryButtonText;
                    // Project visibility, compatibility, Unity version and
                    // sync ownership may have changed while the dialog was open.
                    var current = await Candidates();
                    if (!panel.IsLoaded) return;
                    if (!current.Any(p => p.Matches(project)))
                    {
                        note.Text = $"起動状況か登録が変わりました。正しいプロジェクトが開いていれば「{nextAction}」に進めます。";
                        ShowAlternatives(current);
                        return;
                    }
                    open.Content = "起動しています…";
                    note.Text = name + " を Unity で開いています…";
                    requested = true;
#if LIBMANOR_TRIAL_SMOKE
                    if (dialog.Tag is SetLaunchSample sample) throw sample.FailedLaunch();
#endif
                    var result = await Request("projectOpen", project.Id);
                    if (!panel.IsLoaded) return;
                    // The set picker stays open across refreshes. Keep its title and
                    // replace only the heading in its launch section.
                    bool alreadyOpen = result.Flag("alreadyOpen");
                    string waiting = alreadyOpen ? "プロジェクトは開いています" : "Unity の起動を待っています";
                    if (refresh != null) heading.Text = waiting;
                    else
                    {
                        dialog.Title = waiting;
                        heading.Visibility = Visibility.Collapsed;
                    }
                    note.Text = (alreadyOpen ? name + " はすでに Unity で開いています。" : name + " を Unity で開いています。")
                        + $"Unity の準備ができたら「{nextAction}」を押してください。";
                }
                catch (Exception ex)
                {
                    if (panel.IsLoaded) note.Text = ex is InvalidOperationException ? ex.Message
                        : "起動状況を確認できません。プロジェクト一覧を確認してください。";
                    if (requested && reselect != null && panel.IsLoaded)
                    {
                        // A failed reply can also mean the editor started.
                        // Never replay projectOpen or reuse a pre-launch list.
                        try
                        {
                            var remaining = await Candidates();
                            if (panel.IsLoaded) ShowAlternatives(remaining);
                        }
                        catch (Exception error) when (error is InvalidOperationException or FormatException or System.Text.Json.JsonException or IOException)
                        {
                            // Keep the original error and the manual refresh action.
                        }
                    }
                }
                finally
                {
                    // The project list may have been collapsed while awaiting the host.
                    if (alternatives)
                    {
                        opening = false;
                        choices.IsEnabled = true;
                    }
                    else choices.Visibility = Visibility.Collapsed;
                    if (panel.IsLoaded && reselect != null) again.Visibility = Visibility.Visible;
                    if (refresh != null) refresh.IsEnabled = true;
                    else if (panel.IsLoaded) dialog.IsPrimaryButtonEnabled = dialog.IsSecondaryButtonEnabled = true;
                }
            };
            return InspectorLine(caption, open);
        }
    }
}
