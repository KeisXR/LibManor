import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const native = name => read("native/LibManor/" + name + ".cs");
const commands = native("ExplorerCommands");
const keys = native("Interactions");
const page = native("SearchPage");
const react = read("src/pages/SearchPage.tsx");

function ordered(source, ...steps) {
  let offset = 0;
  for (const step of steps) {
    const at = source.indexOf(step, offset);
    assert.ok(at >= 0, "Missing or out of order: " + step);
    offset = at + step.length;
  }
}

test("global search leaves IME Enter and Escape to the editor and coalesces the final text with Enter", () => {
  ordered(read("src/App.tsx"), 'event.key === "Enter" && !searchComposing.current', "onCompositionStart", "onCompositionEnd");
  ordered(commands, "GlobalSearch.TextCompositionStarted", "composingSearch = true; searchDelay.Stop();",
    "GlobalSearch.TextCompositionEnded", "if (!composingSearch) return;", "composingSearch = false;", "QueueGlobalSearch();");
  ordered(keys, "field == GlobalSearch && composingSearch", "VirtualKey.Escape", 'field.Text = ""');
  ordered(commands, "void FindAll(", "e.Key != VirtualKey.Enter || composingSearch", "SearchNow();",
    "void SearchNow()", "searchDelay.Stop();", "if (!ready || composingSearch) return;",
    "if (next == route) return;", "route = next;", "Refresh();");
});

test("Down waits for the requested query and skips group titles, while Up returns from the first result", () => {
  ordered(commands, "GlobalSearch.LostFocus", "enterSearchResults = null", "GlobalSearch.PreviewKeyDown",
    "composingSearch", "VirtualKey.Down", "SearchNow()", "route.Key != GlobalSearch.Text", "enterSearchResults = route", "FocusSearchResult(list)");
  ordered(page, "list.ItemsSource = entries;", "FocusSearchResult(list)", "private bool FocusSearchResult",
    "ReferenceEquals(enterSearchResults, route)", "searchView?.Results != list", "composingSearch",
    "GlobalSearch.FocusState == FocusState.Unfocused", "GlobalSearch.Text != route.Key", "Open: not null",
    "list.ScrollIntoView(target)", "row.Focus(FocusState.Keyboard)", "VirtualKey.Up", "GlobalSearch.Focus(FocusState.Keyboard)");
});

test("clearing a search immediately removes old results and restores the available scopes without a lookup", () => {
  ordered(react, "if (!hasQuery)", "setFullText(null)", "return;", "api.searchProductIds(query)");
  ordered(commands, "GlobalSearch.TextChanged", "QueueGlobalSearch();", "void QueueGlobalSearch()",
    "searchDelay.Stop();", "!ready || composingSearch || GlobalSearch.Text == searchValue",
    "route.Kind == Screen.Search && string.IsNullOrWhiteSpace(GlobalSearch.Text)) SearchNow();", "else searchDelay.Start();");
  ordered(page, "if (search.Terms.Length == 0)", "state.Sets.Length > 0", "state.Projects.Length > 0",
    "TextWrapping.Wrap", "state.Avatars.Length", "state.Items.Length", "state.Worlds.Length", "return page;", '"searchProducts"');
  assert.ok(react.includes('role="status"'));
  assert.ok(page.includes("SetLiveSetting(summary, AutomationLiveSetting.Polite)"));
});

test("returning to a result restores scroll without moving focus away from Ctrl+K or IME", () => {
  ordered(keys, "VirtualKey.K", "GlobalSearch.Focus(FocusState.Keyboard)", "GlobalSearch.SelectAll()");
  ordered(page, "await Lookup(", "list.ItemsSource = entries;", "DispatcherQueue.TryEnqueue", "if (!Current() || !ReferenceEquals(list.ItemsSource, entries)) return;",
    "ChangeView(null, saved.Offset", "saved.Focus != Key(target)", "composingSearch",
    "GlobalSearch.FocusState != FocusState.Unfocused) return;", "row.Focus(FocusState.Keyboard)");
});
