import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = name => readFileSync(new URL("../" + name, import.meta.url), "utf8");
const position = read("native/LibManor/ExplorerPosition.cs");
const focus = position.split("private void FocusExplorerResult(")[1].split("private void TileViewChanged(")[0];

test("the list search jumps to the React tab stop without changing the selection or preview", () => {
  const react = read("src/pages/AssetsPage.tsx");
  assert.match(react, /one = chosen\.length === 1 \? chosen\[0\] : null/);
  assert.match(react, /tabStop=\{item === \(one \?\? shown\[0\]\)\}/);
  assert.match(position, /new\[\] \{ Search, WorldSearch \}[^]*?SetHelpText\(field, searchHelp\)[^]*?field\.PreviewKeyDown \+= FocusExplorerResult;/);
  assert.match(focus, /rows\.Count == 0 \|\| ActiveList\.ItemsSource != rows\) return;\s*e\.Handled = true;\s*FocusRow\(workspace\.SelectedIds is \[var only\] \? only : rows\[0\]\.Item\.Id\)/);
  assert.doesNotMatch(focus, /SelectProduct\(|workspace\.Select\(|OpenPanel\(|UpdateSelection\(|Navigate\(/);
});

test("only unmodified Down in the current, committed list field moves focus", () => {
  assert.match(focus, /e\.Handled \|\| e\.Key != VirtualKey\.Down[^]*?InRecovery \|\| !IsExplorer \|\| maximized/);
  assert.match(focus, /!ReferenceEquals\(sender, ExplorerSearch\) \|\| ExplorerSearch\.FocusState == FocusState\.Unfocused/);
  assert.match(focus, /MultiKey\(\) \|\| Down\(VirtualKey\.Shift\) \|\| Down\(VirtualKey\.Menu\) \|\| ExplorerInput\.Composing \|\|\s*ExplorerSearch\.Text != workspace\.Query[^]*?return;/);
  assert.doesNotMatch(focus, /VirtualKey\.(Tab|Enter|Escape)|GlobalSearch/);
});
