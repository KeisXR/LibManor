using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private static string UnityWindowDetail(UnityTargets.Window window) =>
        string.Join("　", new[] {
            InspectionDisplay.Label(window.Scene),
            window.Version.Length > 0 ? "Unity " + InspectionDisplay.Label(window.Version) : "",
            $"PID {window.Pid}"
        }.Where(s => s.Length > 0));

    private RadioButton UnityWindowOption(UnityTargets targets, int index)
    {
        var window = targets.Windows[index];
        string name = InspectionDisplay.Label(window.Name);
        var detail = UnityWindowDetail(window);
        bool preferred = targets.Windows.Length > 1 && targets.Preferred == index;
        var text = new StackPanel();
        var title = InspectorHeading(name);
        title.MaxLines = 1;
        title.TextTrimming = TextTrimming.CharacterEllipsis;
        text.Children.Add(preferred ? InspectorLine(title, InspectorNote("結び付けたプロジェクト")) : title);
        var details = InspectorNote(detail);
        details.MaxLines = 1;
        details.TextTrimming = TextTrimming.CharacterEllipsis;
        text.Children.Add(details);
        var option = new RadioButton { Content = text, IsChecked = targets.Selected == index,
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        string hint = name + (preferred ? "　結び付けたプロジェクト" : "") + "　" + detail;
        AutomationProperties.SetName(option, hint);
        ToolTipService.SetToolTip(option, window.EditorPathLabel.Length == 0 ? hint : hint + "\n" + window.EditorPathLabel);
        return option;
    }

    private async Task<(bool Accepted, JsonObject? Target, bool Back, bool HadChoice)> UnityTarget(
        UnityLaunchChoice launch, Func<UnityProject?, Task<JsonElement>> discover, string source, string[] entries,
        bool canBack, string? changed, string? id, int count, bool allowDirect = true)
    {
        // Only an explicit change between the two pickers returns null.
        // Keep the same files and launch state, even across repeated changes.
        var owner = Host;
        while (IsLoaded && client.Host == owner)
        {
            var pick = launch.Project is { } expected
                ? await ProjectTarget(expected, canBack, count, launch, discover, changed, entries, allowDirect)
                : await PickRunningUnity(launch, () => discover(null), source, entries, canBack, changed, id, count, allowDirect);
            if (pick.HasValue)
            {
                // Back here returns to the source or archive before inspection.
                // Forget a temporary project even when its editor is now ready.
                if (pick.Value.Back && launch.CanReselect) launch.Reselect();
                return pick.Value;
            }
            changed = null;
        }
        return (false, null, false, false);
    }

    private static void ShowSelectedEntries(StackPanel header, string[] entries)
    {
        var names = entries.Where(s => s.Length > 0).Select(UnityArchiveSelection.DisplayEntry).ToArray();
        if (names.Length == 0) return;
        var chosen = InspectorNote(string.Join("\n", names));
        chosen.IsTextSelectionEnabled = true;
        var preview = new ScrollViewer { Content = chosen, MaxHeight = 60,
            HorizontalContentAlignment = HorizontalAlignment.Stretch };
        AutomationProperties.SetName(preview, "選択したファイル");
        header.Children.Add(preview);
    }

    private async Task<(bool Accepted, JsonObject? Target, bool Back, bool HadChoice)?> PickRunningUnity(
        UnityLaunchChoice launch, Func<Task<JsonElement>> discover, string source, string[] entries,
        bool canBack, string? changed, string? id, int count, bool allowDirect)
    {
        var state = launch.Files;
        var owner = Host;
        try
        {
            var check = await AwaitUnityPreparation(Host, discover(), canBack, source, entries.Length);
            if (check.Stopped) return (false, null, check.Back, false);
            state.Update(check.Value);
            if (!state.NeedsPicker) return (true, state.Selected?.Target, false, false);
        }
        catch (InvalidOperationException ex)
        {
            state.RequireChoice();
            changed = ex.Message;
        }
        if (!IsLoaded) return (false, null, false, false);

        var panel = new Grid { RowSpacing = 8 };
        FitUnityPicker(panel, 142 + 64 * Math.Clamp(state.Targets?.Windows.Length ?? 0, 2, 6), sizeToContent: true);
        panel.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        panel.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star), MinHeight = 70 });
        var header = new StackPanel { Spacing = 5 };
        var label = InspectorHeading(UnityArchiveSelection.DisplayEntry(source), 16);
        label.MaxLines = 1;
        label.TextTrimming = TextTrimming.CharacterEllipsis;
        label.VerticalAlignment = VerticalAlignment.Center;
        ToolTipService.SetToolTip(label, label.Text);
        var refresh = new Button { Content = "起動中を再確認" };
        header.Children.Add(InspectorLine(label, refresh));
        // Include every selected entry, even ones hidden by the archive filter.
        // Keep the destinations usable when many paths are selected.
        ShowSelectedEntries(header, entries);
        var detail = InspectorNote("");
        var notice = InspectorNote("");
        AutomationProperties.SetLiveSetting(notice, AutomationLiveSetting.Polite);
        header.Children.Add(detail);
        header.Children.Add(notice);
        var query = new TextBox { PlaceholderText = "プロジェクト名・シーン・版・PID で検索" };
        const string help = "Ctrl+F で検索、↓ で候補へ、スペースで選択、Esc で検索をクリア";
        AutomationProperties.SetName(query, query.PlaceholderText);
        AutomationProperties.SetHelpText(query, help);
        ToolTipService.SetToolTip(query, help);
        var input = query.WatchFilter();
        var matches = InspectorNote("");
        matches.VerticalAlignment = VerticalAlignment.Center;
        AutomationProperties.SetLiveSetting(matches, AutomationLiveSetting.Polite);
        var search = InspectorLine(query, matches);
        header.Children.Add(search);
        var context = new ScrollViewer { Content = header, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        void FitHeader() => context.MaxHeight = Math.Max(100, panel.MaxHeight - 88);
        panel.SizeChanged += (_, _) => FitHeader();
        FitHeader();
        panel.Children.Add(context);
        var options = new StackPanel { Spacing = 8 };
        AutomationProperties.SetName(options, "渡す先の Unity");
        var list = new ScrollViewer { Content = options, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        Grid.SetRow(list, 1);
        panel.Children.Add(list);
        string action = allowDirect ? "この Unity に渡す" : "検査に進む";
        var dialog = Prompt("どの Unity に渡しますか", panel, action);
        dialog.DefaultButton = ContentDialogButton.None;
        if (canBack) dialog.SecondaryButtonText = "戻る";
        bool loading = false, closed = false;
        JsonObject? accepted = null;
        var controls = new List<Control>();
        var radios = new List<RadioButton>();

        // Keep the discovery indices intact. A filtered-out recommendation is
        // still remembered, but it must not be confirmed while out of sight.
        bool Visible(int index) => index >= 0 && index < radios.Count &&
            options.Children[index].Visibility == Visibility.Visible;
        RadioButton? FirstVisible() => radios.Where((_, i) => Visible(i)).FirstOrDefault();
        void FilterTargets()
        {
            if (radios.Count == 0 || state.Targets is not { } targets) return;
            var filter = new LibrarySearch(input.Text);
            int shown = 0;
            for (int i = 0; i < radios.Count; ++i)
            {
                bool show = filter.Terms.Length == 0 || filter.Matches(AutomationProperties.GetName(radios[i]));
                options.Children[i].Visibility = If(show);
                if (show) ++shown;
            }
            matches.Text = shown == 0 ? "該当なし" : $"{shown} / {radios.Count} 件";
            dialog.IsPrimaryButtonEnabled = Visible(targets.Selected);
            if (list.IsLoaded) list.ChangeView(null, 0, null, true);
        }
        input.Changed += _ =>
        {
            if (!loading && !closed && client.Host == owner) FilterTargets();
        };
        dialog.PreviewKeyDown += (_, e) =>
        {
            if (e.Handled || loading || closed || client.Host != owner || input.Composing || radios.Count < 2 ||
                e.Key != VirtualKey.F || !MultiKey() || Down(VirtualKey.Menu) || Down(VirtualKey.Shift)) return;
            search.Visibility = Visibility.Visible;
            e.Handled = query.Focus(FocusState.Keyboard);
            if (e.Handled) query.SelectAll();
        };
        query.PreviewKeyDown += (_, e) =>
        {
            if (e.Handled || loading || closed || input.Composing || query.Text != input.Text ||
                MultiKey() || Down(VirtualKey.Menu) || Down(VirtualKey.Shift)) return;
            if (e.Key == VirtualKey.Down && FirstVisible() is { } first)
                e.Handled = first.Focus(FocusState.Keyboard);
            else if (e.Key == VirtualKey.Escape && query.Text.Length > 0)
            {
                e.Handled = true;
                query.Text = "";
            }
        };

        // Enter the radio group, not the refresh or per-row send buttons.
        // An unselected first row is a focus stop only, even after a refresh
        // removes the previously selected window.
        void FocusDestination()
        {
            if (state.Targets is not { Windows.Length: > 0 } targets) return;
            var radio = Visible(targets.Selected) ? radios[targets.Selected] : FirstVisible();
            if (radio == null)
            {
                DispatcherQueue.TryEnqueue(() =>
                {
                    if (!closed && !loading && client.Host == owner && ReferenceEquals(state.Targets, targets) &&
                        query.IsLoaded && search.Visibility == Visibility.Visible) query.Focus(FocusState.Keyboard);
                });
                return;
            }
            // ContentDialog may apply its own initial focus after Opened.
            // Recheck the discovery pass after that layout has finished.
            void MoveFocus() => DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, () =>
            {
                if (!closed && IsLoaded && client.Host == owner && !loading && radio.IsLoaded &&
                    radio.IsEnabled && ReferenceEquals(state.Targets, targets))
                    radio.Focus(FocusState.Keyboard);
            });
            void AfterLoad(object sender, RoutedEventArgs args)
            {
                radio.Loaded -= AfterLoad;
                MoveFocus();
            }
            if (radio.IsLoaded) MoveFocus();
            else radio.Loaded += AfterLoad;
        }

        void Note(string text)
        {
            notice.Text = text;
            notice.Visibility = text.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        }
        async Task ShowTargets(string? message)
        {
            controls.Clear();
            radios.Clear();
            options.Children.Clear();
            var targets = state.Targets;
            bool hasWindows = targets is { Windows.Length: > 0 };
            // Keep the compact two-window layout. Ctrl+F is also available
            // for short lists. Never hide the last remaining window on retry.
            if (targets is not { Windows.Length: > 1 })
            {
                input.Restore("");
                query.Text = "";
            }
            search.Visibility = If(targets is { Windows.Length: >= 4 } || input.Text.Length > 0);
            // Tab leaves the radio group for the dialog actions. Project launch
            // rows, in contrast, each have their own independent Open button.
            options.TabFocusNavigation = hasWindows ? KeyboardNavigationMode.Once : KeyboardNavigationMode.Local;
            // Keep a single refresh action when there is no destination to send to.
            // A refresh must leave a discovered window for the user to confirm.
            dialog.Title = targets == null ? "起動中の Unity を確認" :
                hasWindows ? "どの Unity に渡しますか" : "Unity が起動していません";
            refresh.Visibility = hasWindows ? Visibility.Visible : Visibility.Collapsed;
            dialog.PrimaryButtonText = hasWindows ? action : "起動中を再確認";
            dialog.IsPrimaryButtonEnabled = state.Selected != null || !hasWindows;
            string files = entries.Length > 1 ? $"{entries.Length:N0} 件のファイル" : "ファイル";
            detail.Text = targets == null ? "" : targets.Windows.Length == 0 ? "選択したファイルを保持しています。" :
                $"Unity が {targets.Windows.Length} つ開いています。{files}を渡すプロジェクトを選んでください。";
            Note(message ?? (state.Missing ? "選んだ Unity が見つかりません。起動状況を確認して、渡す先を選び直してください。" :
                targets?.Windows.Length == 0 ? "起動してから「起動中を再確認」を押してください。" : ""));
            if (targets == null) return;
            if (targets.Windows.Length == 0 && IsTrial && id != null)
            {
                dialog.IsPrimaryButtonEnabled = false;
                // Once a destination has disappeared, never default to another
                // window. Offer the same verified project launch as editor setup.
                void Choose(UnityProject project)
                {
                    launch.Choose(project);
                    dialog.Title = "渡す先のプロジェクトを確認";
                    dialog.PrimaryButtonText = UnityHandoffButton(count, allowDirect);
                    detail.Text = $"渡す先　{InspectionDisplay.Label(project.Name)}（Unity {InspectionDisplay.Label(project.Version)}）";
                    Note(UnityHandoffNote(count, scoped: true, allowDirect));
                }
                void Reselect()
                {
                    launch.Reselect();
                    dialog.Title = "起動中の Unity を確認";
                    dialog.PrimaryButtonText = "起動中を再確認";
                    detail.Text = "選択したファイルを保持しています。";
                    Note("プロジェクトを開くか、起動中の Unity を再確認してください。");
                }
                var projects = await ImportProjectOptions(id, null, dialog, choose: Choose, reselect: Reselect);
                if (closed || client.Host != owner) return;
                if (projects != null)
                {
                    detail.Text = "ここから候補のプロジェクトを開けます。選んだファイルはそのまま引き継ぎます。";
                    options.Children.Add(projects);
                }
                dialog.IsPrimaryButtonEnabled = true;
                return;
            }
            bool shortcuts = targets.Windows.Length > 1 && !state.Missing && string.IsNullOrEmpty(message);
            for (int i = 0; i < targets.Windows.Length; ++i)
            {
                int index = i;
                var radio = UnityWindowOption(targets, index);
                radio.GroupName = "FileUnityTargets";
                controls.Add(radio);
                radios.Add(radio);
                // Arrows move between radios even though each has its own row.
                radio.PreviewKeyDown += (_, e) =>
                {
                    if (e.Handled || loading || closed || client.Host != owner || state.Targets?.Windows != targets.Windows ||
                        e.Key is not (VirtualKey.Up or VirtualKey.Down or VirtualKey.Left or VirtualKey.Right) ||
                        MultiKey() || Down(VirtualKey.Menu) || Down(VirtualKey.Shift)) return;
                    int step = e.Key is VirtualKey.Up or VirtualKey.Left ? -1 : 1;
                    int length = radios.Count;
                    int candidate = index;
                    do { candidate = (candidate + length + step) % length; }
                    while (candidate != index && !Visible(candidate));
                    if (candidate == index) { e.Handled = true; return; }
                    var next = radios[candidate];
                    if (!next.Focus(FocusState.Keyboard)) return;
                    e.Handled = true;
                    next.IsChecked = true;
                };
                radio.Checked += (_, _) =>
                {
                    if (loading || closed || !Visible(index) || !state.TrySelectRow(targets, index)) return;
                    dialog.IsPrimaryButtonEnabled = true;
                    Note("");
                };
                if (!shortcuts)
                {
                    options.Children.Add(radio);
                    continue;
                }
                // Only the explicit action can combine choosing and confirming.
                // Focus, arrow keys and the recommended radio never submit.
                var send = new Button
                {
                    Content = allowDirect ? "ここに渡す" : "選んで検査", Style = (Style)Resources["FileShortcutStyle"],
                    // Keyboard users confirm the selected radio with the primary
                    // button. Shift+Tab must not land on another row's shortcut.
                    IsTabStop = false,
                    Padding = new Thickness(8, 4, 8, 4), VerticalAlignment = VerticalAlignment.Center
                };
                var window = targets.Windows[index];
                string target = InspectionDisplay.Label(window.Name) + "　" + UnityWindowDetail(window);
                AutomationProperties.SetName(send, target + (allowDirect ? " に渡す" : " を選んで検査"));
                ToolTipService.SetToolTip(send, target + (allowDirect ? " に渡します。渡す前に起動状況を確認します。" :
                    " を選んで検査します。検査結果を確認するまで Unity には渡しません。"));
                send.Click += async (_, _) =>
                {
                    if (loading || closed || !Visible(index) || !state.TrySelectRow(targets, index)) return;
                    radio.IsChecked = true;
                    await Refresh(true);
                };
                controls.Add(send);
                options.Children.Add(InspectorLine(radio, send));
            }
            FilterTargets();
        }
        async Task Refresh(bool confirm)
        {
            if (closed || loading || confirm && (state.Targets == null || !Visible(state.Targets.Selected))) return;
            loading = true;
            query.IsEnabled = false;
            refresh.IsEnabled = dialog.IsPrimaryButtonEnabled = false;
            foreach (var control in controls) control.IsEnabled = false;
            Note("起動中の Unity を確認しています…");
            try
            {
                // Let the cancelled primary click finish before hiding the dialog.
                await Task.Yield();
                if (closed) return;
                var response = await discover();
                if (closed) return;
                bool same = state.Update(response);
                if (confirm && same && state.Selected is { } selected)
                {
                    accepted = selected.Target;
                    dialog.Hide();
                    return;
                }
                await ShowTargets(null);
                FocusDestination();
            }
            catch (Exception ex)
            {
                if (closed) return;
                state.RequireChoice();
                string reason = ex is InvalidOperationException ? ex.Message : "起動状況を確認できませんでした。";
                await ShowTargets(reason + "「起動中を再確認」でやり直せます。");
            }
            finally
            {
                loading = false;
                if (!closed) refresh.IsEnabled = query.IsEnabled = true;
            }
        }
        refresh.Click += async (_, _) => await Refresh(false);
        dialog.PrimaryButtonClick += async (_, e) =>
        {
            if (launch.Project != null) return;
            e.Cancel = true;
            await Refresh(state.Selected != null);
        };
        dialog.Opened += (_, _) => FocusDestination();
        dialog.Closing += (_, _) => closed = true;
        await ShowTargets(changed);
        if (!IsLoaded || client.Host != owner) return (false, null, false, false);
        var result = await ShowUnityPicker(dialog, list, new UnityFileFilter());
        if (!IsLoaded || client.Host != owner) return (false, null, false, false);
        if (result == ContentDialogResult.Primary && launch.Project != null) return null;
        return (accepted != null, accepted, canBack && result == ContentDialogResult.Secondary, true);
    }
}
