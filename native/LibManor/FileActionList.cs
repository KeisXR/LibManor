using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using System.Text.Json;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed class FileReviewFilter(FileReviewReturn? previous)
    {
        internal string Query = previous?.Query ?? "";
        internal FileActionScope Scope = previous?.Scope ?? FileActionScope.All;
        internal DownloadIdentity? Anchor = previous?.Anchor;
        internal readonly List<Button> UnityButtons = [];
    }

    // Bind to the current file list, never to the reusable inspector host.
    // Arrow keys move focus only. Enter in the query must not submit a file.
    private static void BindFileKeys(FrameworkElement panel, TextBox query, FilterInput input, List<Button> unityButtons,
        Func<MoreRows?>? moreFiles = null, Func<(MoreRows? Rows, int End)>? moreNested = null)
    {
        string help = moreNested != null
            ? "↓ で「Unityで開く」へ、候補がないときはフォルダ・書庫名へ移動、Ctrl+F で検索、Esc で検索語を消去"
            : "↓ で「Unityで開く」へ移動、↑↓ で候補を移動、Ctrl+F で検索、Esc で検索語を消去";
        AutomationProperties.SetHelpText(query, help);
        ToolTipService.SetToolTip(query, help);
        bool FocusNext(int index)
        {
            if (index < unityButtons.Count) return unityButtons[index].Focus(FocusState.Keyboard);
            if (moreFiles?.Invoke() is not { Button.IsLoaded: true } batch) return false;
            // One Down loads at most one batch. If none of those rows has a
            // Unity button, stop on More so the next Down can continue.
            batch.Append();
            panel.UpdateLayout();
            if (!ReferenceEquals(moreFiles?.Invoke(), batch) || input.Composing || query.Text != input.Text) return true;
            if (index < unityButtons.Count) unityButtons[index].Focus(FocusState.Keyboard);
            else if (batch.Button.IsLoaded) batch.Button.Focus(FocusState.Keyboard);
            else if (unityButtons.Count > 0) unityButtons[^1].Focus(FocusState.Keyboard);
            else query.Focus(FocusState.Keyboard);
            return true;
        }
        panel.PreviewKeyDown += (_, e) =>
        {
            if (e.Handled || query.Visibility != Visibility.Visible || input.Composing || query.Text != input.Text ||
                Down(VirtualKey.Menu) || Down(VirtualKey.Shift)) return;
            if (MultiKey())
            {
                if (e.Key != VirtualKey.F) return;
                e.Handled = query.Focus(FocusState.Keyboard);
                if (e.Handled) query.SelectAll();
                return;
            }
            if (query.FocusState != FocusState.Unfocused)
            {
                if (e.Key == VirtualKey.Escape && query.Text.Length > 0)
                {
                    e.Handled = true;
                    query.Text = "";
                }
                else if (e.Key == VirtualKey.Down) e.Handled = FocusNext(0);
                return;
            }
            if (e.Key is not (VirtualKey.Up or VirtualKey.Down)) return;
            // A ZIP can display two separately paged sections. Every nested
            // result has a Unity shortcut. Extend it *before* crossing into
            // the already-visible direct children, even if they're empty.
            if (moreNested != null && moreNested() is ({ Button.IsLoaded: true } nested, var end) && end > 0)
            {
                bool onMore = nested.Button.FocusState != FocusState.Unfocused;
                if (onMore && e.Key == VirtualKey.Up)
                {
                    e.Handled = unityButtons[end - 1].Focus(FocusState.Keyboard);
                    return;
                }
                if (e.Key == VirtualKey.Down && (onMore || unityButtons[end - 1].FocusState != FocusState.Unfocused))
                {
                    e.Handled = true;
                    nested.Append();
                    panel.UpdateLayout();
                    var current = moreNested();
                    if (ReferenceEquals(current.Rows, nested) && current.End > end && query.IsLoaded &&
                        !input.Composing && query.Text == input.Text)
                        unityButtons[end].Focus(FocusState.Keyboard);
                    return;
                }
            }
            if (moreFiles?.Invoke() is { Button.FocusState: not FocusState.Unfocused })
            {
                if (e.Key == VirtualKey.Down) e.Handled = FocusNext(unityButtons.Count);
                else e.Handled = unityButtons.Count == 0
                    ? query.Focus(FocusState.Keyboard) : unityButtons[^1].Focus(FocusState.Keyboard);
                return;
            }
            int index = unityButtons.FindIndex(button => button.FocusState != FocusState.Unfocused);
            if (index < 0) return;
            int next = index + (e.Key == VirtualKey.Up ? -1 : 1);
            if (next < 0) e.Handled = query.Focus(FocusState.Keyboard);
            else e.Handled = FocusNext(next);
        };
    }

    // Only project the rows from this one host response. Searching or changing
    // the scope does not request files again, probe a share or select a package.
    private void AddFileActionList(StackPanel panel, JsonElement[] files, string[] folders,
        Func<JsonElement, UIElement> drawFile, Func<string, UIElement> drawFolder, FileReviewFilter state)
    {
        int total = files.Length + folders.Length;
        var results = new StackPanel { Spacing = 12 };
        var scroll = new ScrollViewer { Content = results, MaxHeight = 380,
            HorizontalScrollMode = ScrollMode.Disabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled };
        if (total == 1)
        {
            results.Children.Add(files.Length == 1 ? drawFile(files[0]) : drawFolder(folders[0]));
            panel.Children.Add(scroll);
            return;
        }

        // Keep the search field and filter buttons still as results get shorter.
        void Fit()
        {
            var bounds = XamlRoot?.Size;
            panel.Width = Math.Clamp((bounds?.Width ?? ActualWidth) - 112, 240, 488);
            scroll.Height = Math.Clamp((bounds?.Height ?? ActualHeight) - 360, 100, total == 2 ? 244 : 310);
        }
        void Resize(object sender, SizeChangedEventArgs args) => Fit();
        panel.Loaded += (_, _) => { Fit(); Root.SizeChanged += Resize; };
        panel.Unloaded += (_, _) => Root.SizeChanged -= Resize;
        Fit();
        var query = new TextBox { PlaceholderText = "ファイル名・版名で絞り込む", MinWidth = 112, Text = state.Query };
        AutomationProperties.SetName(query, "配布ファイルを絞り込む");
        var input = query.WatchFilter();
        var filter = state.Scope;
        // A file may have arrived while the settings page was open. Prefer the
        // selected edition over a now-empty status filter.
        if (state.Anchor is { } key && !files.Any(f => DownloadIdentity.From(key.Id, f) == key &&
            FileActionFilter.Matches(f, input.Text.Trim(), filter))) filter = FileActionScope.All;
        var choices = new CommandStrip { Spacing = 5 };
        var filters = new Dictionary<FileActionScope, ToggleButton>();
        var count = InspectorNote("");
        count.VerticalAlignment = VerticalAlignment.Center;
        var reset = FileLink("条件をクリア");
        AutomationProperties.SetName(choices, "配布ファイルの状態");
        AddScope("すべて", FileActionScope.All);
        AddScope("保存済み", FileActionScope.Local);
        AddScope("Unity 対応", FileActionScope.Unity);
        AddScope("未取得", FileActionScope.Missing);
        panel.Children.Add(LibraryPages.Line(query, reset));
        panel.Children.Add(LibraryPages.Band(choices, count, 440));
        panel.Children.Add(scroll);
        input.Changed += _ => Draw();
        MoreRows? moreFiles = null;
        BindFileKeys(panel, query, input, state.UnityButtons, () => moreFiles);
        reset.Click += (_, _) =>
        {
            input.Restore("");
            query.Text = "";
            SetScope(FileActionScope.All);
            query.Focus(FocusState.Keyboard);
        };
        Draw();

        void AddScope(string label, FileActionScope value)
        {
            int n = value == FileActionScope.All ? total : files.Count(f => FileActionFilter.Matches(f, "", value));
            var button = new ToggleButton
            {
                Content = $"{label}  {n}", FontSize = 12, Padding = new(8, 4, 8, 4),
                IsChecked = value == filter, IsEnabled = n != 0
            };
            AutomationProperties.SetName(button, $"{label}のファイル　{n} 件");
            button.Click += (_, _) => SetScope(value);
            filters.Add(value, button);
            choices.Children.Add(button);
        }

        void SetScope(FileActionScope value)
        {
            filter = value;
            foreach (var (key, button) in filters) button.IsChecked = key == value;
            Draw();
        }

        void Draw()
        {
            string term = input.Text.Trim();
            state.Query = input.Text;
            state.Scope = filter;
            var selected = files.Where(file => FileActionFilter.Matches(file, term, filter)).ToArray();
            var places = filter == FileActionScope.All
                ? folders.Where(name => FileActionFilter.MatchesName(name, term)).ToArray() : [];
            count.Text = $"該当 {selected.Length + places.Length} 件";
            reset.IsEnabled = filter != FileActionScope.All || term.Length != 0;
            moreFiles = null;
            state.UnityButtons.Clear();
            results.Children.Clear();
            if (selected.Length + places.Length == 0)
                results.Children.Add(Paragraph("条件に合うファイルがありません。"));
            int position = state.Anchor is { } target
                ? Array.FindIndex(selected, f => DownloadIdentity.From(target.Id, f) == target) : -1;
            state.Anchor = null;
            if (selected.Length > 0) moreFiles = AppendBatch(results, selected, file => Entry(drawFile(file)), position + 1);
            if (position >= 0 && results.Children[position] is FrameworkElement anchor)
            {
                void Reveal(object sender, RoutedEventArgs args)
                {
                    anchor.Loaded -= Reveal;
                    DispatcherQueue.TryEnqueue(() =>
                    {
                        if (anchor.IsLoaded && results.Children.Contains(anchor))
                            anchor.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false, VerticalAlignmentRatio = 0 });
                    });
                }
                anchor.Loaded += Reveal;
            }
            if (places.Length > 0) AppendBatch(results, places, name => Entry(drawFolder(name)));
            if (scroll.IsLoaded) scroll.ChangeView(null, 0, null, true);
        }

        Border Entry(UIElement child) => new()
        {
            Child = child, Padding = new(0, 0, 0, 10), BorderThickness = new(0, 0, 0, 1),
            BorderBrush = (Brush)Application.Current.Resources["RuleBrush"]
        };
    }

    private StackPanel FileActionFolder(Asset item, string name, Action<string, Func<Task>> choose)
    {
        var row = new StackPanel { Spacing = 4 };
        row.Children.Add(Paragraph(InspectionDisplay.Label(name)));
        row.Children.Add(InspectorNote("登録フォルダ"));
        var actions = new CommandStrip { Spacing = 6 };
        Add("ファイルタブで見る", false);
        Add("保存先を開く", true);
        row.Children.Add(actions);
        return row;

        void Add(string label, bool reveal)
        {
            var button = new Button { Content = label, FontSize = 13, Padding = new(9, 4, 9, 4) };
            ToolTipService.SetToolTip(button, name + "（登録フォルダ）　" + label);
            button.Click += (_, _) => choose(label, () =>
                ShowProductFile(item, name, FileMenuSource.Folder, revealSelection: reveal));
            actions.Children.Add(button);
        }
    }
}
