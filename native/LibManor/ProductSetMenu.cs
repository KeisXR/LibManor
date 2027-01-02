using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private void AddProductSetActions(MenuFlyout menu, Asset item, Asset[] selected, bool chooserVisible = false)
    {
        var state = workspace.State;
        var products = selected.Any(a => a.Id == item.Id) ? selected.DistinctBy(a => a.Id).ToArray() : [item];
        var ids = products.Select(a => a.Id).ToArray();
        var editing = state.Sets.FirstOrDefault(s => !s.ReadOnly && s.Id == editingSetId &&
            (editingFolderId == null || s.Folders.Any(f => f.Id == editingFolderId)));
        var editFolder = editing == null ? null : editingFolderId;
        var avatarId = route.Kind == Screen.Avatar ? route.Key : null;
        var compatible = state.Live ? item.AvatarKeys :
            state.Avatars.Where(a => item.AvatarKeys.Contains(a.Name)).Select(a => a.Id);
        var targets = Workspace.DropTargets(state.Sets, editing?.Id, avatarId, compatible, limit: 6);
        var group = new MenuFlyoutSubItem
        {
            Text = chooserVisible ? "セットに直接追加・解除" :
                products.Length == 1 ? "マイセットに追加" : $"{products.Length} 件をマイセットに追加"
        };

        bool Current()
        {
            if (busy) return false;
            if (ReferenceEquals(state, workspace.State)) return true;
            LiveMessage("セットの内容が変わりました。商品メニューを開き直してください。", InfoBarSeverity.Warning);
            return false;
        }

        string Audience(AssetSet set)
        {
            var names = set.AvatarIds.Select(id => state.Avatars.FirstOrDefault(a => a.Id == id)?.Name)
                .Where(name => !string.IsNullOrWhiteSpace(name)).ToArray();
            return names.Length switch
            {
                0 => "汎用", 1 => names[0]!, _ => $"{names[0]} ほか{names.Length - 1}"
            };
        }

        foreach (var set in targets)
        {
            bool isEditing = set.Id == editing?.Id;
            var folder = isEditing ? set.Folders.FirstOrDefault(f => f.Id == editFolder) : null;
            var folderId = folder?.Id;
            var label = InspectionDisplay.Label(folder == null ? set.Name : $"{set.Name} / {folder.Name}");
            var members = set.IdsIn(folderId).ToHashSet();
            int included = ids.Count(members.Contains);
            bool all = included == products.Length;
            // A mixed selection only adds the missing products. Never remove
            // existing entries or overwrite the file choices in another section.
            var quantity = products.Length == 1 ? "" : $"{(all ? included : products.Length - included)} 件";
            var action = all ? $"「{label}」から{quantity}外す" : $"「{label}」に{quantity}追加";
            async Task Toggle()
            {
                if (!Current()) return;
                if (all) await RemoveSetEntries(set, ids, folderId, quick: true);
                else await AddProductsToSet(set, folderId, products);
            }

            if (isEditing) ActionItem(menu, action, async () => await Toggle());
            var hint = isEditing ? "編集中" : all ? "" : Audience(set);
            if (included > 0)
            {
                if (hint.Length > 0) hint += "・";
                hint += all ? "追加済み" : $"{included}/{products.Length} 件追加済み";
            }
            hint = InspectionDisplay.Label(hint);
            var option = new ToggleMenuFlyoutItem { Text = $"{label}　{hint}", IsChecked = all };
            AutomationProperties.SetName(option, $"{action}　{hint}");
            ToolTipService.SetToolTip(option, action);
            option.Click += async (_, _) => await Toggle();
            group.Items.Add(option);
        }
        // The single-item ellipsis already opens the full chooser at the top.
        // Keep its submenu exclusively for toggling a concrete destination.
        if (!chooserVisible)
        {
            if (targets.Length > 0) group.Items.Add(new MenuFlyoutSeparator());
            var choose = new MenuFlyoutItem
            {
                Text = targets.Length > 0 ? "ほかのセットから選ぶ…" : "新規セットを作成して追加…"
            };
            choose.Click += async (_, _) => { if (Current()) await AddItems(products); };
            group.Items.Add(choose);
        }
        if (group.Items.Count > 0) menu.Items.Add(group);

        // Workspace can retain the last browsed set after leaving its page.
        // Never remove from it while showing an unrelated avatar or search hit.
        if (route.Kind != Screen.Set || workspace.CurrentSet is not { ReadOnly: false } current ||
            current.Id != route.Key) return;
        var section = selectedSetSection is { } prior && prior.SetId == current.Id ? prior.FolderId : null;
        if (current.Id == editing?.Id && section == editFolder) return;
        var currentIds = current.IdsIn(section).ToHashSet();
        if (!ids.All(currentIds.Contains)) return;
        ActionItem(menu, section == null ? "セットから外す" : "フォルダから外す", async () =>
        {
            if (Current() && route.Kind == Screen.Set && route.Key == current.Id)
                await RemoveProducts(current, products, section);
        });
    }
}
