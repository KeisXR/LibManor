using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Runtime.CompilerServices;

namespace LibManor;

public sealed partial class MainPage
{
    // Search can append several groups in batches. Build each lookup once for
    // this snapshot, only when a visible group needs it.
    private sealed class SearchCatalog(LibraryState state)
    {
        private Dictionary<string, Avatar>? avatars;
        private Func<Avatar, string[]>? counts;
        private ILookup<string, Asset>? products;
        private HashSet<UnityProject>? projects;
        internal Dictionary<string, Avatar> Avatars => avatars ??= state.Avatars.ToDictionary(a => a.Id);
        internal string Name(string id) => Avatars.GetValueOrDefault(id)?.Name ?? id;
        internal string[] Counts(Avatar avatar) => (counts ??= LibraryPages.AvatarCounts(state))(avatar);
        internal ILookup<string, Asset> Products => products ??= state.Items.Concat(state.Worlds).ToLookup(a => a.Id);
        internal bool Contains(UnityProject project) => (projects ??= state.Projects.ToHashSet()).Contains(project);
    }

    private readonly ConditionalWeakTable<LibraryState, SearchCatalog> searchCatalogs = new();
    private SearchCatalog Destinations => searchCatalogs.GetValue(workspace.State, state => new(state));

    private static StackPanel DestinationHeading(string title, params FrameworkElement?[] badges)
    {
        var heading = new CommandStrip { Spacing = 6 };
        heading.Children.Add(InspectorHeading(title, 15));
        foreach (var badge in badges)
            if (badge != null) heading.Children.Add(badge);
        return new StackPanel { VerticalAlignment = VerticalAlignment.Center, Spacing = 3, Children = { heading } };
    }

    // The owning ListView handles selection, Enter and navigation. Only the
    // buttons at the end of a row are separate interactive controls.
    private Grid DestinationRow(string title, FrameworkElement image, StackPanel text, MenuFlyout menu, Button? primary = null)
    {
        var more = new Button { Flyout = menu, Style = (Style)Resources["Quiet"] };
        LibraryPages.IconButton(more, title + "の操作", "\uE712");
        var actions = new CommandStrip { Spacing = 5, HorizontalAlignment = HorizontalAlignment.Right,
            VerticalAlignment = VerticalAlignment.Center };
        if (primary != null) actions.Children.Add(primary);
        actions.Children.Add(more);
        var content = LibraryPages.Line(image, text, false);
        var row = LibraryPages.Band(content, actions, primary == null ? 0 : 380);
        row.Margin = new Thickness(0, 6, 0, 6);
        row.ContextFlyout = menu;
        return row;
    }

    private Grid SearchAvatar(Avatar avatar)
    {
        var text = DestinationHeading(avatar.Name);
        var counts = new CommandStrip { Spacing = 5 };
        foreach (var count in Destinations.Counts(avatar)) counts.Children.Add(CardBadge(count));
        text.Children.Add(counts);
        var status = avatar.Owned ? "所持アバター" : "衣装の対応先";
        if (avatar.Body.Length > 0) status += " ・ " + avatar.Body;
        text.Children.Add(InspectorNote(status));
        return DestinationRow(avatar.Name, LibraryPages.LocalPortrait(avatar, 56), text, AvatarMenu(avatar, true));
    }

    private Grid SearchSet(LibrarySearch.Set match)
    {
        var set = match.Value;
        var catalog = Destinations;
        var status = CardBadge(set.ReadOnly ? "閲覧のみ" : "編集中");
        var text = DestinationHeading(set.Name, set.Pinned ? CardBadge("ピン留め") : null, status);
        var summary = $"{LibraryPages.SetTargets(set, catalog.Name)} ・ {set.Ids.Distinct().Count()}点";
        if (set.Folders.Length > 0) summary += $" ・ フォルダ {set.Folders.Length}";
        text.Children.Add(InspectorNote(summary));
        if (match.Reason.Length > 0) text.Children.Add(InspectorNote(match.Reason));

        var menu = new MenuFlyout();
        ActionItem(menu, "詳細を開く", () => OpenSetMatch(match));
        Button? add = null;
        if (!set.ReadOnly)
        {
            void Edit() => BeginEditing(set, stayOnPage: true);
            ActionItem(menu, "商品を追加（編集開始）", Edit);
            add = FileLink("商品を追加", Edit);
            AutomationProperties.SetName(add, set.Name + "に商品を追加（編集開始）");
        }
        menu.Items.Add(new MenuFlyoutSeparator());
        ActionItem(menu, "セット名をコピー", () => CopyLibraryText("セット名", set.Name));
        var cover = LibraryPages.Cover(set, set.Ids.SelectMany(id => catalog.Products[id]), 44);
        var row = DestinationRow(set.Name, cover, text, menu, add);
        if (!set.ReadOnly)
        {
            BindSearchEditBadge(row, status, set.Id);
            BindSetDrop(row, set);
        }
        return row;
    }

    private Grid SearchProject(UnityProject project)
    {
        var catalog = Destinations;
        var owner = client;
        bool Detected() => owner.Host != null && client == owner && projectSource == owner &&
            Destinations == catalog && catalog.Contains(project);
        var status = project.State switch
        {
            "missing" => "フォルダーなし", "timeout" => "読み取り失敗",
            _ => project.Running == "open" ? "開いています" : ""
        };
        var text = DestinationHeading(project.Name, CardBadge(ProjectPages.Kind(project)),
            status.Length > 0 ? CardBadge(status) : null);
        var menu = new MenuFlyout();
        ActionItem(menu, "詳細を開く", () => OpenProject(project.Id));
        Button? launch = null;
        string path = "";
        if (Detected())
        {
            if (ProjectActions(project, ProjectPages.Section.Row, menu) is Button { IsEnabled: true } open)
                launch = open;
            if (Path.IsPathFullyQualified(project.ProjectFolder)) path = project.ProjectFolder;
        }
        else if (owner.Host != null)
            ActionItem(menu, "プロジェクトを検出", () => LiveWork("プロジェクトを検出", DetectProjects));
        menu.Items.Add(new MenuFlyoutSeparator());
        if (path.Length > 0)
            ActionItem(menu, "パスをコピー", () =>
            {
                if (Detected() && project.ProjectFolder == path) CopyLibraryText("パス", path);
                else LiveMessage("一覧が変わりました。プロジェクトを選び直してください。", InfoBarSeverity.Warning);
            });
        else ActionItem(menu, "プロジェクト名をコピー", () => CopyLibraryText("プロジェクト名", project.Name));

        var related = string.Join("・", project.AvatarIds.Select(catalog.Name));
        var version = project.Version.Length == 0 ? "" : "Unity " + project.Version;
        var summary = string.Join(" ・ ", new[] { related, version, path }.Where(value => value.Length > 0));
        if (summary.Length > 0) text.Children.Add(InspectorNote(summary));
        var image = ProjectPages.Thumbnail(project, catalog.Avatars, card: false);
        return DestinationRow(project.Name, image, text, menu, launch);
    }
}
