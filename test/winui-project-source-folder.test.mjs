import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const native = file => read("native/LibManor/" + file + ".cs");
const rows = native("LiveProjects").split("Button AddProduct(StackPanel target, ProjectMatch row)")[1];
const reveal = native("ProjectFileRows").split("private void AddProjectSourceFolder(")[1].split("\n    }")[0];
const sources = native("ProjectDistribution").split("internal static AssetFile[] VisibleSources(")[1].split("\n    }")[0];

test("installed project results can reveal a verified visible source directly alongside their ordinary folder menu", () => {
  const react = read("src/pages/ProjectDetailPage.tsx");
  assert.match(react, /const firstSourcePath = product.packages\[0\]\?\.sourcePath[^]*?保存先フォルダを開く[^]*?revealInFolder\(firstSourcePath\)/);
  assert.match(rows, /var visible = row.VisiblePackages\(origin.Hit\).ToArray\(\)[^]*?if \(asset != null && state.Complete && RowCurrent\(\)\)[^]*?AddProjectSourceFolder\(menu, asset, origin, state, product, visible, RowCurrent\)[^]*?current: RowCurrent/);
  assert.match(native("ProjectProductMenu"), /addUnity\?\.Invoke\(menu\)[^]*?FileMenuChoices\(menu, label, choices[^]*?Places\("保存先フォルダを開く", true\)/);
  assert.doesNotMatch(native("ProjectSuggestions"), /AddProjectSourceFolder/);
  assert.match(sources, /!scan.Complete \|\| origin.Unresolved \|\| origin.Hit\?\.MatchedEdition != null[^]*?product.Text\("verdict"\) is not \("installed" or "partial"\)/);
  assert.match(sources, /Read\(item, origin, scan, product\).Where\(row => row.Saved\)[^]*?local.Length < 2 && \(origin.Hit != null \|\| item.FolderNames.Length == 0\)/);
});

test("an earlier remote package cannot hide local choices or let contradictory, hidden or repeated editions through", () => {
  assert.match(sources, /foreach \(var package in visible\)[^]*?verdict is not \("installed" or "partial"\)[^]*?package.Text\("file"\)[^]*?package.TryGetProperty\("variation"[^]*?continue;/);
  assert.match(sources, /verdicts\[\(name, variation, entry\)\].Distinct\(\).SequenceEqual\(new\[\] \{ verdict \}\)[^]*?saved\[\(name, variation\)\].ToArray\(\) is not \[var file\] \|\| !seen.Add\(\(name, variation\)\)\) continue;[^]*?choices.Add\(file\)/);
  assert.doesNotMatch(sources, /FirstOrDefault|sourcePath|SourceName|\bremoteHints/);
  assert.match(reveal, /照合元の保存先を開く[^]*?ProjectDistribution.VisibleSources\(item, origin, scan, product, visible\)[^]*?if \(choices.Length == 0\) return;[^]*?choices.Length > 1 \? new MenuFlyoutSubItem/);
  assert.match(reveal, /foreach \(var choice in choices\)[^]*?choice.Name[^]*?choice.Variation[^]*?if \(group == null\) ActionItem\(menu, title[^]*?Reveal\(choice\)[^]*?command.Click \+= [^]*?Reveal\(choice\)[^]*?group.Items.Add\(command\)[^]*?menu.Items.Add\(group\)/);
});

test("reveal checks the project, filter and live file identity before sending only a stamped local reveal", () => {
  assert.match(rows, /bool RowCurrent\(\) => Current\(\) && button.IsLoaded[^]*?!input.Composing && search.Text == rowQuery && view.Query == rowQuery && activeFilter == rowFilter[^]*?route.Key == project.Id[^]*?workspace.State == library[^]*?!source.Discovery.Deliveries.Pending\(project.Id\)/);
  assert.match(reveal, /busy \|\| !current\(\)[^]*?await FileChoices\(item.Id, default\);\s*if \(!current\(\)\) return;[^]*?ExplorerEntry.ResolveCardFile\(listing.EnumerateArray\(\).ToArray\(\), expected\)/);
  assert.match(reveal, /!file.Flag\("saved"\) \|\| file.Flag\("localOnly"\) \|\| file.Flag\("ambiguous"\)[^]*?\["op"\] = "local", \["id"\] = item.Id, \["path"\] = file.Text\("path"\)[^]*?\["stamp"\] = file.Text\("stamp"\), \["reveal"\] = true/);
  assert.doesNotMatch(reveal, /sourcePath|SourceName|ShowProductFile|UnityImport|RemoteSources|Process.Start|workspace.Selected/);
});
