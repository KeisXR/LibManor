using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    // Only the visible files tab owns these controls. The list can outlive
    // a single folder, and the folder can arrive after the flyout closes.
    private (TextBox Box, FilterInput Input, bool Scrolled)? fileTabSearch;
    private Func<VirtualKey, bool>? fileTabNavigation;
    private Control? pendingFileTabFocus;

    private void ResetFileTabKeys()
    {
        fileTabSearch = null;
        fileTabNavigation = null;
        pendingFileTabFocus = null;
    }

    private void RegisterFileTabSearch(TextBox box, FilterInput input, bool scrolled)
    {
        fileTabSearch = (box, input, scrolled);
        box.Loaded += (_, _) =>
        {
            if (fileTabSearch?.Box == box && pendingFileTabFocus != null)
                FinishFileTabFocus();
        };
    }

    private bool FocusFileTabSearch()
    {
        if (fileTabSearch is not { } field || !field.Box.IsLoaded || field.Input.Composing ||
            field.Box.Text != field.Input.Text || !field.Box.Focus(FocusState.Keyboard)) return false;
        field.Box.SelectAll();
        return true;
    }

    private void FinishFileTabFocus()
    {
        var anchor = pendingFileTabFocus;
        pendingFileTabFocus = null;
        if (!details || panel != Panel.Files || anchor == null || !anchor.IsLoaded ||
            anchor.FocusState == FocusState.Unfocused || fileTabSearch is { Scrolled: true } ||
            DetailScroll.VerticalOffset > 1) return;
        FocusFileTabSearch();
    }

    private void EnterFileTab()
    {
        if (!details || panel != Panel.Files || !tabButtons.TryGetValue(panel, out var tab)) return;
        // The tab is a safe landing point during an asynchronous folder read.
        // Don't move focus away from another control when that read finishes.
        if (!tab.Button.Focus(FocusState.Keyboard)) return;
        pendingFileTabFocus = tab.Button;
        if (fileTabSearch?.Box.IsLoaded == true) FinishFileTabFocus();
    }

    private void FilePanelKey(object sender, KeyRoutedEventArgs e)
    {
        if (e.Handled || !ready || InRecovery || !details || panel != Panel.Files ||
            e.OriginalSource is not DependencyObject source || Down(VirtualKey.Shift) ||
            Ancestor<ContentDialog>(source) != null || Ancestor<ComboBox>(source) != null) return;
        // The pinned set editor shares the right column, not its navigation.
        DependencyObject? branch = source;
        while (branch != null && branch != Inspector && branch != Editing)
            branch = VisualTreeHelper.GetParent(branch);
        if (branch != Inspector) return;
        bool ctrl = MultiKey(), alt = Down(VirtualKey.Menu);
        if (!ctrl && !alt && e.Key == VirtualKey.Up && fileTabSearch is { } search &&
            search.Box.FocusState != FocusState.Unfocused && !search.Input.Composing &&
            search.Box.Text == search.Input.Text && tabButtons.TryGetValue(Panel.Files, out var active))
        {
            e.Handled = active.Button.Focus(FocusState.Keyboard);
            return;
        }
        if (ctrl == alt) return;
        // The strip already uses Alt+Left/Right to reorder tabs.
        if (alt && Ancestor<ScrollViewer>(source) == TabScroll) return;
        bool find = ctrl && e.Key == VirtualKey.F;
        if (!find && !(ctrl && e.Key == VirtualKey.L) &&
            !(alt && e.Key is VirtualKey.Left or VirtualKey.Right or VirtualKey.Up)) return;
        // Do not let the shell process this as a search or history command
        // for the left pane, even at the ends of the folder history.
        e.Handled = true;
        if (fileTabSearch is { } query && (query.Input.Composing || query.Input.Text != query.Box.Text)) return;
        if (fileTabNavigation?.Invoke(e.Key) == true) return;
        if (find) FocusFileTabSearch();
    }

    private static void FileNavigationHelp(Control control, string description)
    {
        AutomationProperties.SetHelpText(control, description);
        ToolTipService.SetToolTip(control, description);
    }
}
