using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // As in mergeSetPackageChecks, an installed item alone is not a reason
    // to interrupt a set. Unchecked files still go through the full inspection.
    private static bool NeedsDependencyReview(JsonElement response, bool set) =>
        response.TryGetProperty("dependencies", out var check) && check.Flag("checked") &&
        (check.Rows("missing").Length > 0 || !set && check.Flag("installed"));

    // Read-only lookup. Never send an inspection ID or an authorization from
    // the lookup to the review session. The host rechecks the chosen project.
    private async Task<(ImportNavigation? Navigation, UnityPrecheck? Kept, Dictionary<int, string>? Included)>
        CheckBundledPackages(DesktopHost owner, JsonObject command, int count, string source,
            UnitySelection.Package[]? packages, UnityFileReview? fileReview, bool canBack)
    {
        var request = command.DeepClone().AsObject();
        request["op"] = "packageCheck";
        request["requestId"] = Guid.NewGuid().ToString("N");
        request.Remove("direct");
        var result = await AwaitUnityPreparation(owner, owner.Send(request), canBack, source, count, set: packages != null);
        if (!IsLoaded || client.Host != owner) return (ImportNavigation.End, null, null);
        if (result.Stopped) return (result.Back ? ImportNavigation.ReselectFiles : ImportNavigation.End, null, null);
        var response = result.Value;
        var owners = ProjectTransfer.BundledOwners(command, response, count);
        if (owners.Count == 0 && !NeedsDependencyReview(response, packages != null)) return (null, null, null);
        string project = response.Text("projectId");
        if (string.IsNullOrWhiteSpace(project) || command["projectId"] is { } expected && expected.GetValue<string>() != project)
            throw new InvalidOperationException(ChangedBeforeInspection);

        var original = UnityPrecheck.Create(command, packages, fileReview, count);
        var choice = await ChooseBundledPackages(original, owners, response, source, canBack);
        if (!IsLoaded || client.Host != owner) return (ImportNavigation.End, null, null);
        if (choice.Navigation != null) return (choice.Navigation, null, null);
        var kept = original.Keep(choice.Selected);
        kept.Command["projectId"] = project;
        var included = new Dictionary<int, string>();
        for (int i = 0; i < choice.Selected.Length; ++i)
            if (owners.TryGetValue(choice.Selected[i], out var name)) included.Add(i, name);
        return (null, kept, included);
    }

    private async Task<(ImportNavigation? Navigation, int[] Selected)> ChooseBundledPackages(
        UnityPrecheck original, Dictionary<int, string> owners, JsonElement response, string source, bool canBack)
    {
        var current = client;
        string? product = null;
        var labels = original.Labels;
        bool hasBundles = owners.Count > 0;
        var selected = Enumerable.Range(0, labels.Length).Select(i => !owners.ContainsKey(i)).ToArray();
        var body = new Grid { RowSpacing = 10, MaxHeight = Math.Clamp(ActualHeight - 240, 200, 510) };
        body.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        body.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var list = new StackPanel { Spacing = 8, Padding = new(0, 0, 12, 0) };
        var project = UnityArchiveSelection.DisplayEntry(response.Text("projectName"));
        if (project.Length > 0) list.Children.Add(InspectorHeading("渡す先　" + project));
        list.Children.Add(InspectorNote(UnityArchiveSelection.DisplayEntry(source)));
        var scroll = new ScrollViewer { Content = list, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        body.Children.Add(scroll);
        var summary = Paragraph("");
        AutomationProperties.SetLiveSetting(summary, AutomationLiveSetting.Polite);
        var dialog = Prompt(hasBundles ? "検査するパッケージを選択" : "Unity に渡す前に", body, "検査に進む", true);
        dialog.DefaultButton = ContentDialogButton.None;
        if (!hasBundles) dialog.CloseButtonText = "中止";
        if (canBack) dialog.SecondaryButtonText = "戻る";
        bool reselect = false;
        FrameworkElement footer = summary;
        if (original.FileReview?.OfferFileShortcut == true)
        {
            var files = new Button { Content = "ファイルを選び直す" };
            files.Click += (_, _) =>
            {
                reselect = true;
                dialog.IsPrimaryButtonEnabled = false;
                dialog.Hide();
            };
            footer = InspectorLine(summary, files);
        }
        Grid.SetRow(footer, 1);
        body.Children.Add(footer);
        var setSelection = original.Packages == null ? null : new SetReviewSelection(original.Packages, selected);
        void Update()
        {
            int count = selected.Count(value => value);
            summary.Text = !hasBundles ? $"検査対象　{count} 件　検査結果を確認するまで Unity には渡しません。" :
                count == 0 ? "検査するパッケージを選んでください。" : $"検査対象　{count} / {labels.Length} 件";
            dialog.IsPrimaryButtonEnabled = count > 0;
            setSelection?.Refresh?.Invoke();
        }
        CheckBox PackageOption(int i)
        {
            string name = $"#{i + 1}　{labels[i]}";
            var caption = new StackPanel { Spacing = 3, IsHitTestVisible = false };
            var text = Paragraph(name);
            text.IsTextSelectionEnabled = false;
            caption.Children.Add(text);
            var check = new CheckBox { Content = caption, IsChecked = selected[i],
                HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch };
            if (owners.TryGetValue(i, out var owner))
            {
                string note = $"「{UnityArchiveSelection.DisplayEntry(owner)}」の同梱版（導入済み）";
                caption.Children.Add(InspectorNote(note));
                AutomationProperties.SetHelpText(check, note);
            }
            AutomationProperties.SetName(check, name + " を検査");
            check.Click += (_, _) => { selected[i] = check.IsChecked == true; Update(); };
            return check;
        }
        if (hasBundles)
        {
            list.Children.Add(Paragraph("導入済みのパッケージと重複する同梱版を外しました。チェックしたものだけを検査します。"));
            var options = new StackPanel { Spacing = 6 };
            for (int i = 0; i < labels.Length; ++i) options.Children.Add(PackageOption(i));
            list.Children.Add(options);
        }
        // Keep other findings visible even if all the initial choices are off.
        var dependencies = response.GetProperty("dependencies");
        if (dependencies.Flag("installed") || dependencies.Flag("incomplete") || dependencies.Rows("missing").Length > 0)
        {
            if (hasBundles)
            {
                list.Children.Add(ImportDivider());
                list.Children.Add(InspectorHeading("渡す先に必要なもの"));
            }
            AppendDependencies(list, dependencies, id => { product = id; dialog.Hide(); }, reviewing: true, selection: setSelection);
        }
        Update();
        var result = await dialog.ShowAsync();
        // Only going on to inspection commits exclusions to the ZIP picker.
        if (reselect) return (ImportNavigation.ReselectFiles, []);
        if (product != null)
        {
            if (IsLoaded && client == current) OpenProduct(product);
            return (ImportNavigation.End, []);
        }
        if (canBack && result == ContentDialogResult.Secondary) return (ImportNavigation.Back, []);
        if (result != ContentDialogResult.Primary || !dialog.IsPrimaryButtonEnabled) return (ImportNavigation.End, []);
        return (null, Enumerable.Range(0, labels.Length).Where(i => selected[i]).ToArray());
    }
}
