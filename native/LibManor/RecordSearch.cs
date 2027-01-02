using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    // Consume before loading any data. Refresh and Back/Forward must not replay
    // a search shortcut after the user has moved elsewhere on the page.
    private string? pendingRecordTarget;

    private string? TakeRecordTarget()
    {
        var target = pendingRecordTarget;
        pendingRecordTarget = null;
        return target;
    }

    private static void FocusRecordTarget(Control control, double verticalAlignment = 0)
    {
        control.Loaded += Ready;
        void Ready(object sender, RoutedEventArgs args)
        {
            control.Loaded -= Ready;
            control.DispatcherQueue.TryEnqueue(() =>
            {
                if (!control.IsLoaded) return;
                control.Focus(FocusState.Keyboard);
                control.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false, VerticalAlignmentRatio = verticalAlignment });
            });
        }
    }

    private static FrameworkElement RecordHeading(string text, bool focus)
    {
        var heading = Paragraph(text, 17);
        if (!focus) return heading;
        // Give the heading itself focus, even when there are zero rows. Never
        // transfer focus to an adjacent action such as "確認済みにする".
        heading.IsTextSelectionEnabled = false;
        var anchor = new ContentControl { Content = heading, IsTabStop = true, UseSystemFocusVisuals = true,
            HorizontalContentAlignment = HorizontalAlignment.Stretch };
        AutomationProperties.SetName(anchor, text);
        FocusRecordTarget(anchor);
        return anchor;
    }
}
