using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // Both the avatar page and project rows change a single library link.
    // Undo runs against the refreshed snapshot, so check id and folder again.
    private void ChangeProjectLink(LibraryClient owner, UnityProject project, Avatar avatar, bool link, bool undo = false)
    {
        if (owner != client) return;
        LiveWork(link ? "プロジェクトを結び付ける" : "結び付けを外す", async () =>
        {
            var current = workspace.State.Projects.Where(p => p.Id == project.Id).Take(2).ToArray();
            if (client != owner || projectSource != owner || current is not [var target] ||
                !string.Equals(target.ProjectFolder, project.ProjectFolder, StringComparison.Ordinal) ||
                !workspace.State.Avatars.Any(a => a.Id == avatar.Id) ||
                target.AvatarIds.Contains(avatar.Id) == link || link && target.Kind == "world")
                throw new InvalidOperationException("プロジェクトかアバターの登録が変わりました。もう一度確認してください。");

            var result = await Host.Send(new JsonObject
            {
                ["op"] = "projectAvatar", ["id"] = target.Id, ["avatarId"] = avatar.Id, ["linked"] = link
            });
            if (owner != client) return;
            await UpdateProjects(result);
            if (owner != client) return;
            if (!link)
                LiveMessage($"「{target.Name}」から「{avatar.Name}」の結び付けを外しました。",
                    actions: target.Kind == "world" ? [] :
                        [new("元に戻す", () => ChangeProjectLink(owner, target, avatar, true, true))]);
            else LiveMessage(undo ? $"「{target.Name}」と「{avatar.Name}」の結び付けを元に戻しました。" :
                $"「{avatar.Name}」に「{target.Name}」を結び付けました。");
        }, compact: true);
    }

    private FrameworkElement AvatarProjectLinks(Avatar avatar, LibraryPages.Position position)
    {
        var owner = client;
        var state = workspace.State;
        var strip = new CommandStrip { Spacing = 8 };
        strip.Children.Add(new Border { Padding = new(0, 8, 0, 0), Child = InspectorHeading("Unity プロジェクト", 14) });
        var all = FileLink("プロジェクト一覧", () => Navigate(new(Screen.Projects)));
        position.Track(all, "projects");
        if (projectSource != owner)
        {
            strip.Children.Add(Operation("プロジェクトを検出", DetectProjects));
            strip.Children.Add(all);
            return DetectOnArrival(strip);
        }

        void ChangeLink(UnityProject project, bool link) => ChangeProjectLink(owner, project, avatar, link);

        var linked = state.Projects.Where(p => p.AvatarIds.Contains(avatar.Id)).ToArray();
        var hints = ProjectBrowseModel.FolderHints(state.Projects);
        string Caption(UnityProject project) => hints.TryGetValue(project, out string? hint) && hint.Length > 0
            ? $"{project.Name}（{hint}）" : project.Name;
        foreach (var project in linked)
        {
            var line = new CommandStrip { Spacing = 4 };
            var caption = Caption(project);
            var name = Label(caption, 13);
            name.MaxWidth = 230;
            name.TextTrimming = TextTrimming.CharacterEllipsis;
            name.VerticalAlignment = VerticalAlignment.Center;
            ToolTipService.SetToolTip(name, InspectionDisplay.Label(project.Name) + "\n" + InspectionDisplay.Label(project.ProjectFolder));
            line.Children.Add(new Border { MinHeight = 32, Child = name });
            // Share the search result's guarded launch, including sync, exact
            // editor version, running-state checks and trial confirmation.
            var menu = new MenuFlyout();
            var launch = (Button)ProjectActions(project, ProjectPages.Section.Row, menu);
            if (caption != project.Name)
                AutomationProperties.SetName(launch, caption + "　" + launch.Content);
            if (launch.Content is "Unityで開く") launch.Content = "開く";
            if (!launch.IsEnabled && project.Running != "open")
                line.Children.Add(InspectorNote(project.State switch
                {
                    "missing" => "フォルダーなし", "timeout" => "読み取り不可",
                    "ok" when project.Version != "" => $"Unity {project.Version} なし",
                    _ => "版を確認できません"
                }));
            line.Children.Add(launch);
            position.Track(launch, "launch:" + project.Id);
            if (project.State == "ok")
            {
                void Details() => OpenProject(project.Id);
                var inspect = FileLink("中身を見る", Details);
                AutomationProperties.SetName(inspect, caption + " の中身を見る");
                position.Track(inspect, "project:" + project.Id);
                line.Children.Add(inspect);
                ActionItem(menu, "中身を見る", Details);
            }
            var remove = LiveButton("", () => ChangeLink(project, false));
            LibraryPages.IconButton(remove, caption + " の結び付けを外す", "\uE711");
            remove.Style = (Style)Resources["Quiet"];
            line.Children.Add(remove);
            if (menu.Items.Count > 0) line.ContextFlyout = menu;
            strip.Children.Add(new Border
            {
                Child = line, Background = SettingsBrush("CardBackgroundFillColorDefaultBrush"),
                Padding = new(8, 3, 4, 3), CornerRadius = new(6)
            });
        }

        // LibraryClient.ReadProjects has already excluded hidden projects.
        var candidates = state.Projects.Where(p => p.Kind != "world" && !p.AvatarIds.Contains(avatar.Id)).ToArray();
        if (candidates.Length != 0)
        {
            var names = state.Avatars.ToDictionary(a => a.Id, a => a.Name);
            var add = new Button { Content = linked.Length == 0 ? "プロジェクトを結び付ける…" : "ほかのプロジェクトも結び付ける…" };
            AutomationProperties.SetName(add, "プロジェクトを結び付ける");
            position.Track(add, "link-project");
            var choices = new StackPanel { Spacing = 4 };
            var search = new TextBox { PlaceholderText = "プロジェクト名・アバター名で検索" };
            AutomationProperties.SetName(search, search.PlaceholderText);
            var content = new StackPanel { Spacing = 8, Width = 320 };
            content.Children.Add(search);
            content.Children.Add(new ScrollViewer { MaxHeight = 328, Content = choices });
            var picker = new Flyout { Content = content };
            add.Flyout = picker;
            var rows = candidates.Select(p =>
            {
                var others = string.Join("・", p.AvatarIds.Select(id => names.GetValueOrDefault(id, id)));
                return (Project: p, Caption: others.Length == 0 ? Caption(p) : $"{Caption(p)}（{others}）");
            }).ToArray();
            void Filter(string text)
            {
                choices.Children.Clear();
                var query = new LibrarySearch(text);
                var matches = rows.Where(row => query.Terms.Length == 0 || query.Matches(row.Caption)).ToArray();
                if (matches.Length == 0) choices.Children.Add(InspectorNote("一致するプロジェクトはありません。"));
                AppendBatch(choices, matches, row =>
                {
                    var choice = InspectorRow(Paragraph(row.Caption, 14), row.Caption);
                    ToolTipService.SetToolTip(choice, row.Project.ProjectFolder);
                    choice.Click += (_, _) =>
                    {
                        picker.Hide();
                        ChangeLink(row.Project, true);
                    };
                    return choice;
                });
            }
            search.WatchFilter(Filter);
            picker.Opened += (_, _) => { Filter(search.Text); search.Focus(FocusState.Programmatic); };
            strip.Children.Add(add);
        }
        strip.Children.Add(all);
        return strip;
    }
}
