import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const css = read("src/styles.css");
const detail = read("src/projectDetail.css");
const react = read("src/pages/ProjectsPage.tsx");
const entry = read("native/LibManor/ProjectEntry.cs");
const source = read("native/LibManor/ProjectRowContent.cs");
const [before, visible] = source.split("private static Action<bool> FillEntry(");
const hidden = before.split("private static FrameworkElement HiddenEntry(")[1];

test("the shared trailing project menu has a 30px transparent target distinct from secondary buttons", () => {
  assert.match(css, /\.button\.project-more-btn \{[^}]*width: 30px;[^}]*height: 30px;[^}]*background: transparent;/);
  assert.match(react, /className="button secondary project-open-btn"[^]*?className="button project-more-btn"/);
  const menu = entry.split("private static Button ProjectMenuButton(")[1].split("return more;")[0];
  assert.match(menu, /Flyout = menu,[^]*?Width = 30, Height = 30, MinWidth = 0, MinHeight = 0/);
  assert.match(menu, /Padding = new\(0\), BorderThickness = new\(0\), Background = Ink\(0\)/);
  assert.match(menu, /AutomationProperties.SetName\(more, project.Name \+ " の操作"\)/);
  assert.doesNotMatch(menu, /IsHitTestVisible = false|IsTabStop = false/);
  assert.match(before, /SizeProjectCommand\(Button button\)[^]*?button.Padding = new\(11, 5, 11, 5\);[^]*?button.MinHeight = 32;/);
  assert.equal(source.match(/SizeProjectCommand\(installed\)/g)?.length, 2);
  assert.match(visible, /SizeProjectCommand\(button\);[^]*?SizeProjectCommand\(launch\);/);
  assert.doesNotMatch(source, /SizeProjectCommand\(more\)/);
});

test("list shortcuts stay against Open, and a constrained row can wrap and recover without replacing its controls", () => {
  assert.match(detail, /\.project-row \.project-menu-wrap \{ margin-left: auto; \}/);
  assert.match(detail, /\.project-card \.project-installed-link \{ margin-right: auto; \}/);
  assert.match(visible, /actions.ColumnSpacing = 4;[^]*?countLabel.Margin = new\(count == "" \? 0 : 8,/);
  assert.match(visible, /if \(card\) installed.HorizontalAlignment = HorizontalAlignment.Left;\s*else shortcuts.HorizontalAlignment = HorizontalAlignment.Right;/);
  const fit = visible.split("bool wrapped = false;")[1].split("history?.Attach")[0];
  assert.match(fit, /actions.SizeChanged \+= [^]*?if \(!card\) available = actions.ColumnDefinitions\[0\].ActualWidth - shortcuts.ColumnDefinitions\[0\].ActualWidth;/);
  assert.match(fit, /if \(card \|\| wrapped \|\| \(constrained && available < [^]*?ProjectBrowseModel.CardFooter\(actions.ActualWidth,[^]*?if \(!constrained\) layout = \(false, false\);/);
  assert.match(fit, /Grid.SetRow\(launch, wrapped \? 1 : 0\);\s*Grid.SetRow\(more, wrapped \? 1 : 0\);/);
  assert.doesNotMatch(fit, /Children\.(Clear|Remove)|Focus\(|Visibility =/);
});

test("both cards share a divider and inset, and the hidden restore and menu wrap as one right-aligned pair", () => {
  assert.match(css, /\.project-card-foot \{[^}]*padding-top: var\(--space-2\);[^}]*border-top:/);
  assert.match(before, /StyleProjectFooter\(Grid footer\)[^]*?footer.BorderThickness = new\(0, 1, 0, 0\);[^]*?footer.Margin = new\(12, 0, 12, 12\);[^]*?footer.Padding = new\(0, 8, 0, 0\);/);
  assert.match(visible, /StyleProjectFooter\(footer\);\s*footer.Children.Add\(actions\);/);
  assert.match(hidden, /commands.Children.Add\(installed\);[^]*?var trailing = new StackPanel[^]*?Orientation = Orientation.Horizontal, Spacing = 4, HorizontalAlignment = HorizontalAlignment.Right/);
  assert.match(hidden, /trailing.Children.Add\(restore\);\s*trailing.Children.Add\(more\);\s*commands.Children.Add\(trailing\);/);
  assert.match(hidden, /StyleProjectFooter\(actions\);\s*Place\(tile, actions, 0, 2\);/);
  assert.doesNotMatch(hidden, /projectOpen|commands.Children.Add\((restore|more)\)/);
});
