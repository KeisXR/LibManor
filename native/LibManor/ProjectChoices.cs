using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Windows.System;
using static LibManor.BrowseControls;

namespace LibManor;

internal static partial class ProjectPages
{
    // The kind filter and the two view switches are independent radio
    // groups. Changing a count must not replace a focused button.
    private sealed class ProjectChoices
    {
        private readonly List<(RadioButton Button, TextBlock? Count, string Name)> choices = [];
        private int selected;
        internal FrameworkElement Panel { get; }
        internal event Action<int>? Changed;

        internal ProjectChoices(string name, string[] labels, int index, Action<int>? change = null,
            string[]? icons = null, int[]? counts = null)
        {
            bool kinds = counts != null;
            var strip = new CommandStrip { Spacing = kinds ? 4 : 2, VerticalAlignment = VerticalAlignment.Center };
            Panel = kinds ? strip : new Border { Child = strip, Style = Resource("ProjectSwitchTrack") };
            AutomationProperties.SetName(Panel, name);
            var group = Guid.NewGuid().ToString("N");
            selected = index;
            for (int i = 0; i < labels.Length; i++)
            {
                int option = i;
                var fill = new Border { Style = Resource(kinds ? "ProjectKindSelection" : "ProjectSwitchSelection") };
                // Reserve the selected weight even on the inactive labels.
                // A wider selection must not push the other switch to a new line.
                var title = new TextBlock { Text = labels[i], FontSize = kinds ? 14 : 13,
                    FontWeight = FontWeights.SemiBold, VerticalAlignment = VerticalAlignment.Center };
                var line = new StackPanel { Orientation = Orientation.Horizontal, Spacing = kinds ? 6 : 5,
                    Margin = kinds ? new Thickness(12, 6, 12, 6) : new Thickness(12, 5, 12, 5) };
                if (icons != null) line.Children.Add(Icon(icons[i]));
                line.Children.Add(title);
                TextBlock? count = null;
                if (kinds)
                {
                    count = new TextBlock { FontSize = 12, Opacity = .78, VerticalAlignment = VerticalAlignment.Center };
                    line.Children.Add(count);
                }
                var face = new Grid { IsHitTestVisible = false };
                face.Children.Add(fill);
                face.Children.Add(line);
                var button = new RadioButton { Content = face, GroupName = group, Style = Resource("ProjectOption") };
                choices.Add((button, count, labels[i]));
                AutomationProperties.SetName(button, labels[i]);
                AutomationProperties.SetPositionInSet(button, i + 1);
                AutomationProperties.SetSizeOfSet(button, labels.Length);
                void Paint(bool active)
                {
                    fill.Visibility = active ? Visibility.Visible : Visibility.Collapsed;
                    line.Opacity = active ? 1 : .76;
                    button.IsTabStop = active;
                }
                button.Checked += (_, _) =>
                {
                    Paint(true);
                    if (selected == option) return;
                    selected = option;
                    Changed?.Invoke(option);
                };
                button.Unchecked += (_, _) => Paint(false);
                button.PreviewKeyDown += (_, e) =>
                {
                    if (e.Handled || e.Key is not (VirtualKey.Left or VirtualKey.Right or VirtualKey.Home or VirtualKey.End)) return;
                    static bool Down(VirtualKey key) =>
                        (Microsoft.UI.Input.InputKeyboardSource.GetKeyStateForCurrentThread(key) & Windows.UI.Core.CoreVirtualKeyStates.Down) != 0;
                    if (Down(VirtualKey.Menu) || Down(VirtualKey.Control) || Down(VirtualKey.Shift) ||
                        Down(VirtualKey.LeftWindows) || Down(VirtualKey.RightWindows)) return;
                    int target = e.Key switch
                    {
                        VirtualKey.Home => 0, VirtualKey.End => choices.Count - 1,
                        VirtualKey.Left => (option + choices.Count - 1) % choices.Count,
                        _ => (option + 1) % choices.Count
                    };
                    e.Handled = true;
                    var next = choices[target].Button;
                    next.IsChecked = true;
                    next.Focus(FocusState.Keyboard);
                };
                strip.Children.Add(button);
                Paint(false);
            }
            if (counts != null) UpdateCounts(counts);
            Mark(index);
            Changed += change;
        }

        private static Style Resource(string name) => (Style)Application.Current.Resources[name];

        internal void UpdateCounts(int[] counts)
        {
            for (int i = 0; i < choices.Count; i++)
            {
                var (button, count, name) = choices[i];
                if (count == null) continue;
                count.Text = counts[i].ToString("N0", Japanese);
                AutomationProperties.SetName(button, $"{name}  {count.Text}");
            }
        }

        internal void Mark(int index)
        {
            selected = index;
            choices[index].Button.IsChecked = true;
        }
    }
}
