using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private ScrollViewer EditorScroll(UIElement body) => new()
    {
        Content = body, MaxHeight = Math.Clamp(ActualHeight - 230, 180, 460)
    };

    private static StackPanel EditorProject(JsonElement row)
    {
        var panel = new StackPanel { Spacing = 2 };
        string version = row.Text("version");
        panel.Children.Add(Paragraph(row.Text("name") + (version == "" ? "" : "　Unity " + version)));
        panel.Children.Add(InspectorNote(row.Text("path")));
        if (row.Text("reason") is { Length: > 0 } reason) panel.Children.Add(Paragraph(reason, 13));
        return panel;
    }

    private bool editorHintDismissed;

    private FrameworkElement ProjectEditorHint()
    {
        var owner = client;
        var missing = ProjectBrowseModel.MissingEditor(workspace.State.Projects);
        if (!IsTrial || editorHintDismissed || projectSource != owner || missing.Length == 0)
            return new Grid { Visibility = Visibility.Collapsed };

        var body = new StackPanel { Spacing = 10 };
        var fold = SavedDetails($"Unity エディタ拡張を管理　未導入 {missing.Length:N0} 件", body);
        body.Children.Add(Paragraph("Unity の中からアセットを取り込んだり、シーンのサムネイルを撮影したりできます。"));
        var actions = new CommandStrip { Spacing = 8 };
        body.Children.Add(actions);
        var picker = new ComboBox { Width = 234, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        AutomationProperties.SetName(picker, "Unity エディタ拡張を追加するプロジェクト");
        if (missing.Length > 1)
        {
            var duplicates = missing.GroupBy(p => p.Name).Where(group => group.Count() > 1)
                .Select(group => group.Key).ToHashSet();
            foreach (var project in missing)
            {
                var name = duplicates.Contains(project.Name) ? $"{project.Name}　{project.ProjectFolder}" : project.Name;
                var option = new ComboBoxItem { Content = name };
                ToolTipService.SetToolTip(option, project.ProjectFolder);
                picker.Items.Add(option);
            }
            picker.SelectedIndex = 0;
            actions.Children.Add(picker);
        }
        else body.Children.Insert(1, Paragraph(missing[0].Name, 16));

        bool Current() => fold.IsLoaded && owner == client && projectSource == owner &&
            ProjectBrowseModel.MissingEditor(workspace.State.Projects).SequenceEqual(missing);
        async Task Add(UnityProject[] projects)
        {
            if (!Current()) return;
            var status = await Request("editorStatus");
            if (!Current()) return;
            if (!status.Flag("enabled"))
            {
                var permission = new StackPanel { Spacing = 10 };
                permission.Children.Add(Paragraph(projects.Length == 1
                    ? $"「{projects[0].Name}」に拡張を追加するには、Unity との連携が必要です。"
                    : $"未導入の {projects.Length:N0} 件に拡張を追加するには、Unity との連携が必要です。"));
                AddEditorPermission(permission);
                if (!await ConfirmLive("Unity との連携をオンにしますか？", EditorScroll(permission),
                    "この起動中だけオンにする") || !Current()) return;
                status = await Host.Send(new JsonObject { ["op"] = "editorEnable", ["confirmed"] = true, ["enabled"] = true });
                if (!Current() || !status.Flag("enabled")) return;
            }
            await InstallEditor(projects.Length == 1 ? projects[0].Id : null, projects.Select(p => p.Id).ToArray());
        }
        void Review(UnityProject[] targets) =>
            LiveWork("Unity エディタ拡張を確認", () => Add(targets), compact: true);
        actions.Children.Add(LiveButton(missing.Length == 1 ? "このプロジェクトに追加" : "選んで追加", () =>
        {
            int index = missing.Length == 1 ? 0 : picker.SelectedIndex;
            if (index >= 0 && index < missing.Length) Review([missing[index]]);
        }));
        if (missing.Length > 1)
        {
            actions.Children.Add(LiveButton($"すべてに追加　{missing.Length:N0} 件", () => Review(missing)));
            body.Children.Add(InspectorNote("「すべてに追加」は検索や種類の絞り込みにかかわらず、非表示を除いた未導入の全件が対象です。追加前に一覧を確認できます。"));
        }
        actions.Children.Add(LiveButton("閉じる", () =>
        {
            editorHintDismissed = true;
            fold.Visibility = Visibility.Collapsed;
        }));
        return fold;
    }

    private async Task<bool> InstallEditor(string? projectId, string[]? requestedAdditions = null)
    {
        var owner = client;
        var plan = await Request("editorPlan", projectId);
        if (client != owner) return false;
        JsonElement[] rows = plan.Rows("projects");
        if (rows.Length == 0)
        {
            await Present("対象のプロジェクトがありません", Paragraph("「プロジェクト」で Unity プロジェクトを追加してください。"));
            return false;
        }

        JsonElement[] selected;
        if (requestedAdditions != null)
        {
            selected = ProjectBrowseModel.EditorAdditions(rows, requestedAdditions);
            if (selected.Length == 0)
            {
                var explanation = new StackPanel { Spacing = 8 };
                explanation.Children.Add(Paragraph("追加できないプロジェクトがあります。一覧を読み直して選び直してください。"));
                var requested = requestedAdditions.ToHashSet(StringComparer.Ordinal);
                foreach (var row in rows.Where(r => requested.Contains(r.Text("id")) && r.Text("action") != "add"))
                    explanation.Children.Add(EditorProject(row));
                await Present("プロジェクトは変更していません", explanation);
                return false;
            }
        }
        else if (projectId == null)
        {
            var additions = rows.Where(p => p.Text("action") == "add").ToArray();
            var repairs = rows.Where(p => p.Text("action") == "repair").ToArray();
            var skipped = rows.Where(p => p.Text("action") == "skip").ToArray();
            var list = new StackPanel { Spacing = 10 };
            var dialog = new ContentDialog
            {
                Title = "Unity エディタ拡張を管理", XamlRoot = XamlRoot, Content = EditorScroll(list),
                CloseButtonText = "戻る", DefaultButton = ContentDialogButton.Close, IsPrimaryButtonEnabled = false
            };
            string? repairId = null;
            var boxes = new List<CheckBox>();
            if (additions.Length > 0)
            {
                var all = new CheckBox { Content = $"未導入の {additions.Length} 件をすべて選択" };
                void Update()
                {
                    int count = boxes.Count(box => box.IsChecked == true);
                    all.IsChecked = count == additions.Length;
                    dialog.PrimaryButtonText = count > 0 ? $"{count} 件の追加を確認" : "追加を確認";
                    dialog.IsPrimaryButtonEnabled = count > 0;
                }
                all.Click += (_, _) =>
                {
                    foreach (var box in boxes) box.IsChecked = all.IsChecked;
                    Update();
                };
                list.Children.Add(all);
                foreach (var row in additions)
                {
                    var box = new CheckBox
                    {
                        Content = EditorProject(row), HorizontalAlignment = HorizontalAlignment.Stretch,
                        HorizontalContentAlignment = HorizontalAlignment.Stretch
                    };
                    AutomationProperties.SetName(box, row.Text("name") + " に拡張を追加");
                    box.Click += (_, _) => Update();
                    boxes.Add(box);
                    list.Children.Add(box);
                }
                Update();
            }
            else list.Children.Add(Paragraph("新しく追加できるプロジェクトはありません。"));
            if (repairs.Length > 0)
            {
                list.Children.Add(Paragraph($"別の OS の参照　{repairs.Length} 件", 16));
                list.Children.Add(InspectorNote("一括追加の対象外です。修復に進むと、上で選んだプロジェクトには追加しません。"));
                foreach (var row in repairs)
                {
                    var button = LiveButton("修復を確認", () => { repairId = row.Text("id"); dialog.Hide(); });
                    AutomationProperties.SetName(button, row.Text("name") + " の参照の修復を確認");
                    list.Children.Add(LibraryPages.Band(EditorProject(row), button, 360));
                }
            }
            if (skipped.Length > 0)
            {
                var reasons = new StackPanel { Spacing = 10 };
                foreach (var row in skipped) reasons.Children.Add(EditorProject(row));
                list.Children.Add(SavedDetails($"変更しないプロジェクト　{skipped.Length} 件", reasons, additions.Length + repairs.Length == 0));
            }
            var result = await dialog.ShowAsync();
            if (repairId != null) return await InstallEditor(repairId);
            if (result != ContentDialogResult.Primary) return false;
            selected = additions.Where((_, i) => boxes[i].IsChecked == true).ToArray();
        }
        else
        {
            if (rows.Length != 1 || rows[0].Text("id") != projectId) return false;
            if (rows[0].Text("action") == "skip")
            {
                await Present("このプロジェクトは変更しません", EditorProject(rows[0]));
                return false;
            }
            selected = rows;
        }

        if (selected.Length == 0) return false;
        bool repair = projectId != null && selected[0].Text("action") == "repair";
        var review = new StackPanel { Spacing = 10 };
        review.Children.Add(Paragraph(repair
            ? "Packages/manifest.json で、別の OS の拡張への参照だけをこの PC の試用版に変更します。"
            : $"選択した {selected.Length} 件の Packages/manifest.json に、試用版の拡張への参照を追加します。"));
        if (repair)
        {
            review.Children.Add(Paragraph("現在の参照先"));
            review.Children.Add(InspectorNote(selected[0].Text("previous")));
        }
        review.Children.Add(Paragraph("この PC の試用版の参照先"));
        review.Children.Add(InspectorNote(plan.Text("reference")));
        review.Children.Add(Paragraph("変更は元のプロジェクトに残ります。別の PC では参照先の再設定が必要です。Unity で開いている場合は再読み込みが始まります。"));
        var ids = new JsonArray();
        foreach (var row in selected)
        {
            review.Children.Add(ImportDivider());
            review.Children.Add(EditorProject(row));
            ids.Add(row.Text("id"));
        }
        if (!await ConfirmLive(repair ? "Unity 拡張の参照を修復しますか？" : "試用版の拡張を追加しますか？",
            EditorScroll(review), repair ? "参照を修復" : $"{selected.Length} 件に追加")) return false;

        if (client != owner) return false;
        var outcome = await Host.Send(new JsonObject
        {
            ["op"] = "editorApply", ["plan"] = plan.Text("plan"), ["ids"] = ids,
            ["repair"] = repair, ["confirmed"] = true
        });
        long changed = outcome.Number("changed");
        string summary = repair ? (changed == 1 ? "参照を修復しました" : "参照を修復できませんでした")
            : $"{changed} 件に追加　{selected.Length - changed} 件は変更なし";
        var results = new StackPanel { Spacing = 10 };
        if (changed > 0) results.Children.Add(Paragraph("Unity で Tools → LibManor を開いてください。"));
        foreach (var row in outcome.Rows("projects").OrderBy(p => p.Flag("changed")))
        {
            results.Children.Add(ImportDivider());
            results.Children.Add(Paragraph(row.Flag("changed") ? (repair ? "修復済み" : "追加済み") : "変更なし"));
            results.Children.Add(EditorProject(row));
        }
        await Present(summary, results);
        if (changed > 0) await UpdateProjects(await Request("projects"));
        LiveMessage(summary, changed == selected.Length ? InfoBarSeverity.Success : InfoBarSeverity.Warning);
        return true;
    }
}
