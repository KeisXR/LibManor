using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    // Keep only committed input in memory, across tab changes and row refreshes.
    private sealed class PurchaseLabelEditor
    {
        public bool Open;
        public sealed record Draft(string Original, string Value);
        public readonly Dictionary<long, Draft> Drafts = new();
        public long? Focus;
        // Only the reload caused by the item's own flyout may restore its text.
        public (long Item, string Product, string Name, bool Focus)? Returning;

        public void Reconcile(JsonElement[] labels)
        {
            // Never apply an old edit to a deleted or independently renamed label.
            foreach (var (id, draft) in Drafts.ToArray())
                if (id != 0 && !labels.Any(l => l.Number("id") == id && l.Text("name") == draft.Original))
                    Drafts.Remove(id);
        }
    }

    private FrameworkElement PurchaseLabelManager(PurchaseLabelEditor editor, JsonElement[] labels,
        OrderFilter filter, Func<Task> reload, Action showDraftCount)
    {
        var owner = Host;
        var body = new StackPanel { Spacing = 8 };
        var list = new StackPanel { Spacing = 6 };
        AutomationProperties.SetName(body, "ラベルを管理");
        body.Children.Add(InspectorNote("ラベルは商品ごとに付けます。「贈ったギフト」は注文ごとのラベルで、各注文の右上の「…」から切り替えます。"));
        if (labels.Length > 0)
            body.Children.Add(new ScrollViewer
            {
                Content = list, MaxHeight = 200, HorizontalContentAlignment = HorizontalAlignment.Stretch,
                HorizontalScrollMode = ScrollMode.Disabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
                Padding = new Thickness(0, 0, 12, 0)
            });

        FrameworkElement Row(long id, string original, long count)
        {
            bool adding = id == 0;
            var name = new TextBox { Text = editor.Drafts.GetValueOrDefault(id)?.Value ?? original,
                PlaceholderText = adding ? "新しいラベル" : "ラベル名", MaxLength = 30 };
            AutomationProperties.SetName(name, adding ? "新しいラベルの名前" : $"ラベル「{original}」の名前");
            var save = new Button { Content = adding ? "作成" : "保存" };
            AutomationProperties.SetName(save, adding ? "新しいラベルを作成" : $"ラベル「{original}」の名前を保存");
            var pending = InspectorNote("未保存");
            bool submitting = false;
            void Update(string value)
            {
                bool dirty = value.Trim() != original;
                pending.Visibility = If(dirty);
                save.IsEnabled = !submitting && dirty && !string.IsNullOrWhiteSpace(value);
                var help = dirty ? "未保存です。保存または Enter で確定し、Esc で元に戻せます。" : "";
                AutomationProperties.SetHelpText(name, help);
                ToolTipService.SetToolTip(pending, help);
            }
            Update(name.Text);
            var input = name.WatchFilter(value =>
            {
                if (!body.IsLoaded || client.Host != owner || submitting) return;
                if (value.Trim() == original) editor.Drafts.Remove(id);
                else editor.Drafts[id] = new(original, value);
                Update(value);
                showDraftCount();
            });
            if (editor.Focus == id)
            {
                editor.Focus = null;
                name.Loaded += (_, _) => name.Focus(FocusState.Programmatic);
            }
            void Submit(bool delete)
            {
                if (busy || submitting || !body.IsLoaded || client.Host != owner || input.Composing || (!delete && !save.IsEnabled)) return;
                var value = input.Text.Trim();
                LiveWork(delete ? "ラベルを削除" : "ラベルを保存", async () =>
                {
                    if (delete && !await ConfirmLive($"ラベル「{original}」を削除しますか？",
                        count > 0 ? $"{count:N0} 件の商品からこのラベルが外れます。" : "このラベルは商品に付いていません。", "削除")) return;
                    if (!body.IsLoaded || client.Host != owner || input.Composing) return;
                    var request = new JsonObject { ["op"] = delete ? "labelDelete" : adding ? "labelCreate" : "labelRename" };
                    if (!adding) request["label"] = id;
                    if (!delete) request["name"] = value;
                    var submitted = editor.Drafts.GetValueOrDefault(id);
                    submitting = name.IsReadOnly = true;
                    save.IsEnabled = false;
                    try { await owner.Send(request); }
                    finally
                    {
                        submitting = name.IsReadOnly = false;
                        if (body.IsLoaded) Update(input.Text);
                    }
                    if (client.Host != owner) return;
                    if (delete || editor.Drafts.GetValueOrDefault(id) == submitted) editor.Drafts.Remove(id);
                    if (!body.IsLoaded) return;
                    showDraftCount();
                    if (delete && filter.Label == id)
                    {
                        filter.Label = null;
                        filter.Offset = 0;
                    }
                    editor.Focus = delete ? 0 : id;
                    await reload();
                    if (delete && client.Host == owner) LiveMessage($"ラベル「{original}」を削除しました。");
                }, compact:true);
            }
            save.Click += (_, _) => Submit(false);
            name.KeyDown += (_, e) =>
            {
                if (submitting || input.Composing || e.Handled) return;
                if (e.Key == VirtualKey.Enter) { e.Handled = true; Submit(false); }
                else if (e.Key == VirtualKey.Escape && name.Text != original)
                {
                    e.Handled = true;
                    name.Text = original;
                }
            };
            if (adding) return LibraryPages.Line(name, PurchaseActions(pending, save));
            var remove = new Button { Content = "削除" };
            AutomationProperties.SetName(remove, $"ラベル「{original}」を削除");
            remove.Click += (_, _) => Submit(true);
            return LibraryPages.Band(name, PurchaseActions(InspectorNote($"{count:N0} 件"), pending, save, remove), 400);
        }

        foreach (var label in labels)
            list.Children.Add(Row(label.Number("id"), label.Text("name"), label.Number("items")));
        if (labels.Length < 100) body.Children.Add(Row(0, "", 0));
        else body.Children.Add(InspectorNote("ラベルは 100 件まで作成できます。"));
        return body;
    }
}
