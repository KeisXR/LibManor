import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const rail = read("native/LibManor/Navigation.cs");
const unpin = rail.split("private void AddRailUnpin(")[1].split("private void BuildRail(")[0];

test("expanded favorites expose the same inline unpin as React on hover or keyboard focus", () => {
  assert.match(read("src/components/AssetWorkspace.tsx"), /!collapsed && <button className="nav-unpin"[^>]*onClick=\{row.remove\}/);
  assert.match(read("src/styles.css"), /nav-sub-row:hover \.nav-unpin, \.nav-sub-row:has\(:focus-visible\) \.nav-unpin/);
  assert.match(rail, /item.Content = compact \? label.Text : expanded/);
  assert.match(unpin, /AutomationProperties.SetName\(button, label.Text \+ " の固定を解除"\)/);
  assert.match(unpin, /over \|\| item.FocusState == FocusState.Keyboard \|\| button.FocusState == FocusState.Keyboard/);
  assert.match(unpin, /label.Margin = new Thickness\(0, 0, show \? 30 : 0, 0\)/);
  assert.match(unpin, /button.IsHitTestVisible = show/);
  assert.match(unpin, /BrowseControls.Inside\(item, e\)/);
  for (const type of ["Entered", "Moved", "Exited"])
    assert.ok(unpin.includes("item.AddHandler(UIElement.Pointer" + type + "Event"));
});

test("inline removal keeps the current destination and rejects stale or read-only pins", () => {
  assert.match(rail, /new\(Screen.Project, id\), \(\) => OpenProjectPin\(id\), \(\) => TogglePin\(prefs.Projects, id\)/);
  assert.match(rail, /set is \{ Pinned: true, ReadOnly: false \}[^]*?client.PinAsync\(set.Id\)[^]*?if \(unpin != null\) AddRailUnpin\(item, content, label, unpin\)/);
  assert.match(rail, /if \(unpin != null\) ActionItem\(menu, "固定を解除", unpin\)/);
  assert.match(unpin, /button.Tapped \+= [^]*?e.Handled = true/);
  assert.match(unpin, /busy \|\| !ready \|\| !button.IsLoaded \|\| !Expanded\(\) \|\| !Rail.MenuItems.Contains\(item\)\) return;\s*remove\(\);/);
  assert.doesNotMatch(unpin, /Navigate\(|OpenProjectPin\(|OpenSet\(|OpenAvatar\(|OpenAssetGenre\(/);
});

test("the inline unpin does not drop an internal pointer crossing or inherit a compact row visit", () => {
  assert.match(unpin, /Expanded\(\) => compactGraphics != true && content.IsLoaded && ReferenceEquals\(item.Content, content\)/);
  assert.match(unpin, /bool show = Expanded\(\) &&/);
  assert.match(unpin, /new RowHover\([^]*?BrowseControls.NextRowFrame/);
  assert.match(unpin, /if \(!Expanded\(\) \|\| e.Pointer.IsInContact[^]*?BrowseControls.Inside\(item, e\)\) hover.Enter/);
  assert.match(unpin, /PointerExitedEvent[^]*?hover.Exit\(e.Pointer.PointerId, BrowseControls.CheckRowExit\(item, e\)\)/);
  assert.match(unpin, /PointerCanceledEvent[^]*?hover.Exit\(e.Pointer.PointerId\)/);
  assert.match(unpin, /content.Unloaded [^]*?hover.Reset\(\)/);
});

test("moving from the row to its button, folding the rail and removing a pin keep keyboard focus", () => {
  assert.match(read("src/components/SidebarAvatars.tsx"), /document.activeElement === event.currentTarget\) addRef.current\?\.focus\(\)/);
  assert.match(unpin, /item.LostFocus [^\n]*DispatcherQueue.TryEnqueue/);
  assert.match(rail, /FocusManager.GetFocusedElement\(XamlRoot\) is Button \{ FocusState: FocusState.Keyboard \} button[^]*?row.Expanded.Children.Contains\(button\)/);
  assert.match(rail, /if \(compact\) KeyboardUnpinItem\(\)\?\.Focus\(FocusState.Keyboard\)[^]*?item.Content = compact/);
  assert.match(rail, /restorePinFocus = KeyboardUnpinItem\(\) != null;[^]*?Rail.MenuItems.Clear\(\)[^]*?if \(restorePinFocus\)[^]*?if \(Rail.IsPaneOpen && add.IsLoaded\) add.Focus\(FocusState.Keyboard\)/);
});
