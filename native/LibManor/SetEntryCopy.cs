using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private void AddSetCopyMenu(MenuFlyout menu, AssetSet source, string? folderId, Asset item)
    {
        var state = workspace.State;
        if (source.ReadOnly || !state.Sets.Any(s => s.Id != source.Id && !s.ReadOnly)) return;
        var owner = client;
        var group = new MenuFlyoutSubItem { Text = "別セットへコピー" };
        menu.Items.Add(group);

        bool Current()
        {
            if (busy) return false;
            if (ReferenceEquals(owner, client) && ReferenceEquals(state, workspace.State) &&
                ReferenceEquals(workspace.CurrentSet, source) && source.IdsIn(folderId).Contains(item.Id)) return true;
            LiveMessage("コピー元のセットが変わりました。商品を選び直してください。", InfoBarSeverity.Warning);
            return false;
        }

        async Task Copy(SetDestination destination)
        {
            if (!Current() || destination.Added) return;
            var target = destination.Set;
            var result = await Change(() => owner.CopySetProductAsync(source, folderId, item.Id, target.Id, destination.FolderId));
            if (result == null) return;
            var name = destination.Folder == null ? target.Name : $"{target.Name} / {destination.Title}";
            SetChangeNotice(result, destination.FolderId, [item.Id], name, added: true, copied: true);
        }

        // Only build the destination list for the opened menu. The source
        // section determines the file choices even if the product occurs twice.
        menu.Opening += (_, _) =>
        {
            if (group.Items.Count != 0) return;
            var destinations = new LibManor.SetDestinations(state, new[] { item }, excludeSetId: source.Id);
            foreach (var row in destinations.Filter("").Where(d => d.Folder == null))
            {
                var entry = new ToggleMenuFlyoutItem
                {
                    Text = InspectionDisplay.Label(row.Title) + (row.Added ? "　追加済み" : ""),
                    IsEnabled = !row.Added, IsChecked = row.Added
                };
                AutomationProperties.SetName(entry, entry.Text + "　" + row.Subtitle);
                ToolTipService.SetToolTip(entry, row.Title + " ／ " + row.Subtitle);
                entry.Click += async (_, _) =>
                {
                    entry.IsChecked = row.Added;
                    await Copy(row);
                };
                group.Items.Add(entry);
            }
            group.Items.Add(new MenuFlyoutSeparator());
            var search = new MenuFlyoutItem { Text = "セット・フォルダを検索…" };
            search.Click += async (_, _) =>
            {
                if (!Current()) return;
                var choice = await ChooseDestination(destinations, [item], "", 0, 0, source.FilesFor(folderId, item.Id));
                if (choice.Target is { } target) await Copy(target);
            };
            group.Items.Add(search);
        };
    }
}
