using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // Build the label list only for the open item, even on a 50-order page.
    private Button PurchaseLabelPicker(string product, long item, JsonElement[] labels, HashSet<long> selected, Func<Task> reload)
    {
        string Caption() => selected.Count == 0 ? "ラベル" : $"ラベル {selected.Count}";
        var button = new Button { Content = Caption() };
        AutomationProperties.SetName(button, product + " のラベル");
        var editor = orders.LabelEditor;
        string draft = "";
        if (editor.Returning is { } resume && resume.Item == item && resume.Product == product)
        {
            editor.Returning = null;
            draft = resume.Name;
            if (resume.Focus) button.Loaded += RestoreFocus;
        }
        void RestoreFocus(object sender, RoutedEventArgs e)
        {
            button.Loaded -= RestoreFocus;
            if (button.IsLoaded && editor == orders.LabelEditor) button.Focus(FocusState.Keyboard);
        }
        button.Click += (_, _) =>
        {
            if (busy || !button.IsLoaded || editor != orders.LabelEditor || client.Host is not { } owner) return;
            var choices = new StackPanel { Spacing = 2 };
            var panel = new StackPanel { Width = 280, Spacing = 10 };
            var top = button.TransformToVisual(this).TransformPoint(default).Y;
            var above = top - 12;
            var below = ActualHeight - top - button.ActualHeight - 12;
            var up = below < 260 && above > below;
            var flyout = new Flyout { Content = panel, Placement = up ? FlyoutPlacementMode.TopEdgeAlignedRight : FlyoutPlacementMode.BottomEdgeAlignedRight };
            var maxListHeight = Math.Clamp(Math.Floor((up ? above : below) - 76), 120, 280);
            panel.Children.Add(new ScrollViewer { Content = choices, MaxHeight = maxListHeight,
                HorizontalScrollMode = ScrollMode.Disabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled });
            var title = new TextBox { PlaceholderText = "新しいラベル", MaxLength = 30, Text = draft };
            AutomationProperties.SetName(title, "新しいラベル");
            var create = new Button { Content = "追加", IsEnabled = false };
            AutomationProperties.SetName(create, "新しいラベルを作成して付ける");
            ToolTipService.SetToolTip(create, "新しいラベルを作成してこの商品に付けます。");
            var form = LibraryPages.Line(title, create);
            panel.Children.Add(form);
            var error = InspectorNote("");
            error.Visibility = Visibility.Collapsed;
            panel.Children.Add(error);
            var checkboxes = new Dictionary<long, CheckBox>();
            var empty = InspectorNote("まだラベルはありません。下で作れます。");
            choices.Children.Add(empty);
            bool saving = false, dirty = false, closed = false, escaped = false;
            var input = title.WatchFilter(text =>
            {
                if (closed) return;
                draft = text;
                create.IsEnabled = !saving && !string.IsNullOrWhiteSpace(text);
            });
            void Update()
            {
                foreach (var (id, option) in checkboxes)
                {
                    option.IsChecked = selected.Contains(id);
                    option.IsEnabled = !saving;
                }
                form.Visibility = If(checkboxes.Count < 100);
                title.IsEnabled = !saving;
                create.IsEnabled = !saving && !string.IsNullOrWhiteSpace(input.Text);
                empty.Visibility = If(checkboxes.Count == 0);
                button.Content = Caption();
            }
            async Task ReloadItem()
            {
                // Only Escape restores keyboard focus. Light dismiss can be a
                // pointer gesture towards another control.
                editor.Returning = (item, product, draft, escaped);
                try { await reload(); }
                finally { editor.Returning = null; }
            }
            void ReloadIfClosed()
            {
                if (!dirty || saving || !closed || !button.IsLoaded || owner != client.Host || busy) return;
                dirty = false;
                LiveWork("ラベルを更新", ReloadItem, compact:true);
            }
            void AddOption(JsonElement label)
            {
                long id = label.Number("id");
                if (checkboxes.ContainsKey(id)) return;
                var option = new CheckBox { Content = BrowseControls.Text(label.Text("name")), HorizontalAlignment = HorizontalAlignment.Stretch };
                AutomationProperties.SetName(option, label.Text("name"));
                option.Click += (_, _) =>
                {
                    var changed = new HashSet<long>(selected);
                    if (option.IsChecked == true) changed.Add(id);
                    else changed.Remove(id);
                    Save(changed);
                };
                checkboxes.Add(id, option);
                choices.Children.Add(option);
            }
            void Save(HashSet<long> next, string? addedName = null)
            {
                if (busy || saving || closed || !button.IsLoaded || owner != client.Host || input.Composing)
                { Update(); return; }
                saving = true;
                error.Visibility = Visibility.Collapsed;
                Update();
                LiveWork("ラベルを保存", async () =>
                {
                    bool created = false;
                    try
                    {
                        if (addedName != null)
                        {
                            var added = await owner.Send(new JsonObject { ["op"] = "labelCreate", ["name"] = addedName });
                            created = dirty = true;
                            next.Add(added.GetProperty("id").GetInt64());
                            AddOption(added);
                            draft = title.Text = "";
                        }
                        var ids = new JsonArray();
                        foreach (var id in next) ids.Add(id);
                        await owner.Send(new JsonObject { ["op"] = "itemLabels", ["item"] = item, ["labels"] = ids });
                        selected.Clear();
                        selected.UnionWith(next);
                        dirty = true;
                    }
                    catch (InvalidOperationException ex)
                    {
                        error.Text = created ? "ラベルは作成済みです。商品に付けるには、もう一度チェックしてください。" : ex.Message;
                        if (closed) LiveMessage(error.Text, InfoBarSeverity.Warning);
                        else error.Visibility = Visibility.Visible;
                    }
                    finally
                    {
                        saving = false;
                        Update();
                        // Delay replacing the order cards until light dismiss or Escape.
                        // A close while the last write was pending must also refresh.
                        if (closed && dirty && button.IsLoaded && owner == client.Host)
                        {
                            dirty = false;
                            await ReloadItem();
                        }
                    }
                }, compact:true);
            }
            foreach (var label in labels) AddOption(label);
            void Create()
            {
                if (!input.Composing && create.IsEnabled) Save(new HashSet<long>(selected), input.Text.Trim());
            }
            panel.PreviewKeyDown += (_, args) =>
            {
                if (args.Key != Windows.System.VirtualKey.Escape || args.Handled || input.Composing) return;
                escaped = args.Handled = true;
                flyout.Hide();
            };
            title.KeyDown += (_, args) =>
            {
                if (input.Composing || args.Key != Windows.System.VirtualKey.Enter) return;
                args.Handled = true;
                Create();
            };
            create.Click += (_, _) => Create();
            flyout.Closed += (_, _) =>
            {
                closed = true;
                if (escaped && button.IsLoaded && owner == client.Host) button.Focus(FocusState.Keyboard);
                ReloadIfClosed();
            };
            Update();
            flyout.ShowAt(button);
        };
        return button;
    }
}
