using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private static Avatar[] UnlinkedProjectAvatars(UnityProject project, Avatar[] avatars)
    {
        var linked = project.AvatarIds.ToHashSet(StringComparer.Ordinal);
        return avatars.Where(a => !linked.Contains(a.Id)).OrderByDescending(a => a.Owned).ToArray();
    }

    private Button ProjectAvatarButton(UnityProject project, Avatar[] candidates, Action<Avatar> choose)
    {
        var add = new Button { Content = project.AvatarIds.Length == 0
            ? "アバターを結び付ける…" : "ほかのアバターも結び付ける…" };
        AutomationProperties.SetName(add, project.Name + " にアバターを結び付ける");
        add.Flyout = ProjectAvatarPicker(project, candidates, choose);
        return add;
    }

    private Flyout ProjectAvatarPicker(UnityProject project, Avatar[] candidates, Action<Avatar> choose)
    {
        var search = new TextBox { PlaceholderText = "アバター名・別名・素体で検索" };
        AutomationProperties.SetName(search, search.PlaceholderText);
        var choices = new StackPanel { Spacing = 4 };
        var scroll = new ScrollViewer { MaxHeight = 328, Content = choices, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        var content = new StackPanel { Spacing = 8, Width = 320 };
        var heading = InspectorHeading(project.Name, 14);
        heading.MaxLines = 2;
        heading.TextTrimming = TextTrimming.CharacterEllipsis;
        ToolTipService.SetToolTip(heading, project.Name);
        content.Children.Add(heading);
        content.Children.Add(search);
        content.Children.Add(scroll);
        var picker = new Flyout { Content = content };

        int generation = 0;
        void Filter(string text)
        {
            int current = ++generation;
            var query = new LibrarySearch(text);
            var matches = candidates.Where(a => query.Terms.Length == 0 ||
                query.Matches(string.Join("\n", a.Aliases.Prepend(a.Name).Append(a.Body)))).ToArray();
            choices.Children.Clear();
            if (scroll.IsLoaded) scroll.ChangeView(null, 0, null, true);
            if (matches.Length == 0) choices.Children.Add(InspectorNote("一致するアバターはありません。"));
            foreach (var group in matches.GroupBy(a => a.Owned))
            {
                string title = group.Key ? "所持アバター" : "未所持アバター";
                choices.Children.Add(InspectorHeading(title, 13));
                AppendBatch(choices, group.ToArray(), avatar =>
                {
                    string caption = avatar.Body.Length == 0 ? avatar.Name : $"{avatar.Name}（{avatar.Body}）";
                    var row = InspectorRow(Paragraph(caption, 14), $"{title}　{caption} を結び付ける");
                    row.Click += (_, _) =>
                    {
                        if (current != generation || busy) return;
                        ++generation;
                        picker.Hide();
                        choose(avatar);
                    };
                    return row;
                });
            }
        }

        var input = search.WatchFilter(Filter);
        search.PreviewKeyDown += (_, e) =>
        {
            if (input.Composing) return;
            if (e.Key == VirtualKey.Down && choices.Children.OfType<Button>().FirstOrDefault() is { } first)
                e.Handled = first.Focus(FocusState.Keyboard);
            else if (e.Key == VirtualKey.Escape && search.Text.Length > 0)
            {
                e.Handled = true;
                search.Text = "";
            }
        };
        choices.PreviewKeyDown += (_, e) =>
        {
            if (input.Composing || e.Key is not (VirtualKey.Up or VirtualKey.Down)) return;
            var buttons = choices.Children.OfType<Button>().ToArray();
            int index = Array.FindIndex(buttons, b => b.FocusState != FocusState.Unfocused);
            if (index < 0) return;
            int next = index + (e.Key == VirtualKey.Up ? -1 : 1);
            if (next < 0) e.Handled = search.Focus(FocusState.Keyboard);
            else if (next < buttons.Length) e.Handled = buttons[next].Focus(FocusState.Keyboard);
        };
        picker.Opening += (_, _) => Filter(search.Text);
        picker.Opened += (_, _) => search.Focus(FocusState.Programmatic);
        picker.Closed += (_, _) => ++generation;
        return picker;
    }
}
