using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task<ContentDialogResult> ShowSetPickerWithEditor(ContentDialog dialog, UnitySetSession session)
    {
        var owner = Host;
        while (IsLoaded && client.Host == owner)
        {
            var result = await dialog.ShowAsync();
            if (result != ContentDialogResult.Secondary) return result;
            if (!IsLoaded || client.Host != owner || session.Ready is not { Window: null, EditorAdvice: not null })
                break;
            // A cancelled settings dialog keeps the same filters, scroll and checkboxes.
            // After an edit we must discover the destination and the plan again.
            try
            {
                if (await SelectUnityEditor()) session.EditorChanged();
            }
            catch (InvalidOperationException)
            {
                session.EditorChanged();
                ShowError("Unity の設定を確認できませんでした。指定先を確認してください。");
            }
        }
        return ContentDialogResult.None;
    }

    private ContentDialog UnitySetPicker(AssetSet set, UnitySetSession session, bool offerProjects = false,
        string? changed = null, Action<string>? requestProduct = null)
    {
        var body = new Grid { RowSpacing = 8 };
        FitUnityPicker(body, 530);
        body.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        body.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star), MinHeight = 80 });
        var header = new StackPanel { Spacing = 4 };
        var heading = InspectorHeading(InspectionDisplay.Label(set.Name), 16);
        heading.MaxLines = 1;
        heading.TextTrimming = TextTrimming.CharacterEllipsis;
        ToolTipService.SetToolTip(heading, heading.Text);
        heading.VerticalAlignment = VerticalAlignment.Center;
        var refresh = new Button { Content = "起動中を再確認" };
        header.Children.Add(InspectorLine(heading, refresh));
        var reselect = new Button { Content = "渡す先を選び直す", Visibility = Visibility.Collapsed };
        header.Children.Add(reselect);
        void UpdateReselect()
        {
            reselect.Visibility = session.Launch.CanReselect ? Visibility.Visible : Visibility.Collapsed;
            reselect.IsEnabled = refresh.IsEnabled;
        }
        refresh.RegisterPropertyChangedCallback(Control.IsEnabledProperty, (_, _) => UpdateReselect());
        var destinations = new StackPanel { Spacing = 3 };
        var idleHint = InspectorNote("");
        var info = InspectorNote("");
        AutomationProperties.SetLiveSetting(info, AutomationLiveSetting.Polite);
        header.Children.Add(destinations);
        header.Children.Add(info);
        var targetArea = new ScrollViewer { Content = header, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        void FitTargets() => targetArea.MaxHeight = Math.Clamp(body.Height - 225, 70, 210);
        body.SizeChanged += (_, _) => FitTargets();
        FitTargets();
        body.Children.Add(targetArea);
        var candidates = new Border();
        Grid.SetRow(candidates, 1);
        body.Children.Add(candidates);
        var dialog = Prompt("マイセットを Unity に渡す", body, "Unity に渡す");
        dialog.IsPrimaryButtonEnabled = false;
        dialog.DefaultButton = ContentDialogButton.None;
        bool loading = false, closed = false, initialized = false;
        Action? savePosition = null;

        void Note(string text)
        {
            info.Text = text;
            info.Visibility = text == "" ? Visibility.Collapsed : Visibility.Visible;
        }
        void ClearPlan()
        {
            savePosition?.Invoke();
            savePosition = null;
            candidates.Child = null;
            dialog.PrimaryButtonText = "Unity に渡す";
            dialog.IsPrimaryButtonEnabled = false;
            dialog.SecondaryButtonText = "";
            dialog.IsSecondaryButtonEnabled = false;
        }
        void ShowDestinations(UnityTargets targets)
        {
            var windows = targets.Windows;
            if (windows.Length == 0)
            {
                // Keep the reason for a disabled action above the candidates.
                idleHint.Text = "起動中の Unity はありません。" + session.Ready?.EditorAdvice;
                idleHint.Visibility = Visibility.Visible;
                destinations.Children.Add(idleHint);
                return;
            }
            for (var i = 0; i < windows.Length; i++)
            {
                if (windows.Length == 1 && targets.Selected == i)
                {
                    string name = InspectionDisplay.Label(windows[i].Name);
                    var label = InspectorHeading("渡す先　" + name);
                    label.MaxLines = 2;
                    label.TextTrimming = TextTrimming.CharacterEllipsis;
                    ToolTipService.SetToolTip(label, name + "\n" + UnityWindowDetail(windows[i]));
                    destinations.Children.Add(InspectorLine(label, InspectorNote("起動中")));
                    destinations.Children.Add(InspectorNote(UnityWindowDetail(windows[i])));
                    continue;
                }
                int index = i;
                var radio = UnityWindowOption(targets, index);
                radio.Checked += async (_, _) =>
                {
                    if (!loading && !closed && session.Targets is { } current &&
                        current.Windows == targets.Windows && current.Selected != index)
                        await Load(index);
                };
                destinations.Children.Add(radio);
            }
        }

        async Task Load(int? index = null)
        {
            if (loading || closed) return;
            loading = true;
            refresh.IsEnabled = false;
            ClearPlan();
            // Keep the destination list and its scroll position stable during a switch.
            bool switching = index.HasValue && session.Targets?.Windows.Length > 1;
            if (switching)
                foreach (var radio in destinations.Children.OfType<RadioButton>()) radio.IsEnabled = false;
            else
            {
                destinations.Children.Clear();
                targetArea.ChangeView(null, 0, null, true);
            }
            Note("渡す先とセットの導入状況を確認しています…");
            try
            {
                await session.Load(index);
                if (closed) return;
                if (!switching && session.Targets is { } targets) ShowDestinations(targets);
                if (offerProjects && session.Targets is { Windows.Length: 0 } && session.Launch.Project == null)
                {
                    var options = await ImportProjectOptions(null, set.AvatarIds, dialog, choose: project =>
                    {
                        session.Opening(project);
                        ClearPlan();
                        idleHint.Visibility = Visibility.Collapsed;
                        UpdateReselect();
                        targetArea.ChangeView(null, 0, null, true);
                        Note("");
                    }, refresh: refresh);
                    if (closed) return;
                    if (options != null) destinations.Children.Add(options);
                }
                if (session.Ready is not { } ready)
                {
                    Note(session.Message);
                    return;
                }
                if (ready.EditorAdvice != null)
                {
                    dialog.SecondaryButtonText = "設定を開く";
                    dialog.IsSecondaryButtonEnabled = true;
                }
                Note(changed ?? "");
                changed = null;
                // The smoke picker has fictional product IDs. Only the live
                // caller supplies a destination for this exit from the dialog.
                void ViewProduct(string id)
                {
                    if (closed || loading || !ReferenceEquals(ready, session.Ready) ||
                        string.IsNullOrWhiteSpace(id) || !ready.Selection.Groups.Any(group => group.Product == id)) return;
                    dialog.IsPrimaryButtonEnabled = false;
                    requestProduct?.Invoke(id);
                    dialog.Hide();
                }
                candidates.Child = SetPackageList(dialog, set, ready.Selection, () => ReferenceEquals(ready, session.Ready),
                    out savePosition, openProduct: requestProduct == null ? null : ViewProduct, filters: session.Filters,
                    editorRequired: ready.EditorAdvice != null);
            }
            catch (Exception ex)
            {
                if (closed) return;
                ClearPlan();
                if (destinations.Children.Count == 0 && session.Targets is { } targets) ShowDestinations(targets);
                Note((ex is InvalidOperationException ? ex.Message : "宛先と候補を取得できませんでした。") +
                    "「起動中を再確認」でやり直せます。");
            }
            finally
            {
                loading = false;
                if (!closed) refresh.IsEnabled = true;
                UpdateReselect();
                if (!closed && switching)
                {
                    foreach (var radio in destinations.Children.OfType<RadioButton>()) radio.IsEnabled = true;
                    if (destinations.Children.ElementAtOrDefault(index.GetValueOrDefault()) is RadioButton selected)
                        selected.Focus(FocusState.Programmatic);
                }
            }
        }
        reselect.Click += async (_, _) =>
        {
            if (loading || closed || !refresh.IsEnabled || !session.Launch.CanReselect) return;
            session.ReselectProject();
            UpdateReselect();
            await Load();
        };
        refresh.Click += async (_, _) => await Load();
        dialog.Opened += async (_, _) =>
        {
            closed = false;
            if (initialized && session.Ready != null) return;
            initialized = true;
            await Load();
        };
        dialog.PrimaryButtonClick += (_, e) =>
        {
            if (loading || session.Ready == null || candidates.Child == null || session.Ready.EditorAdvice != null)
                e.Cancel = true;
        };
        dialog.Closing += (_, _) => savePosition?.Invoke();
        dialog.Closed += (_, _) => { closed = true; session.CancelPending(); };
        return dialog;
    }
}
