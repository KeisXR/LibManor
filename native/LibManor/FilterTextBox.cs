using Microsoft.UI.Xaml.Controls;

namespace LibManor;

internal static class FilterTextBox
{
    internal static FilterInput WatchFilter(this TextBox field, Action<string>? apply = null)
    {
        var input = new FilterInput(field.Text);
        if (apply != null) input.Changed += apply;
#if WINDOWS
        field.TextCompositionStarted += (_, _) => input.Begin();
        field.TextCompositionEnded += (_, _) => input.End(field.Text);
#endif
        field.TextChanged += (_, _) => input.Edit(field.Text);
        return input;
    }

    internal static void WatchSetFilter(this TextBox field, Action<string> apply)
    {
        var input = field.WatchFilter(apply);
        field.KeyDown += (_, e) =>
        {
            if (input.Composing || e.Key != Windows.System.VirtualKey.Escape || field.Text.Length == 0) return;
            e.Handled = true;
            field.Text = "";
        };
    }
}
