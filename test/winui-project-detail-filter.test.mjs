import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/pages/ProjectDetailPage.tsx");
const contents = read("native/LibManor/LiveProjects.cs").split("private FrameworkElement ProjectContents(")[1];
const suggestions = read("native/LibManor/ProjectSuggestions.cs").split("private SuggestionPane ProjectSuggestions(")[1].split("private Action? ProjectFileButtons(")[0];
const products = contents.split("void DrawProducts(")[1].split("void Append(StackPanel target")[0];
const draw = products.split("void Draw()")[1];
const reset = draw.split("void OfferReset(bool resetStatus)")[1].split("List<Button> SectionRows()")[0];

test("the installed search uses the React installed denominator, separate from the project badge and scan total", () => {
  assert.match(react, /installedQuery\.trim\(\)[^]*?\{filteredInstalled\.length\} \/ \{sections\.installed\.length\}/);
  assert.match(products, /var totals = matches\.GroupBy\(row => row\.Label\)[^]*?void Draw\(\)/);
  assert.match(draw, /activeFilter == "すべて" \? matches\.Length : totals\.GetValueOrDefault\(grouped \? "導入済み" : activeFilter\)/);
  assert.match(draw, /searching \? \$"\{found:N0\} \/ \{total:N0\} 件" : \$"\{found:N0\} 件"/);
  assert.match(draw, /該当 \{Count\(products\.Length\)\}[^]*?groups\["installed"\]\.ToArray\(\)[^]*?導入済みの商品 \{Count\(installed\.Length\)\}　照合した商品 \{matches\.Length:N0\} 件/);
  assert.doesNotMatch(draw, /InstalledCount|matches\.GroupBy/);
});

test("a new index snapshot keeps the installed search mounted and accepts edits while the old rows are disabled", () => {
  assert.match(react, /value=\{installedQuery\}[^]*?setInstalledQuery\(event.target.value\)[^]*?products=\{filteredInstalled\}/);
  assert.match(contents, /var search = new TextBox \{[^}]*Text = view.Query \};[^]*?line.Children.Add\(search\);[^]*?var input = search.WatchFilter\(\);[^]*?panel.Children.Add\(line\);\s*panel.Children.Add\(resultHost\);/);
  assert.match(contents, /input.Changed \+= text =>[^]*?!panel.IsLoaded \|\| client != source \|\| view.AfterImport != AfterImport[^]*?view.Query = text;\s*view.Limits.Clear\(\);\s*redraw\?\.Invoke\(\);/);
  assert.match(contents, /void ShowFilters\(\)[^]*?line.Visibility = If\(redraw != null \|\| input.Composing \|\| search.FocusState != FocusState.Unfocused\);/);
  const refresh = contents.split("async Task RefreshContents(")[1].split("void DrawProducts(")[0];
  assert.doesNotMatch(refresh, /search\.(?:Text|IsEnabled) =|search.Focus\(|line.Visibility|panel.Children.Clear/);
  assert.doesNotMatch(products, /new TextBox|WatchFilter\(|input.Changed \+=|filter.SelectionChanged \+=/);
});

test("index replacement disconnects keyboard targets and status callbacks before displaying any new rows", () => {
  assert.match(contents, /void DetachResults\(\)\s*\{\s*redraw = null;\s*selectStatus = null;\s*sections.Clear\(\);\s*filter.IsEnabled = false;/);
  assert.match(contents, /ShowDeferred\(held\);\s*DetachResults\(\);\s*ShowFilters\(\);[^]*?panel.Unloaded \+=[^]*?request\+\+;\s*DetachResults\(\);/);
  assert.match(contents, /async Task RefreshContents\([^]*?DetachResults\(\);\s*resultHost.IsEnabled = false;[^]*?catch\s*\{\s*if \(!Active\(\)\) return;\s*DetachResults\(\);[^]*?if \(Active\(\)\)[^]*?resultHost.Content = results;[^]*?ShowFilters\(\);/);
  assert.match(products, /filter.ItemsSource = statuses;\s*filter.SelectedItem = activeFilter;[^]*?selectStatus = value =>[^]*?if \(!Current\(\) \|\| value == activeFilter\) return;[^]*?redraw = \(\) => \{ if \(Current\(\)\) Draw\(\); \};/);
});

test("an empty project filter restores the query first and only clears an empty status group", () => {
  assert.match(draw, /if \(products\.Length == 0\)[^]*?条件に合う商品はありません。[^]*?OfferReset\(resetStatus: total == 0\)/);
  assert.match(draw, /if \(searching && installed\.Length == 0 && other\.Children\.Count == 0\)\s*OfferReset\(resetStatus: false\)/);
  assert.match(reset, /!Current\(\) \|\| !clear\.IsLoaded \|\| input\.Composing \|\| search\.Text != view\.Query/);
  assert.match(reset, /input\.Restore\(""\);\s*view\.Query = search\.Text = "";\s*if \(resetStatus\)[^]*?activeFilter = view\.Filter = statuses\[0\];\s*filter\.SelectedItem = activeFilter;/);
  assert.match(reset, /view\.Limits\.Clear\(\);\s*Draw\(\);\s*search\.Focus\(FocusState\.Keyboard\)/);
  assert.match(reset, /list\.Children\.Add\(clear\);\s*SectionRows\(\)\.Add\(clear\)/);
  assert.doesNotMatch(reset, /SuggestionQuery|SuggestionLimit|Expanded\.Clear|Request\(|Recheck\(|OpenProduct\(/);
});

test("an empty installed search exposes matching partial and missing products without erasing the query", () => {
  assert.match(react, /filteredInstalled\.length[^]*?suggestions\.length > 0[^]*?sections\.partial\.length > 0/);
  assert.match(draw, /if \(products.Length == 0\)[^]*?if \(searching && activeFilter != "すべて"\)\s*OfferStatuses\(ProjectMatch.Filter\(matches, view.Query, "すべて"\)\);[^]*?OfferReset\(resetStatus: total == 0\)/);
  assert.match(draw, /if \(searching && installed.Length == 0\) OfferStatuses\(products\);\s*Append\(list, installed/);
  const links = draw.split("void OfferStatuses(")[1].split("void OfferReset(")[0];
  assert.match(links, /ProjectMatch.OtherStatuses\(found, activeFilter, state\)[^]*?var buttons = SectionRows\(\);[^]*?一部導入[^]*?count:N0/);
  assert.match(links, /!Current\(\) \|\| !link.IsLoaded \|\| input.Composing \|\| activeFilter != previous[^]*?search.Text != query \|\| view.Query != query \|\| !statuses.Contains\(status\)[^]*?filter.SelectedItem = status;\s*search.Focus\(FocusState.Keyboard\);[^]*?buttons.Add\(link\);/);
  assert.doesNotMatch(links, /view\.Query = |search\.Text = |SuggestionQuery|Request\(|Recheck\(|OpenProduct|UnityImport|LiveWork/);
  const model = read("native/LibManor/ProjectTransfer.cs").split("OtherStatuses(")[1].split("internal sealed record FileEdition")[0];
  assert.match(model, /!scan.Current \|\| active == "すべて"[^]*?results.ToLookup\(row => row.Label\)[^]*?status != current && \(status != "未導入" \|\| scan.Complete\)[^]*?counts\[status\].Count\(\)/);
  assert.doesNotMatch(model, /packages|sourcePath|Hit\.Names/);
});

test("suggestions have a separate persistent query between installed and partial results", () => {
  assert.match(react, /value=\{installedQuery\}[^]*?まだ入っていない対応アセット[^]*?value=\{suggestionsQuery\}[^]*?setSuggestionsQuery\(event.target.value\)/);
  assert.match(contents, /var suggestions = ProjectSuggestions\(project, view\);[^]*?panel.Children.Add\(resultHost\);\s*panel.Children.Add\(suggestions.Section\);\s*panel.Children.Add\(otherHost\);/);
  assert.match(contents, /void DetachResults\(\)[^]*?suggestions.Reset\(\);\s*otherHost.Child = null;/);
  assert.match(products, /project.Kind != "world" && state.Complete && project.AvatarIds.Length > 0[^]*?suggestions.Show\(new\(data, matches, assets, Current, ReopenSuggestions, Recheck\)\);[^]*?otherHost.Child = other;/);
  const [mount, update] = suggestions.split("void Show(SuggestionSnapshot next)");
  assert.match(mount, /var query = new TextBox [^]*?Text = view.SuggestionQuery[^]*?query.WatchFilter\(text =>[^]*?view.SuggestionQuery = text;\s*view.SuggestionLimit = 30;\s*if \(Active\(\)\) redraw\?\.Invoke\(\);/);
  assert.match(mount, /body.Children.Add\(searchLine\);\s*body.Children.Add\(list\);[^]*?void ClearRows\(\)[^]*?generation\+\+;[^]*?buttons.Clear\(\);\s*list.Children.Clear\(\);/);
  assert.doesNotMatch(suggestions, /body.Children.Clear|view.Query\b|view.Filter\b|view.Limits.Clear/);
  assert.doesNotMatch(update, /new TextBox|query.Text = [^=]|view.SuggestionLimit =|query.Focus\(|query.Select\(/);
  assert.match(update, /Workspace.Fold\(view.SuggestionQuery\)[^]*?Math.Min\(filtered.Length, view.SuggestionLimit\)/);
});

test("reopening suggestions revalidates the scan and cannot reuse an old queued disclosure", () => {
  assert.match(suggestions, /void Reset\(\)\s*\{\s*snapshot = null;\s*ClearRows\(\);/);
  assert.match(suggestions, /void Reopen\(\)[^]*?snapshot is not \{ \} expected[^]*?TryEnqueue[^]*?!ReferenceEquals\(snapshot, expected\) \|\| !Active\(\)[^]*?await expected.Refresh\(\)/);
  assert.match(suggestions, /section.Collapsed[^]*?view.SuggestionsOpen = false;\s*ClearRows\(\);[^]*?section.Expanding[^]*?view.SuggestionsOpen = true;\s*if \(snapshot == null\) openedDuringRead = true;\s*else Reopen\(\);/);
  assert.match(suggestions, /bool retry = openedDuringRead;\s*openedDuringRead = false;[^]*?if \(!view.SuggestionsOpen\) return;[^]*?!data.TryGetProperty\("suggestions"[^]*?if \(retry\) \{ Reopen\(\); return; \}/);
  assert.match(suggestions, /void Draw\(\)\s*\{\s*generation\+\+;[^]*?int ticket = generation;[^]*?ticket == generation[^]*?if \(!Valid\(\)\) return;/);
});
