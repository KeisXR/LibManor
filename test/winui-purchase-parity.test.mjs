import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/pages/PurchasesPage.tsx");
const page = read("native/LibManor/LivePurchases.cs");
const summary = page.slice(page.indexOf("private void PurchaseSummary("), page.indexOf("private async Task GiftPrices("));

test("purchase label management edits rows in place and reloads only after committing", () => {
  const editor = read("native/LibManor/PurchaseLabelManager.cs");
  assert.match(react, /<LabelManager labels=\{page.labels\}/);
  assert.match(page, /manage.Click[\s\S]*?ShowManager\(\)/);
  assert.doesNotMatch(page, /PickOne\("ラベル管理"/);
  assert.match(editor, /foreach \(var label in labels\)[\s\S]*?Row\(label.Number\("id"\)/);
  assert.match(editor, /delete && !await ConfirmLive[\s\S]*?count:N0[\s\S]*?await owner.Send\(request\)/);
  assert.match(editor, /if \(delete && filter.Label == id\)[\s\S]*?filter.Label = null;[\s\S]*?filter.Offset = 0;/);
  assert.match(editor, /editor.Drafts.Remove\(id\);[\s\S]*?await reload\(\)/);
  assert.match(editor, /if \(!adding\) request\["label"\] = id;/);
  assert.match(editor, /if \(!delete\) request\["name"\] = value;/);
});

test("IME composition cannot commit a purchase search, a new label or a rename", () => {
  for (const code of [page, read("native/LibManor/PurchaseLabels.cs"), read("native/LibManor/PurchaseLabelManager.cs")]) {
    assert.match(code, /\.WatchFilter\(/);
    assert.match(code, /KeyDown \+=[\s\S]*?input.Composing[\s\S]*?VirtualKey.Enter/);
  }
  assert.match(page, /version != typing \|\| busy \|\| input.Composing/);
});

test("a committed purchase query survives immediate filtering, a page click and back navigation", () => {
  const search = page.slice(page.indexOf("async Task Search("), page.indexOf("void FilterItems("));
  assert.match(search, /input\.Composing\) return;[\s\S]*?filter\.Search = query;\s*filter\.Offset = 0;[\s\S]*?await Task\.Delay\(220\)/);
  assert.match(search, /if \(input.Composing\) return;[\s\S]*?VirtualKey.Escape[\s\S]*?search.Text = ""/);
  assert.match(page, /string requestedSearch = filter\.Search;[\s\S]*?requestedSearch != filter\.Search[\s\S]*?if \(!resultsOnly\) await Load\(true\);[\s\S]*?content.Children.Clear\(\)/);
  assert.match(page, /requestedSearch == filter\.Search && displayedOffset == filter\.Offset\) filter\.Offset \+= delta/);
  assert.match(read("native/LibManor/Routes.cs"), /Screen\.Purchases \? orders with \{ \}/);
});

test("the order menu previews the automatic gift choice while retaining the manual override", () => {
  assert.match(react, /order\.giftDetected \? "自動判定：贈ったギフト" : "自動判定：自分用"/);
  assert.match(page, /GetProperty\("giftOverride"\)[\s\S]*?IsChecked = selected == value[\s\S]*?Gift\(PurchaseDisplay\.AutomaticGift\(order\), null\)/);
  assert.match(page, /贈ったギフトは所持・アバター別集計の対象外/);
  assert.match(page, /ToolTipService\.SetToolTip\(more, "ギフトの扱いを直す"\)/);
});

test("history and summary keep separate years and only a group drilldown transfers the summary year", () => {
  for (const key of ["purchases.summary", "purchases.history", 'purchasesHref("history", group.key, year)'])
    assert.ok(react.includes(key), key);
  assert.match(page, /if \(reset && !summary\) filter\.Offset = 0;/);
  assert.match(page, /"summary", \["year"\] = filter\.SummaryYear/);
  assert.match(page, /\["query"\] = filter\.Search, \["year"\] = filter\.Year/);
  assert.match(page, /if \(summary\) filter\.SummaryYear = next;\s*else filter\.Year = next;/);
  assert.match(summary, /Navigate\(new\(Screen.Purchases\), \(\) =>[\s\S]*?orders.Reset\(group.Text\("key"\)\);\s*orders.Year = filter.SummaryYear;\s*orders.Offset = 0;\s*orders.FiltersOpen = true;/);
  assert.match(page, /if \(summary\) Navigate\(new\(Screen.Purchases\), ApplyFilters\);/);
  assert.match(page, /groupIndex < 0 && filter.Group != null[\s\S]*?groupOptions.Add\("選択中"\)/);
});

test("avatar totals show separate purchase and reference amounts only when enabled, including the compact layout", () => {
  for (const title of ["アバター詳細", "もらったギフト", "今の価格", "金額", "未所持アバターも表示する"])
    assert.ok(summary.includes(title) && react.includes(title), title);
  assert.match(summary, /if \(show\) headings.Add\("金額"\);/);
  assert.match(summary, /if \(gifts && show\) headings.Add\("今の価格"\);/);
  assert.match(summary, /if \(show\) values.Add\(PurchaseDisplay.Total\(group, show,/);
  assert.match(summary, /if \(gifts && show\) values.Add\(PurchaseDisplay.ReceivedPrice\(group, show,/);
  assert.match(summary, /var caption = headings\[i\] \+ "　" \+ cell.Text;[\s\S]*?compact.Children.Add\(InspectorNote\(caption\)\)/);
  assert.match(summary, /var detail = LiveButton\("アバター詳細", \(\) => OpenAvatar\(avatar\)\);[\s\S]*?links.Children.Add\(detail\)/);
  assert.match(summary, /group.Number\(show \? "amountYen" : "items"\)/);
  assert.match(summary, /Background = ImportBrush\("MutedBrush"\)/);
});

test("order cards separate gift and detail badges from the price and anchor label selection to the open side", () => {
  assert.match(page, /order.Flag\("gift"\)\) title.Children.Add\(CardBadge\("贈ったギフト"\)\)/);
  assert.match(page, /!order.Flag\("detailRead"\)\) title.Children.Add\(CardBadge\("詳細未取得"\)\)/);
  assert.match(page, /PurchaseDisplay.Payment\(order, show\)[\s\S]*?HorizontalAlignment = HorizontalAlignment.Right/);
  const picker = read("native/LibManor/PurchaseLabels.cs");
  for (const expression of ["below < 260 && above > below", "anchor.top - 12", "anchor.bottom - 12", "LABEL_PANEL_CHROME = 76"])
    assert.ok(react.includes(expression), expression);
  assert.match(picker, /below < 260 && above > below/);
  assert.match(picker, /up \? FlyoutPlacementMode.TopEdgeAlignedRight : FlyoutPlacementMode.BottomEdgeAlignedRight/);
  assert.match(picker, /Math.Clamp\(Math.Floor\(\(up \? above : below\) - 76\), 120, 280\)/);
  assert.match(picker, /Content = choices, MaxHeight = maxListHeight[\s\S]*?panel.Children.Add\(form\)/);
});
