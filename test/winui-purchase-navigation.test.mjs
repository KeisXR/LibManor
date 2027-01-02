import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = name => readFileSync(new URL("../native/LibManor/" + name + ".cs", import.meta.url), "utf8");
const page = read("LivePurchases");
const navigation = read("PurchaseNavigation");

test("Down in the purchase search waits for the committed query, never a previous order page", () => {
  const lookup = navigation.split("internal void BindSearch(")[1].split("private void Keys(")[0];
  assert.match(page, /filter.Search = query;\s*filter.Offset = 0;\s*navigation.RenderedSearch = null;/);
  assert.match(page, /navigation.BindSearch\(search, input, \(\) => Search\(true\)\)/);
  assert.match(page, /requestedSearch != filter.Search[^]*?navigation.Clear\(\);[^]*?block.Children.Add\(row\);[^]*?navigation.RenderedSearch = requestedSearch/);
  assert.match(lookup, /VirtualKey.Down[^]*?MultiKey\(\)[^]*?VirtualKey.Menu[^]*?VirtualKey.Shift[^]*?query.Composing \|\| box.Text != query.Text/);
  assert.match(lookup, /if \(RenderedSearch != filter.Search\) await refresh\(\);[^]*?interaction != before[^]*?box.FocusState == FocusState.Unfocused/);
  assert.match(lookup, /RenderedSearch != query.Text.Trim\(\)\) return;[^]*?stops.FirstOrDefault\(\)[^]*?page.UpdateLayout\(\);[^]*?first.IsLoaded && interaction == before[^]*?first.Focus/);
});

test("order headers, individual products and summary lines each have one arrow stop", () => {
  assert.match(page, /navigation.Add\(more, new\(id\), "order", stop:true\)/);
  assert.match(page, /new PurchaseRowKey\(id, item.Number\("id"\), productId\)/);
  assert.match(page, /navigation.Add\(titleButton, key, "booth", stop:true\)/);
  assert.match(page, /navigation.Add\(labelPicker, key, "labels", stop:url == null\)/);
  assert.match(page, /navigation.Add\(openProduct, key, "library"\)/);
  assert.match(page, /AddPurchaseUnity\(actions, itemMenu[^]*?actions.Children.Count > 1[^]*?navigation.Add\(unity, key, "unity"\)/);
  assert.match(page, /navigation.Add\(chip, key, "label:" \+ assigned.Number\("id"\)\)/);
  assert.match(page, /new PurchaseRowKey\(group.Text\("key"\)\)[^]*?navigation.Add\(history, key, "history", stop:true\)[^]*?navigation.Add\(detail, key, "avatar", stop:name is not Button\)/);
  assert.match(navigation, /actions\[stop\].Row == spot.Row[^]*?next < 0 && search is \{ IsLoaded: true \}[^]*?stops\[next\].Focus\(FocusState.Keyboard\)/);
  assert.doesNotMatch(navigation, /LiveWork|\.Click|Navigate\(|OpenPurchaseLink|Host.Send|UnityImport|\.Invoke\(/);
});

test("Ctrl+F leaves the year and label controls alone and keyboard navigation never applies a filter", () => {
  const keys = navigation.split("private void Keys(")[1].split("internal void Restore(")[0];
  assert.match(keys, /input\?\.Composing == true[^]*?Down\(VirtualKey.Menu\)[^]*?Down\(VirtualKey.Shift\)/);
  assert.match(keys, /VirtualKey.F[^]*?Ancestor<TextBox>\(source\) is \{ \} field && field != search[^]*?Ancestor<ComboBox>\(source\) != null[^]*?search.Focus\(FocusState.Keyboard\)[^]*?search.SelectAll\(\)/);
  assert.doesNotMatch(keys, /filter\.(?!Focused)|\.Text =|\.Invoke\(/);
  assert.match(keys, /VirtualKey.Enter or VirtualKey.Space[^]*?actions.TryGetValue\(pressed, out var invoked\)[^]*?filter.Focused = invoked/);
});

test("only an exact keyboard action can be restored after Back and never over a new gesture or search shortcut", () => {
  assert.match(read("Routes"), /Screen.Purchases \? orders with \{ \} : null/);
  assert.match(page, /resumeFocus = target == null \? filter.Focused : null/);
  assert.match(page, /await Load\(\);\s*RestoreLoadedPageOffset\(page\);\s*navigation.Restore\(resumeFocus\);\s*resumeFocus = null;/);
  assert.match(navigation, /button\?\.FocusState == FocusState.Keyboard && actions.TryGetValue/);
  assert.match(navigation, /PointerPressedEvent[^]*?interaction\+\+/);
  assert.match(navigation, /if \(original.IsLoaded\) QueueRestore\(\);[^]*?original.Loaded \+= Ready;[^]*?original.Loaded -= Ready;[^]*?QueueRestore\(\);/);
  assert.match(navigation, /Restore\(PurchaseFocus\? saved, int before = 0\)[^]*?interaction != before[^]*?entry.Value == saved[^]*?interaction == before && page.IsLoaded && original.IsLoaded && original.IsEnabled[^]*?active == saved[^]*?original.Focus\(FocusState.Keyboard\)/);
  assert.doesNotMatch(navigation, /Preferences|WriteAll|SaveSettings|priceYen|totalYen/);
});

test("editing the gift choice from the keyboard returns to that order only if it still exists", () => {
  const react = readFileSync(new URL("../src/pages/PurchasesPage.tsx", import.meta.url), "utf8");
  assert.match(react, /menuRef\.current\?\.querySelector<HTMLElement>\("summary"\)\?\.focus\(\)[^]*?await api\.setPurchaseGift\(order\.orderId, giftValue\(choice\)\);\s*onChanged\(\);[^]*?<OrderCard key=\{order\.orderId\}/);
  const edit = page.split("void GiftChoices(")[1].split("var payment =")[0];
  assert.match(edit, /new PurchaseFocus\(new\(id\), "order"\)[^]*?option.FocusState == FocusState.Keyboard \|\|\s*option.FocusState != FocusState.Pointer && filter.Focused == orderAction/);
  assert.match(edit, /int before = navigation.Interaction;[^]*?await Host.Send\([^]*?\["op"\] = "gift"[^]*?if \(!block.IsLoaded \|\| current != client\) return;\s*await Load\(\);\s*if \(keyboard && current == client\) navigation.Restore\(orderAction, before\)/);
  assert.match(edit, /GiftChoices\(overflow.Items\)[^]*?GiftChoices\(gifts.Items\)[^]*?navigation.Add\(more, new\(id\), "order", stop:true\)[^]*?SetHelpText\(more, selected switch[^]*?PurchaseDisplay.AutomaticGift\(order\)/);
  assert.match(navigation, /PointerWheelChangedEvent[^]*?interaction\+\+/);
  const restore = navigation.split("internal void Restore(")[1];
  assert.match(restore, /actions.FirstOrDefault\(entry => entry.Value == saved\).Key;\s*if \(original == null\) return;/);
  assert.doesNotMatch(restore, /stops\[|stops\.First|\.Click|\.ShowAt|Host\.Send/);
});
