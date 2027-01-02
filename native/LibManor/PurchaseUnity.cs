using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private void AddPurchaseUnity(CommandStrip actions, MenuFlyout menu, Asset product, string variation)
    {
        var host = client.Host;
        if (host == null || product.FileDetails.Length == 0) return;
        var state = workspace.State;
        // An order refers to one edition. Neither an avatar group nor another
        // order for the same product identifies a file for this item.
        var repeated = DuplicateFileNames(product);
        var candidates = product.FileDetails
            .Where(file => !repeated.Contains(file.Name) && UnityMenuName(file.Name))
            .SelectMany(file => file.SharedName ? file.Editions() : new[] { file })
            .Where(file => file.Status == "保存済み" && file.Variation == variation)
            .OrderBy(file => file.Superseded)
            // Editions() already made a copy. Snapshot the other labels too,
            // so refreshing a product cannot silently change this order's menu.
            .Select(file => file.IsEdition ? file : new AssetFile
            {
                Name = file.Name, Variation = file.Variation, Status = file.Status,
                Bytes = file.Bytes, Superseded = file.Superseded
            })
            .ToArray();
        if (candidates.Length == 0) return;

        void Open(AssetFile file)
        {
            if (busy || !actions.IsLoaded || host != client.Host || state != workspace.State) return;
            if (CurrentFileChecks.ForFile(product.Id, file) is { } missing)
            {
                RecheckCard(product, missing);
                return;
            }
            // Back from the archive or destination must only restore the
            // editions offered for this line, never a different order or share.
            var offered = candidates.Where(f => CurrentFileChecks.ForFile(product.Id, f) == null).ToArray();
            if (offered.Length > 1)
            {
                if (file.IsEdition)
                    OpenMenuEdition(product, file, offered, localMenu: true);
                else
                    RunFileShortcut(product, file.Name, true, source: FileMenuSource.Local,
                        previous: offered.Select(f => f.Name).ToArray(), directMatch: file, menuSnapshot: offered);
            }
            else if (file.IsEdition)
                OpenEdition(product, file, true);
            else
                RunFileShortcut(product, file.Name, true, source: FileMenuSource.Local, directMatch: file);
        }

        const string unity = "Unityで開く";
        string Label(AssetFile file) => InspectionDisplay.Label(variation.Length == 0
            ? file.Name : file.Name + "（" + variation + "）") +
            (file.Superseded ? "　以前のファイル" : "") +
            (file.Bytes is > 0 ? "　" + FormatSize(file.Bytes.Value) : "");
        Button button;
        string hint;
        if (candidates is [var only])
        {
            var title = CurrentFileChecks.ForFile(product.Id, only) == null ? unity : "登録先を再確認";
            button = LiveButton(title, () => Open(only));
            hint = title + "　" + Label(only);
            ActionItem(menu, hint, () => Open(only));
        }
        else
        {
            var choices = new MenuFlyout();
            var submenu = new MenuFlyoutSubItem { Text = unity };
            foreach (var file in candidates)
            {
                var label = Label(file);
                if (CurrentFileChecks.ForFile(product.Id, file) != null) label += "　登録先を再確認";
                ActionItem(choices, label, () => Open(file));
                ProductCommand(submenu, label, () => Open(file));
                ToolTipService.SetToolTip(choices.Items[^1], label);
                ToolTipService.SetToolTip(submenu.Items[^1], label);
            }
            menu.Items.Add(submenu);
            button = new Button { Content = unity + "…", Flyout = choices };
            hint = $"Unityで開く保存済みファイルを選択（{candidates.Length}件）";
        }
        button.Style = (Style)Resources["FileShortcutStyle"];
        AutomationProperties.SetName(button, InspectionDisplay.Label(product.Title) + "　" + hint);
        ToolTipService.SetToolTip(button, hint);
        actions.Children.Add(button);
    }
}
