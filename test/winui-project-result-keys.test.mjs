import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const menu = read("native/LibManor/ProjectProductMenu.cs");
const page = read("native/LibManor/LiveProjects.cs").split("void DrawProducts(StackPanel results")[1];
const suggestions = read("native/LibManor/ProjectSuggestions.cs");
const navigation = menu.split("void BindProjectResultKeys(")[1].split("private void ProjectUnityMenu(")[0];

test("installed and suggested product context commands also cover the row's inline controls, as in 2.x", () => {
  assert.match(read("src/pages/ProjectDetailPage.tsx"), /className="project-product"\s*\{\.\.\.contextMenuProps/);
  assert.match(read("src/pages/AvatarDetailPage.tsx"), /<article[^]*?onContextMenu=\{menuHandlers.onContextMenu\}[^]*?menuHandlers.onKeyDown\(event\)/);
  assert.match(page, /var band = LibraryPages.Band\(button, commands, 760\);\s*BindProjectRowMenu\(band, button\)/);
  assert.match(suggestions, /BindProjectRowMenu\(group, item\)[^]*?group.Children.Add\(LibraryPages.Band\(item, commands/);
  const binding = menu.split("void BindProjectRowMenu(")[1].split("private MenuFlyout ProjectContextMenu(")[0];
  assert.match(binding, /button.ContextFlyout is not MenuFlyout menu[^]*?row.Background = BrowseControls.Ink\(0\);\s*row.ContextFlyout = menu/);
  assert.match(binding, /row.KeyDown[^]*?e.Handled \|\|[^]*?VirtualKey.Application[^]*?VirtualKey.F10 && Down\(VirtualKey.Shift\)[^]*?menu.ShowAt\(button\)/);
  assert.doesNotMatch(binding, /new MenuFlyout|\.Click|LiveWork/);
});

test("both filters keep their own keyboard scope and never activate an item or swallow composition", () => {
  const filters = read("native/LibManor/LiveProjects.cs").split("private FrameworkElement ProjectContents(")[1].split("void DrawProducts(")[0];
  assert.match(filters, /search.WatchFilter\(\)[^]*?var navigable = sections.SelectMany\(section => section\);[^]*?BindProjectResultKeys\(search, input, navigable, line\)/);
  assert.match(page, /BindProjectResultKeys\(search, input, navigable, list, other\)/);
  assert.doesNotMatch(page, /BindProjectResultKeys\([^)]*\bline\b/);
  assert.match(suggestions, /query.WatchFilter\(text =>[^]*?BindProjectResultKeys\(query, input, buttons, searchLine, list\)/);
  assert.match(navigation, /region.PreviewKeyDown[^]*?e.Handled \|\| input.Composing \|\| query.Text != input.Text[^]*?Down\(VirtualKey.Menu\) \|\| Down\(VirtualKey.Shift\)/);
  assert.match(navigation, /MultiKey\(\)[^]*?e.Key != VirtualKey.F[^]*?query.Focus\(FocusState.Keyboard\)[^]*?query.SelectAll\(\)/);
  assert.match(navigation, /query.FocusState != FocusState.Unfocused[^]*?VirtualKey.Escape && query.Text.Length > 0[^]*?query.Text = "";[^]*?VirtualKey.Down && rows.FirstOrDefault\(\)[^]*?first.Focus\(FocusState.Keyboard\)/);
  assert.match(navigation, /Array.FindIndex\(buttons[^]*?if \(index < 0\) return;[^]*?next < 0[^]*?query.Focus[^]*?buttons\[next\].Focus/);
  assert.doesNotMatch(navigation, /VirtualKey.Enter|\.Click|OpenProduct|LiveWork|Host\.Send|\.ShowAt/);
});

test("keyboard order tracks the displayed sections, replacing the more button with the next product", () => {
  assert.match(page, /sections.Clear\(\);[^]*?Append\(list, installed, "installed", SectionRows\(\)\)[^]*?Append\(other, partial, "partial", SectionRows\(\)\)/);
  assert.match(page, /var buttons = SectionRows\(\);[^]*?Append\(body, rows, key, buttons\)[^]*?fold.Collapsed[^]*?buttons.Clear\(\);\s*body.Children.Clear\(\)/);
  assert.match(page, /int start = shown;[^]*?ShowMore\(\);\s*FocusAddedProduct\(\w+, buttons, start\)/);
  assert.match(suggestions, /int start = shown;[^]*?append\(\);\s*FocusAddedProduct\(list, buttons, start\)[^]*?append = ShowMore;/);
  for (const scope of [page, suggestions]) {
    assert.match(scope, /buttons.Remove\(more\);[^]*?buttons.Add\((?:item|AddProduct\()[^]*?buttons.Add\(more\)/);
  }
  assert.match(navigation, /var first = rows\[start\];\s*panel.UpdateLayout\(\);[^]*?first.Focus\(FocusState.Keyboard\)[^]*?first.StartBringIntoView[^]*?VerticalAlignmentRatio = 0.5/);
});
