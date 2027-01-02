using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using System.Text.Json;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private void AttachKnowledgeMenu(Button button, JsonElement row, bool body, Action open, Action detail,
        Action detach, Action remove)
    {
        var menu = new MenuFlyout();
        var name = row.Text("displayName");
        var id = row.Text("id");
        AutomationProperties.SetName(menu, name + " の操作");
        // Build only the requested row's commands, even with every batch expanded.
        menu.Opening += (_, _) =>
        {
            menu.Items.Clear();
            ActionItem(menu, "編集を開く", open);
            if (!body && row.Flag("owned") && workspace.State.Avatars.Any(a => a.Id == id))
                ActionItem(menu, "アバター詳細へ移動", detail);
            if (!body && row.Text("baseBody") != "")
                ActionItem(menu, "素体から外す", detach);
            menu.Items.Add(new MenuFlyoutSeparator());
            ActionItem(menu, "表示名をコピー", () => CopyLibraryText("表示名", name));
            ActionItem(menu, "ID をコピー", () => CopyLibraryText("ID ", id));
            if (body || !row.Flag("isBuiltin"))
            {
                menu.Items.Add(new MenuFlyoutSeparator());
                ActionItem(menu, "削除", remove);
                if (Application.Current.Resources.TryGetValue("SystemFillColorCriticalBrush", out var color) &&
                    color is Brush brush) menu.Items[^1].Foreground = brush;
            }
        };
        button.ContextFlyout = menu;
        button.KeyDown += (_, e) =>
        {
            if (e.Key != VirtualKey.Application && !(e.Key == VirtualKey.F10 && Down(VirtualKey.Shift))) return;
            e.Handled = true;
            menu.ShowAt(button);
        };
    }
}
