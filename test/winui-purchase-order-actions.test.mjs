import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/pages/PurchasesPage.tsx");
const source = read("native/LibManor/LivePurchases.cs");
const order = source.split('foreach (var order in data.Rows("orders"))')[1].split("foreach (var item in items)")[0];

test("order overflow starts with the gift choices, while right-click groups them after the order links", () => {
  assert.match(react, /label: "ギフトの扱い",\s*children: \[/);
  assert.match(react, /className="purchase-order-menu"[^]*?この注文の扱い/);
  assert.match(order, /GiftChoices\(overflow.Items\);[^]*?OrderLinks\(overflow\);[^]*?Flyout = overflow,/);
  assert.match(order, /OrderLinks\(menu\);[^]*?new MenuFlyoutSubItem \{ Text = "ギフトの扱い" \};\s*GiftChoices\(gifts.Items\);[^]*?BindPurchaseMenu\(block, menu, \$"注文 \{id\}"\);/);
  assert.match(order, /BOOTH の注文詳細ページを開く[^]*?注文番号をコピー[^]*?注文詳細 URL をコピー/);
  assert.match(order, /selected == value \|\| busy \|\| !block.IsLoaded \|\| current != client\) return;[^]*?\["op"\] = "gift", \["id"\] = id, \["gift"\] = value/);
  assert.equal(order.match(/\["op"\] = "gift"/g)?.length, 1);
  assert.match(order, /PurchaseDisplay.Payment\(order, show\)[^]*?orderActions.Children.Add\(more\);[^]*?LibraryPages.Band\(title, orderActions,/);
});

test("purchase item, order and summary gaps belong to their nearest menu, including keyboard invocation", () => {
  assert.equal(react.match(/\.\.\.contextMenuProps\(/g)?.length, 3);
  const bind = source.split("private static void BindPurchaseMenu")[1].split("private enum PurchaseConnection")[0];
  assert.match(bind, /row.Background = BrowseControls.Ink\(0\);\s*row.ContextFlyout = menu;/);
  assert.match(bind, /row.KeyDown[^]*?e.Handled \|\| !ProductMenuKey\(e\)[^]*?ChildOwnsContext\(source, row\)\) return;\s*e.Handled = true;\s*menu.ShowAt\(source as FrameworkElement \?\? row\)/);
  assert.doesNotMatch(bind, /Tapped|PointerPressed|\.Click|\.Invoke\(/);
  assert.match(order, /block = new StackPanel \{ Spacing = 9, Padding = new Thickness\(14, 10, 14, 12\)/);
  assert.match(source, /BindPurchaseMenu\(row, itemMenu, productName\)[^]*?block.Children.Add\(row\)/);
  assert.match(source, /BindPurchaseMenu\(line, menu, group.Text\("label"\)\)/);
});

test("the purchase context menu groups destinations, copy actions in React order and group filters", () => {
  const product = source.split("foreach (var item in items)")[1].split("block.Children.Add(row)")[0];
  for (const implementation of [react, product]) {
    assert.match(implementation, /アプリ内で商品を開く[^]*?BOOTH の商品ページを開く[^]*?商品名をコピー[^]*?BOOTH URL をコピー[^]*?商品ID をコピー[^]*?で絞り込む/);
  }
  assert.match(product, /if \(itemMenu.Items.Count > 0\) itemMenu.Items.Add\(new MenuFlyoutSeparator\(\)\);[^]*?if \(url != null\)\s*ActionItem\(itemMenu, "BOOTH URL をコピー"/);
  assert.match(product, /if \(filters.Length > 0\) itemMenu.Items.Add\(new MenuFlyoutSeparator\(\)\);\s*foreach \(var group in filters\)/);
});

test("both pagers show a bounded range for the returned order page like the React pager", () => {
  assert.match(read("src/ui.tsx"), /offset \+ 1\}〜\{Math.min\(offset \+ pageSize, total\)\} \/ \{total\} 件/);
  assert.match(source, /var displayedOffset = filter.Offset;[^]*?Operation\("前へ", \(\) => Turn\(-limit\)\)[^]*?Operation\("次へ", \(\) => Turn\(limit\)\)[^]*?displayedOffset \+ 1:N0\}〜\{Math.Min\(displayedOffset \+ limit, total\):N0\} \/ \{total:N0\} 件/);
  assert.equal(source.match(/Pager\(\);/g)?.length, 2);
});

test("paging returns to the history search row, keeping keyboard focus on an enabled upper control", () => {
  assert.match(react, /function turn\(next: number\)[^]*?top.current\?\.scrollIntoView\(\{ block: "start" \}\)[^]*?className="purchase-history" ref=\{top\}[^]*?id="purchase-search"/);
  assert.match(source, /historyTop = LibraryPages.Band\(SearchBox\(\), PurchaseActions\(expand, manage\), 500\);/);
  const pager = source.split("void Pager()")[1].split("page.Loaded +=")[0];
  assert.match(pager, /await Load\(resultsOnly:true, turn:delta\);/);
  assert.doesNotMatch(pager, /ChangeView/);
  assert.match(pager, /if \(keyboardTurn\)\s*focusAfterTurn \?\?= next.IsEnabled && \(turn > 0 \|\| !previous.IsEnabled\) \? next : previous;/);
  assert.match(pager, /Pager\(\);\s*if \(turn != 0 && historyTop != null\)[^]*?focusAfterTurn\?\.Focus\(FocusState.Keyboard\);[^]*?historyTop.StartBringIntoView\(.+VerticalAlignmentRatio = 0/);
});

test("purchase filters update the result rows and retain the live controls through repeated changes", () => {
  const host = read("native/domain/src/purchases.rs").split("pub fn page(")[1];
  assert.match(host, /group_counts[^]*?years.insert\(year\)[^]*?\.filter\(\|view\| matches\(view,/);
  assert.match(source, /if \(reset && !resultsOnly\) page.ChangeView[^]*?if \(resultsOnly && !empty\) results.Children.Clear\(\);[^]*?if \(!resultsOnly \|\| empty\)[^]*?content.Children.Clear\(\);/);
  const choices = source.split("void ApplyCriteria()")[1].split("manager.Reconcile(labels)")[0];
  assert.match(choices, /updateCriteria\?\.Invoke\(\);[^]*?Load\(true, true\), compact:true/);
  assert.match(choices, /if \(busy\) \{ box.SelectedIndex = index; return; \}\s*index = box.SelectedIndex;\s*set\(index\);\s*ApplyCriteria\(\);/);
  assert.match(choices, /filter.PendingOnly = pendingOnly.IsChecked == true;\s*ApplyCriteria\(\);[^]*?expand.Content = count == 0[^]*?pendingLink.Visibility = If\(!filter.PendingOnly\)/);
});

test("the summary explains unclassified groups and offers a manual route for missing received gifts, even without rows", () => {
  assert.match(react, /summary.receivedIncluded && summary.receivedItems === 0[^]*?ライブラリをすべて取り込み直す/);
  const summary = source.split("private void PurchaseSummary(")[1].split("#if LIBMANOR_TRIAL_SMOKE")[0];
  const guide = summary.split("void SummaryGuide()")[1].split("var visible =")[0];
  assert.match(guide, /「分類なし」[^]*?data.Flag\("receivedIncluded"\) && data.Number\("receivedItems"\) == 0[^]*?Navigate\(new\(Screen.Import, "import-library-walk"\)\)/);
  assert.doesNotMatch(guide, /Walk\(|Host.Send|GiftPrices\(|ReadPurchaseHistory\(/);
  assert.match(summary, /if \(visible.Length == 0\)[^]*?SummaryGuide\(\);\s*return;[^]*?content.Children.Add\(table\);\s*SummaryGuide\(\);/);
  assert.match(source, /var edition = PurchaseDisplay.Edition\(item\);\s*if \(edition.Length > 0\) itemInfo.Children.Add\(InspectorNote\(edition\)\)/);
});
