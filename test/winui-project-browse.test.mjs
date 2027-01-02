import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const src = file => readFileSync(new URL("../native/LibManor/" + file + ".cs", import.meta.url), "utf8");
const list = src("ProjectPages");
const row = src("ProjectRowContent");
const actions = src("LiveProjects");

test("project kind counts precede two adjacent view switches and wrap by measured content", () => {
  const react = readFileSync(new URL("../src/pages/ProjectsPage.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const strip = src("CommandStrip");
  assert.match(react, /projects-kind-tabs[^]*?projects-view-controls[^]*?表示のまとめ方[^]*?表示形式[^]*?projects-toolbar/);
  assert.match(css, /\.projects-controls-top\s*\{[^}]*flex-wrap: wrap;[^}]*justify-content: space-between;/);
  assert.match(list, /SeparateLast = true[^]*?switches.Children.Add\(groupBar.Panel\);[^]*?switches.Children.Add\(layoutBar.Panel\);[^]*?controls.Children.Add\(kindsBar.Panel\);[^]*?controls.Children.Add\(switches\);[^]*?header.Children.Add\(ProjectToolbar\(kindsBar, groupBar, layoutBar\)\);[^]*?header.Children.Add\(search\)/);
  assert.match(strip, /child.Measure\([^]*?x \+ size.Width > width[^]*?x = height = 0;[^]*?SeparateLast && x > 0 && child == Children\[Children.Count - 1\][^]*?width - size.Width/);
  assert.doesNotMatch(list, /width < (748|396)|Grid.SetRow\(layoutBar/);
  assert.match(list, /view.ShowHidden = reveal.IsOn;[^]*?kindsBar.UpdateCounts\(KindCounts\(\)\);[^]*?Reflow\(anchor\)/);
});

test("view and grouping have separate selections, preserve the scroll anchor and leave system shortcuts alone", () => {
  const switches = src("ProjectChoices");
  assert.match(switches, /var group = Guid.NewGuid[^]*?new RadioButton[^]*?GroupName = group/);
  assert.match(switches, /button.IsTabStop = active;[^]*?if \(selected == option\) return;[^]*?Changed\?\.Invoke\(option\)/);
  assert.match(switches, /VirtualKey.Left or VirtualKey.Right or VirtualKey.Home or VirtualKey.End[^]*?Down\(VirtualKey.Menu\)[^]*?next.IsChecked = true;[^]*?next.Focus\(FocusState.Keyboard\)/);
  assert.match(switches, /void UpdateCounts[^]*?count.Text = counts\[i\][^]*?AutomationProperties.SetName\(button/);
  assert.match(list, /var groupBar[^]*?CaptureAnchor\(\);[^]*?view.Group = value == 1;[^]*?Reflow\(anchor\);[^]*?var layoutBar[^]*?CaptureAnchor\(\);[^]*?saveCards\?\.Invoke\(view.Cards\);[^]*?Reflow\(anchor\)/);
});

test("the project list reports the active ALCOM source and keeps filter recovery available", () => {
  const react = readFileSync(new URL("../src/pages/ProjectsPage.tsx", import.meta.url), "utf8");
  assert.match(react, /!list\.alcomFound[\s\S]*?list\.alcomPath[\s\S]*?list\?\.alcomFound && <p className="meta projects-source"/);
  assert.match(list, /tools != null && context is LibraryClient client \? client\.Discovery\.SourceFor\(state\.Projects\) : null/);
  assert.match(list, /ShowSource\(ProjectListSource origin\)[\s\S]*?確認した場所[\s\S]*?IsTextSelectionEnabled = true/);
  assert.match(list, /ALCOM \/ VCC にプロジェクトがありません。[\s\S]*?ShowSource\(source\)/);
  assert.match(list, /Found: false \}\) ShowSource\(source\);[\s\S]*?Render\(group\.Items, terms\);[\s\S]*?if \(targets.Count == 0\)[\s\S]*?絞り込みを解除[\s\S]*?Found: true \}\) ShowSource\(source\);/);
});

test("a missing source above manual or hidden registrations keeps a compact notice and selectable location", () => {
  const source = list.split("void ShowSource(")[1].split("var resume =")[0];
  assert.match(source, /bool empty = state\.Projects\.Length == 0 && hiddenCount == 0;/);
  assert.match(source, /origin\.Found \? "ALCOM \/ VCC の一覧　" : empty \? "確認した場所　" : "";[^]*?Text\(prefix \+ path, 12\);[^]*?location\.IsTextSelectionEnabled = true;/);
  const compact = source.split("if (!origin.Found && !empty)")[1].split("return;")[0];
  assert.match(compact, /details\.Children\.Add\(location\);[^]*?Text\(addHint, 12\)[^]*?Content = "確認した場所"[^]*?Flyout = new Flyout \{ Content = details \}/);
  assert.match(compact, /Line\(Star, GridLength.Auto\)[^]*?Place\(notice, Text\(missing, 12\), 0\);[^]*?Place\(notice, show, 1\);[^]*?body\.Children\.Add\(notice\);/);
  assert.doesNotMatch(compact, /Section\.SourceActions|body\.Children\.Add\(location\)|ShowHidden|targets\.Count/);
  assert.match(list, /header\.Children\.Add\([^;]*?tools\(null, Section\.Actions\)[^;]*?\);[^]*?void ShowSource/);
});

test("a fully empty project list repeats add then reload without registering a second toolbar", () => {
  const react = readFileSync(new URL("../src/pages/ProjectsPage.tsx", import.meta.url), "utf8");
  assert.match(react, /!list\.alcomFound[^]*?フォルダを選んで追加[^]*?読み直す[^]*?list\.alcomFound && list\.projects\.length === 0[^]*?button primary[^]*?フォルダを選んで追加[^]*?読み直す/);
  const source = list.split("void ShowSource(")[1].split("var search =")[0];
  assert.match(source, /if \(!origin\.Found\) body\.Children\.Add\(Text\(missing \+ addHint\)\);\s*body\.Children\.Add\(location\);\s*if \(tools != null && empty\)\s*body\.Children\.Add\(tools\(null, Section\.SourceActions\)\)/);
  const buttons = actions.split("Button AddFolder()")[1].split("if (section == ProjectPages.Section.Hidden)")[0];
  assert.match(buttons, /Operation\("フォルダを選んで追加"[^]*?PickImportPath\(true\)[^]*?"projectAdd"/);
  assert.match(buttons, /section == ProjectPages\.Section\.SourceActions[^]*?var add = AddFolder\(\);[^]*?workspace\.State\.Projects\.Length == 0 && hiddenProjects\.Length == 0[^]*?PrimaryButtonStyle[^]*?commands\.Children\.Add\(add\);[^]*?commands\.Children\.Add\(Operation\("読み直す", DetectProjects\)\)/);
  assert.doesNotMatch(buttons, /DetectOnArrival|WatchProjectCounts/);
  assert.match(actions, /LiveLine\(Operation\("読み直す", DetectProjects\), AddFolder\(\)\)/);
});

test("startup and library switches discover pinned projects without rebuilding the current page", () => {
  const pins = src("Pins");
  for (const file of ["MainPage.xaml", "ImportPage"])
    assert.match(src(file), /LoadPreferences\(\);[\s\S]*?Refresh\(\);\s*DiscoverPinnedProjects\(\);/);
  const background = pins.slice(pins.indexOf("void DiscoverPinnedProjects"), pins.indexOf("void OpenProjectPin"));
  assert.match(background, /owner.Host == null \|\| prefs.Projects.Count == 0/);
  assert.match(background, /owner.Discovery.ReadAsync[\s\S]*owner == client && ready\) Navigation\(\)/);
  assert.doesNotMatch(background, /ReloadLive|Refresh\(|SetProjects|projectSource\s*=|OpenProject\(/);
  assert.match(src("Navigation"), /projectPins.SequenceEqual\(resolved\)[\s\S]+OpenProjectPin\(id\)/);
  assert.match(pins, /await DetectProjects\(\);[\s\S]+previous != route[\s\S]+p.Id == id\)\) OpenProject\(id\)/);
});

test("navigating as a picker closes defers discovery until the host is available on the same page", () => {
  const arrival = actions.split("FrameworkElement DetectOnArrival(")[1].split("private FrameworkElement ProjectActions")[0];
  assert.match(arrival, /!element.IsLoaded[\s\S]*projectSource == source[\s\S]*source != client[\s\S]*route.Kind is not \(Screen.Projects or Screen.Project or Screen.Avatar or Screen.Search or Screen.History\)/);
  assert.match(arrival, /if \(busy\)[\s\S]*pendingProjectArrival = Detect;[\s\S]*return;[\s\S]*InfoBarSeverity.Error[\s\S]*LiveWork\("プロジェクトを検出", \(\) => DetectProjects\(announce: false\), compact: true\)/);
  assert.match(actions, /DetectProjects\(\) => DetectProjects\(announce: true\)[^]*?await UpdateProjects\(result\);\s*if \(!announce \|\| owner != client\) return;\s*LiveMessage/);
  assert.match(arrival, /element.Unloaded[\s\S]*pendingProjectArrival == Detect[\s\S]*pendingProjectArrival = null/);
  assert.match(src("MainPage.xaml"), /!working && pendingProjectArrival is \{ \} resume[\s\S]*?pendingProjectArrival = null;[\s\S]*?TryEnqueue\(\(\) => resume\(\)\)/);
});

test("editing pins keeps a draft, retries discovery and rolls back a failed local save", () => {
  const pins = src("Pins");
  assert.match(pins, /ManagePins\(\) => ShowPinEditor\(EditPins\)/);
  assert.match(src("Navigation"), /PickAvatars\(\) => ShowPinEditor\(EditAvatarPins\)/);
  assert.match(pins, /await Task.Yield\(\);[\s\S]*?owner == client\) await edit\(\)/);
  assert.match(pins, /if \(busy \|\| editingPins\) return;[\s\S]+finally \{ editingPins = false; \}/);
  assert.match(pins, /new List<string>\(prefs.Projects\)[\s\S]*retry.Click[\s\S]*owner != client \|\| closed/);
  assert.match(pins, /!accepted \|\| owner != client \|\| !TrySavePins\(avatarIds, projectIds\)[\s\S]+await Change\(apply\)/);
  const prefs = src("Preferences");
  assert.match(prefs, /SeedAvatars\(workspace.State.SidebarAvatars\)/);
  assert.match(prefs, /if \(TrySavePreferences\(\)\) return true;\s*prefs.Avatars = oldAvatars;\s*prefs.Projects = oldProjects;/);
});

test("project filters run before grouping and responsive layouts preserve the viewport", () => {
  assert.match(list, /ProjectBrowseModel\.Index\(p, avatars\)/);
  assert.match(list, /terms\.All\(searchIndex\[p.Id\]\.Contains\)[\s\S]*ProjectBrowseModel\.Groups\(filtered, avatars, view.Group, hasDates\)/);
  assert.match(list, /view\.Cards = value == 1;[\s\S]*?Reflow\(anchor\)/);
  assert.match(list, /view\.Group = value == 1;[\s\S]*?Reflow\(anchor\)/);
  assert.match(list, /rowStarts\.Add\(targets\.Count\)[\s\S]*VirtualKey\.Menu[\s\S]*ProjectBrowseModel\.Vertical\(rowStarts/);
  assert.match(list, /TextCompositionStarted[\s\S]*TextCompositionEnded/);
});

test("project reflow measures full rows and cards, preserving the top even when a lower avatar link has focus", () => {
  const anchor = list.split("bool Focus) CaptureAnchor()")[1].split("void Reflow(")[0];
  assert.match(anchor, /foreach \(var \(id, item, button\) in targets\)[\s\S]*?item.TransformToVisual\(scroller\)[\s\S]*?button.FocusState != FocusState.Unfocused[\s\S]*?scroller.ViewportHeight - item.ActualHeight/);
  const reflow = list.split("void Reflow(")[1].split("void Restore(")[0];
  assert.match(reflow, /bool atTop = scroller.IsLoaded && scroller.VerticalOffset <= 1;\s*Draw\(\);[\s\S]*?Restore\(anchor.Id, .*anchor.Focus, atTop\);\s*else if \(atTop\) scroller.ChangeView\(null, 0, null, true\)/);
  const restore = list.split("void Restore(")[1].split("void Remember(")[0];
  assert.match(restore, /var \(_, item, button\) = targets.FirstOrDefault\(t => t.Id == id\);\s*double offset = atTop \? 0 : saved;\s*if \(!atTop && item != null && fraction.HasValue\)/);
  assert.match(restore, /item.TransformToVisual\(scroller\)[\s\S]*?scroller.ViewportHeight - item.ActualHeight[\s\S]*?button.Focus\(FocusState.Keyboard\);\s*\}\s*scroller.ChangeView\(null, Math.Clamp\(offset,/);
  assert.doesNotMatch(anchor + restore, /button\.(ActualHeight|TransformToVisual)|item\.Focus\(/);
});

test("rediscovery keeps the visible project by id, ignoring stale pages and clearing position on a new search", () => {
  const save = list.split("void SaveAnchor()")[1].split("void Remember(")[0];
  assert.match(save, /revision != view\.Revision \|\| !scroller\.IsLoaded/);
  assert.match(save, /CaptureAnchor\(\)[^]*?scroller\.VerticalOffset > 1[^]*?\(anchor\.Id, Math\.Clamp\(anchor\.Fraction, 0, 1\)\) : null/);
  assert.match(list, /scroller\.ViewChanged \+=[^]*?revision != view\.Revision[^]*?if \(!e\.IsIntermediate\) SaveAnchor\(\);/);
  assert.match(list, /root\.Loaded \+=[^]*?view\.Anchor is \{ \} anchor && view\.Offset > 1[^]*?Restore\(anchor\.Id, anchor\.Fraction, anchor\.Id == view\.Focus\)/);
  assert.match(list, /if \(!root\.IsLoaded \|\| revision != view\.Revision \|\| ticket != generation\) return;/);
  assert.match(list, /void Change\([^]*?view\.Offset = 0;\s*view\.Anchor = null;[^]*?Draw\(\);/);
});

test("discovery captures the current query and selection after the library read, before replacing the page", () => {
  const reload = src("LiveLibrary").split("private async Task ReloadLive()")[1].split("private Task<JsonElement> Request")[0];
  assert.match(reload, /var owner = client;\s*var state = await owner.LoadAsync\(\);\s*if \(owner != client\) return;\s*workspace.Update\(state\);/);
  assert.match(reload, /if \(route.Kind != Screen.Projects\) Refresh\(\);\s*else ProjectPages.RefreshList\(owner,[^]*?route.Kind == Screen.Projects && owner == client && workspace.State == state\) Refresh\(\);/);
  const capture = list.split("void RefreshSearch(Action refresh)")[1].split("void EndComposition()")[0];
  assert.match(capture, /ApplySearch\(\);\s*if \(search.FocusState != FocusState.Unfocused\)[^]*?view.SearchSelection = \(search.FocusState, search.SelectionStart, search.SelectionLength\);[^]*?view.Focus = null;\s*view.FocusLink = null;/);
  assert.match(capture, /try \{ refresh\(\); \}\s*finally \{ view.SearchSelection = null; \}/);
  assert.match(list, /var resume = view.SearchSelection;\s*if \(state.Projects.Length == 0 && hiddenCount == 0 && resume == null\)/);
  const restore = list.split("search.Loaded +=")[1].split("search.PreviewKeyDown")[0];
  assert.match(restore, /revision != view.Revision \|\| resume is not \{ \} selection[^]*?resume = null;[^]*?!composing && search.Text == view.Query && search.Focus\(selection.Focus\)[^]*?search.Select\(selection.Start, selection.Length\);/);
  assert.doesNotMatch(restore, /SelectAll|TryEnqueue|search\.Text = [^=]/);
});

test("project discovery leaves the IME client mounted and discards stale deferred refreshes", () => {
  const capture = list.split("void RefreshSearch(Action refresh)")[1].split("void EndComposition()")[0];
  assert.match(capture, /if \(composing\)\s*\{\s*pendingRefresh = refresh;\s*return;\s*\}\s*pendingRefresh = null;/);
  const end = list.split("void EndComposition()")[1].split("search.TextChanged")[0];
  assert.match(end, /composing = false;\s*ApplySearch\(\);[^]*?root.DispatcherQueue.TryEnqueue[^]*?revision == view.Revision && root.IsLoaded && pendingRefresh is \{ \} refresh[^]*?RefreshSearch\(refresh\);/);
  assert.match(end, /search.TextCompositionStarted[^]*?composing = true;[^]*?search.TextCompositionEnded[^]*?EndComposition\(\);/);
  assert.match(list, /root.Loaded \+=[^]*?view.RefreshSearch = RefreshSearch;[^]*?root.Unloaded \+=[^]*?pendingRefresh = null;[^]*?if \(view.RefreshSearch == RefreshSearch\) view.RefreshSearch = null;/);
  assert.doesNotMatch(list, /search\.(IsEnabled|IsReadOnly) =/);
});

test("revealing or hiding rows preserves a neighbouring visible project without reviving a hidden action", () => {
  const toggle = list.split("reveal.Toggled +=")[1].split("header.Children.Add(")[0];
  assert.match(toggle, /view\.ShowHidden = reveal\.IsOn;[^]*?var anchor = CaptureAnchor\(\);[^]*?hiddenIds\.Contains\(focus\)[^]*?view\.Focus = null;\s*view\.FocusLink = null;[^]*?Reflow\(anchor\);/);
  assert.doesNotMatch(toggle, /\bChange\(|\.Focus\(|open\(/);
  const anchor = list.split("bool Focus) CaptureAnchor()")[1].split("void Reflow(")[0];
  assert.match(anchor, /!view\.ShowHidden && hiddenIds\.Contains\(id\)[^]*?continue;[^]*?bool focused/);
});

test("hidden projects follow the same kind, search, avatar grouping, card layout and keyboard order", () => {
  const react = readFileSync(new URL("../src/pages/ProjectsPage.tsx", import.meta.url), "utf8");
  assert.match(react, /filterProjects\(list\?\.projects \?\? \[\], query, showHidden, kind\)[\s\S]*groupProjects\(projects, groupMode\)/);
  assert.match(list, /Shown\(\) => view\.ShowHidden \? allProjects : state\.Projects/);
  assert.match(list, /Shown\(\)\.Count\(p => Matches\(p, i\)\)/);
  assert.match(list, /allProjects\.ToDictionary[\s\S]*?ProjectBrowseModel\.Index[\s\S]*?Workspace\.Fold\(info.AvatarNames\)/);
  assert.match(list, /Shown\(\)\.Where\(p => Matches\(p, view.Kind\) && terms\.All[\s\S]*?ProjectBrowseModel\.Groups\(filtered[\s\S]*?Render\(group.Items, terms\)/);
  assert.match(list, /hiddenByProject.TryGetValue\(project, out var hiddenRow\)\s*\? HiddenEntry\(hiddenRow, avatars, view.Cards, terms, FollowAvatar, Inspect,\s*view.Hover, RegisterLink, out button\)\s*: Entry\([\s\S]*?targets.Add\(\(project.Id, entry, button\)\)/);
  assert.doesNotMatch(list, /隠したプロジェクト　|body.Children.Add\(hidden\)/);
  const entry = row.split("FrameworkElement HiddenEntry(")[1].split(" FillEntry")[0];
  assert.match(entry, /Command\("一覧に戻す", info.Restore\)[\s\S]*?ProjectBadge\("隠しています"\)[\s\S]*?Thumbnail\(project, avatars, card/);
  assert.doesNotMatch(entry, /Section\.Row|launch|navigate|UnityImport/);
  assert.match(entry, /project.State == "ok"[\s\S]*?inspect\(Section\.Contents\)[\s\S]*?Add\("導入済みアセットを見る", Contents\)/);
  const hidden = actions.split("section == ProjectPages.Section.Hidden")[1].split("var line = LiveLine")[0];
  assert.match(hidden, /Modified = entry\.Number\("modified"\)[\s\S]*?AvatarIds = avatars\.Select[\s\S]*owner != client \|\| !hiddenProjects.Contains\(entry\)[\s\S]*?"projectHide"[\s\S]*?\["hidden"\] = false/);
  assert.doesNotMatch(hidden, /projectOpen|SetProjects|workspace.State.Projects|CanOpen = true/);
});

test("hidden project links use current avatar IDs in both layouts and leave unresolved names inert", () => {
  const react = readFileSync(new URL("../src/pages/ProjectsPage.tsx", import.meta.url), "utf8");
  assert.match(react, /const avatarChips = project.avatars.length > 0[\s\S]*?encodeURIComponent\(avatar.id\)[\s\S]*?\{avatarChips\}[\s\S]*?\{avatarChips\}/);
  const hidden = actions.split("section == ProjectPages.Section.Hidden")[1].split("var line = LiveLine")[0];
  assert.match(hidden, /entry.Rows\("avatars"\).Select\(a => \(Id: a.Text\("id"\), Name: a.Text\("name"\)\)\)[\s\S]*?AvatarIds = avatars.Select\(a => a.Id\)[\s\S]*?new\(display, avatars, Restore,/);
  const entry = row.split("FrameworkElement HiddenEntry(")[1].split(" FillEntry")[0];
  assert.match(entry, /var tags = card \? new CommandStrip .* : heading;[\s\S]*?foreach \(var \(id, name\) in info.Avatars\)/);
  assert.match(entry, /id.Length == 0 \|\| !avatars.TryGetValue\(id, out var avatar\)[\s\S]*?Matched\(name, terms, 12\)[\s\S]*?continue;/);
  assert.match(entry, /AvatarLink\(avatar, terms, actionStyle, \(\) => openAvatar\(avatar\)\);\s*tags.Children.Add\(link\)[\s\S]*?if \(card && tags.Children.Count > 0\) summary.Children.Add\(tags\)/);
  assert.doesNotMatch(entry, /unlink|projectAvatar|pin\(|Host.Send|FirstOrDefault|\.Split\(/);
  const link = row.split("Button AvatarLink(")[1].split("return link;")[0];
  assert.match(link, /link.Style = actionStyle;[\s\S]*?name.IsHitTestVisible = false;[\s\S]*?AutomationProperties.SetName\(link, avatar.Name \+ " を開く"\)/);
  assert.doesNotMatch(link, /PointerEntered|PointerExited|SetValue\(/);
});

test("back from a project avatar targets the same chip in both visible and hidden rows", () => {
  const follow = list.split("void FollowAvatar(")[1].split("void Inspect(")[0];
  assert.match(follow, /view.Offset = scroller.VerticalOffset;\s*view.Focus = project.Id;\s*view.FocusLink = new RowLink\(project.Id, Section.Avatars, avatar.Id\);\s*SaveAnchor\(\);\s*openAvatar\(avatar\)/);
  assert.doesNotMatch(follow, /view.Project =|view.Tab =|open\(project.Id\)|unlink|pin\(/);
  assert.match(list, /HiddenEntry\([^]*?FollowAvatar, Inspect,[^]*?: Entry\([^]*?Inspect,[^]*?FollowAvatar,[^]*?RegisterLink, out button\)/);
  assert.equal(row.match(/registerLink\(link, new RowLink\(project.Id, Section.Avatars, (?:avatar.Id|id)\)\);/g)?.length, 2);
  assert.match(list, /void Change\([^]*?view.Focus = view.Project = null;\s*view.FocusLink = null;/);
});

test("return to installed assets uses the link in this project, never a stale or destructive action", () => {
  const react = readFileSync(new URL("../src/pages/ProjectsPage.tsx", import.meta.url), "utf8");
  assert.match(react, /className="button secondary project-installed-link"[^]*?projectDetailHref\(project.id, "assets"\)/);
  assert.equal(row.match(/registerLink\(installed, new RowLink\(project.Id, Section.Contents\)\);/g)?.length, 2);
  assert.doesNotMatch(row, /registerLink\((?:restore|remove|launch|more),|keyboardTarget = link/);
  assert.match(list, /void Inspect\(Section section\)[^]*?Remember\(project.Id, section\);[^]*?view.Tab = section;[^]*?open\(project.Id\)/);
  assert.match(list, /view.FocusLink = section == Section.Contents \? new RowLink\(id, Section.Contents\) : null/);
  assert.match(list, /LinkFor\(string\? id\) => view.FocusLink is \{ \} link && link.ProjectId == id\s*\? links.GetValueOrDefault\(link\) : null/);
  assert.match(list, /targets.Clear\(\);\s*links.Clear\(\);[^]*?links\[identity\] = target/);
  const restore = list.split("void Restore(")[1].split("void SaveAnchor(")[0];
  assert.match(restore, /if \(focus && button != null\)[^]*?var link = LinkFor\(id\);\s*if \(link == null \|\| !link.Focus\(FocusState.Keyboard\)\) button.Focus\(FocusState.Keyboard\)/);
  assert.doesNotMatch(restore, /openAvatar|Inspect\(|\.Click|unlink\(|\.Restore\(/);
});

test("a hidden project can be inspected from the revealed list without exposing normal project actions", () => {
  const detail = readFileSync(new URL("../native/LibManor/ProjectEntry.cs", import.meta.url), "utf8");
  const panel = readFileSync(new URL("../native/LibManor/HiddenProjectContents.cs", import.meta.url), "utf8");
  assert.match(list, /selected == null && view.ShowHidden && view.Project == projectId[\s\S]*?is \[var inspection\][\s\S]*?inspection.Project.State == "ok"[\s\S]*?pin, pinned, null, rememberStep, null, inspection\)/);
  assert.match(detail, /if \(inspection == null\) sections.Add\(\(Section.Manage/);
  assert.match(detail, /Command\("非表示を解除", inspection.Restore\)/);
  assert.match(detail, /Metadata\(project, showTime: false, hidden: inspection != null\)/);
  assert.match(row, /Metadata\(project, showTime: false, hidden: true\)/);
  assert.match(readFileSync(new URL("../native/LibManor/ProjectControls.cs", import.meta.url), "utf8"),
    /!hidden && project.State == "ok" && !project.CanOpen\) parts.Add\("一致する Unity なし"\)/);
  assert.match(detail, /if \(inspection != null\) body.Children.Add\(inspection.Contents\(\)\)/);
  assert.match(panel, /version == generation && panel.IsLoaded && client == owner[\s\S]*?hiddenProjects.Contains\(registration\)/);
  assert.match(panel, /await Request\("hiddenProjectContents", id\);\s*if \(!Current\(version\)\) return;[\s\S]*?data.Text\("id"\) != id/);
  assert.match(panel, /data.Flag\("deferred"\) \|\| owner.Discovery.Deliveries.Pending\(id\)[\s\S]*?if \(!scan.Current\)[\s\S]*?ProjectMatch.Read[\s\S]*?"installed" or "partial"/);
  assert.match(panel, /ProjectMatch.Filter\(rows, view.Query, "すべて"\)[\s\S]*?if \(Current\(version\)\) OpenProduct\(productId\)/);
  assert.doesNotMatch(panel, /projectScan|projectOpen|UnityImport|projectHide|ProjectImport|ProjectSuggestions|\.Apply\(/);
});

test("an empty search offers the React hidden switch without resetting text or kind", () => {
  const empty = list.split('Text("当てはまるプロジェクトはありません。")')[1].split("void Render(")[0];
  assert.match(empty, /view.Query.Length > 0 \|\| view.Kind != 0[\s\S]*?"絞り込みを解除"/);
  const reveal = empty.split("if (reveal is { IsOn: false } toggle)")[1];
  assert.match(reveal, /隠したものも表示[\s\S]*?toggle.IsOn = true;[\s\S]*?search.Focus\(FocusState.Keyboard\)/);
  assert.doesNotMatch(reveal, /view\.Kind =|view\.Query =|search\.Text =/);
});

test("project cards keep delayed history and repair flags above avatar chips while rows keep them inline", () => {
  const react = readFileSync(new URL("../src/pages/ProjectsPage.tsx", import.meta.url), "utf8");
  assert.match(react, /className="project-flags">\s*\{historyBadge\}\s*\{repairBadge\}[\s\S]*?\{avatarChips\}[\s\S]*?project-version-label/);
  assert.match(row, /var flags = card \? new CommandStrip .* : heading;/);
  assert.match(row, /historyIndex = card \? 0 : flags.Children.Count;[\s\S]*?flags.Children.Insert\(historyIndex, ProjectBadge\("Unity 拡張の参照切れ"/);
  assert.match(row, /flags.Visibility = Visibility.Collapsed;[\s\S]*?content.Children.Add\(flags\)[\s\S]*?content.Children.Add\(tags\)[\s\S]*?"Unity " \+ project.Version/);
  assert.match(row, /history\?\.Attach[\s\S]*?flags.Children.Insert\(historyIndex, ProjectBadge\("履歴 "[\s\S]*?flags.Visibility = Visibility.Visible/);
});

test("narrow project actions shorten only the caption and reserve space for count, launch and menu", () => {
  const react = readFileSync(new URL("../src/pages/ProjectsPage.tsx", import.meta.url), "utf8");
  assert.match(react, /className="tab-count">\{project.installedCount\}/);
  assert.match(row, /var actions = Line\(card \? Star : GridLength\.Auto, GridLength\.Auto, GridLength\.Auto\)/);
  assert.match(row, /caption\.TextWrapping = TextWrapping\.NoWrap;\s*caption\.TextTrimming = TextTrimming\.CharacterEllipsis/);
  assert.match(row, /installedBody = Line\(Star, GridLength.Auto\)[\s\S]*?Place\(installedBody, countLabel, 1\)/);
  assert.match(row, /compact \? "導入済み" : "導入済みアセット"[\s\S]*?countLabel.Text = count;/);
  assert.match(row, /void FitInstalled\(\)[\s\S]*?shortcuts.ColumnDefinitions\[1\].ActualWidth[\s\S]*?countLabel.ActualWidth[\s\S]*?compact = narrow;\s*UpdateInstalled\(\)/);
  for (const element of ["shortcuts", "countLabel", "button"])
    assert.ok(row.includes(element + ".SizeChanged += (_, _) => FitInstalled();"));
  assert.match(row, /ToolTipService\.SetToolTip\(installed, installedHint\)[\s\S]*?installedHint\.Content = hint;[\s\S]*?Place\(actions, launch, 1\)[\s\S]*?Place\(actions, more, 2\)/);
  const resize = row.slice(row.indexOf("row.SizeChanged +="));
  assert.match(resize, /Grid\.SetRow\(actions, narrow \? 1 : 0\)[\s\S]*?Grid\.SetColumnSpan\(actions, narrow \? 3 : 1\)/);
  assert.match(resize, /actions\.HorizontalAlignment = narrow \? HorizontalAlignment\.Stretch : HorizontalAlignment\.Right/);
  assert.match(resize, /actions\.ColumnDefinitions\[0\]\.Width = narrow \? Star : GridLength\.Auto/);
});

test("a crowded project card wraps launch and more together without replacing or clipping shortcuts", () => {
  const react = readFileSync(new URL("../src/projectDetail.css", import.meta.url), "utf8");
  assert.match(react, /\.project-card \.project-menu-wrap \{ width: 100%; flex-wrap: wrap; \}/);
  const footer = row.split("bool wrapped = false;")[1].split("history?.Attach(shortcuts")[0];
  assert.match(footer, /if \(card\)[^]*?actions.RowDefinitions.Add[^]*?actions.RowDefinitions.Add/);
  for (const element of ["actions", "launch", "more", "shortcuts", "countLabel"])
    assert.ok(footer.includes(element + ".SizeChanged += (_, _) => FitInstalled();"));
  assert.match(footer, /countLabel.ActualWidth \+ countLabel.Margin.Left;[^]*?ProjectBrowseModel.CardFooter\(actions.ActualWidth, shortcuts.ColumnDefinitions\[0\].ActualWidth,\s*launch.ActualWidth \+ more.ActualWidth \+ 2 \* actions.ColumnSpacing, insets, caption.FontSize\)/);
  assert.match(footer, /if \(wrapped != layout.Wrap\)[^]*?Grid.SetColumnSpan\(shortcuts, wrapped \? 3 : 1\);\s*Grid.SetRow\(launch, wrapped \? 1 : 0\);\s*Grid.SetRow\(more, wrapped \? 1 : 0\);[^]*?narrow = layout.Compact;/);
  assert.doesNotMatch(footer, /Children.Clear|Children.Remove|Focus\(|Visibility|SetColumn\(launch/);
  const fit = src("ProjectBrowseModel").split("CardFooter(")[1].split("internal static Dictionary")[0];
  assert.match(fit, /available = width - history - insetsAndCount;[^]*?available - commands < "導入済み".Length \* fontSize;[^]*?available - \(wrap \? 0 : commands\) < "導入済みアセット".Length \* fontSize/);
});

test("short project pages scroll the header separately and keep navigation anchored to the body", () => {
  assert.match(list, /Place\(root, scroller, 0, 1\);[\s\S]*?new ScrollViewer\s*\{\s*Content = header, VerticalScrollBarVisibility = ScrollBarVisibility\.Auto[\s\S]*?root\.Children\.Add\(headerScroll\)/);
  assert.match(list, /root\.SizeChanged \+=[\s\S]*?available = Math\.Max\(0, e\.NewSize\.Height - root\.RowSpacing\);\s*headerScroll\.MaxHeight = available - Math\.Min\(128, available \* \.6\)/);
  assert.match(list, /scroller\.ViewChanged \+=[\s\S]*?view\.Offset = scroller\.VerticalOffset/);
  assert.doesNotMatch(list, /headerScroll\.ViewChanged|headerScroll\.VerticalOffset/);
  assert.match(list, /search\.GotFocus \+=[\s\S]*?headerScroll\.ScrollableHeight > 0[\s\S]*?search\.StartBringIntoView/);
  assert.match(list, /search\.PreviewKeyDown \+=[^]*?composing \|\| e\.Key != VirtualKey\.Down \|\| Modified\(\) \|\|\s*search\.Text != view\.Query\) return;[^]*?if \(searchColumn >= targets\.Count\) return;\s*e\.Handled = targets\[searchColumn\]\.Button\.Focus\(FocusState\.Keyboard\)/);
});

test("Down reaches the first current zero-result action, Up returns and neither activates it", () => {
  const down = list.split("search.PreviewKeyDown +=")[1].split("root.KeyDown +=")[0];
  assert.match(down, /revision != view\.Revision \|\| composing[^]*?search\.Text != view\.Query\) return;[^]*?if \(targets\.Count == 0\)[^]*?emptyTarget is \{ IsLoaded: true \} action[^]*?action\.Focus\(FocusState.Keyboard\);[^]*?return;/);
  assert.doesNotMatch(down, /Click|IsOn =|Change\(|run\(/);
  const draw = list.split("void Draw()")[1].split("void Render(")[0];
  assert.match(draw, /generation\+\+;[^]*?emptyTarget = null;[^]*?targets.Clear\(\);[^]*?int ticket = generation;/);
  assert.match(draw, /revision == view\.Revision && ticket == generation && !composing && search\.Text == view\.Query;[^]*?if \(Current\(\)\) run\(\);[^]*?emptyTarget \?\?= button;/);
  assert.match(draw, /button\.PreviewKeyDown \+=[^]*?e\.Key != VirtualKey\.Up \|\| Modified\(\) \|\| !Current\(\)\) return;\s*e\.Handled = search\.Focus\(FocusState\.Keyboard\);/);
  assert.match(draw, /AddEmptyAction\("絞り込みを解除"[^]*?view\.Kind = 0;[^]*?kindsBar\.Mark\(0\);[^]*?view\.Query = "";\s*search\.Text = "";\s*Change\(\);[^]*?AddEmptyAction\(\$"隠したものも表示/);
});

test("project filters precede the rows in tab order without changing the saved scroll viewer", () => {
  const react = readFileSync(new URL("../src/pages/ProjectsPage.tsx", import.meta.url), "utf8");
  assert.match(react, /projects-kind-tabs[^]*?aria-label="プロジェクトを絞り込む"[^]*?隠したものも表示[^]*?project-grid/);
  assert.match(list, /Place\(root, scroller, 0, 1\);[^]*?root\.Children\.Add\(headerScroll\);[^]*?headerScroll\.TabIndex = 0;\s*scroller\.TabIndex = 1;/);
  assert.match(list, /headerScroll\.IsTabStop = scroller\.IsTabStop = false;[^]*?header\.Children\.Add\(ProjectToolbar\(kindsBar, groupBar, layoutBar\)\);[^]*?LibraryPages\.Band\(search, reveal, 440\)/);
  assert.doesNotMatch(list, /VirtualKey\.Tab|KeyboardNavigationMode\.Cycle/);
});

test("Shift+F10 and the menu key target the project row even from an inline action or the overflow button", () => {
  const react = readFileSync(new URL("../src/pages/ProjectsPage.tsx", import.meta.url), "utf8");
  const context = readFileSync(new URL("../src/components/ContextMenu.tsx", import.meta.url), "utf8");
  assert.equal(react.match(/\{\.\.\.entryMenuProps\}/g)?.length, 2);
  assert.match(react, /const entryMenuProps = [^]*?baseMenuProps.onKeyDown\(event\)/);
  assert.match(context, /event.key === "ContextMenu" \|\| \(event.key === "F10" && event.shiftKey\)[^]*?controller.open\(event.currentTarget, buildEntries\(\)/);
  assert.match(src("ProjectEntry"), /bool fromMore = menu.Target == more;[^]*?fromMore \? overflow : context/);
  const keys = list.split("if (entry.ContextFlyout is MenuFlyout menu)")[1].split("entry.KeyDown +=")[0];
  assert.match(list, /HiddenEntry\(hiddenRow[^]*?: Entry\(project[^]*?targets.Add\(\(project.Id, entry, button\)\);[^]*?if \(entry.ContextFlyout is MenuFlyout menu\)/);
  assert.match(keys, /entry.PreviewKeyDown \+=[^]*?e.Handled \|\| \(e.Key != VirtualKey.Application &&\s*!\(e.Key == VirtualKey.F10 && Pressed\(VirtualKey.Shift\)\)\)/);
  assert.match(keys, /Pressed\(VirtualKey.Control\)[^]*?Pressed\(VirtualKey.Menu\)[^]*?Pressed\(VirtualKey.LeftWindows\)[^]*?Pressed\(VirtualKey.RightWindows\)\) return;\s*e.Handled = true;/);
  assert.match(keys, /!entry.IsLoaded \|\| menu.IsOpen \|\| composing \|\| search.Text != view.Query[^]*?revision != view.Revision \|\| ticket != generation[^]*?targets\[position\].Entry != entry\) return;\s*menu.ShowAt\(entry\)/);
  assert.match(keys, /entry.Unloaded \+=[^]*?if \(menu.IsOpen\) menu.Hide\(\)/);
  assert.doesNotMatch(keys, /new MenuFlyout|FocusState|ShowAt\(button\)|\.Click|VirtualKey.Enter|open\(|navigate\(/);
});

test("Up returns to project search and Down revisits the same first-row card until filtering or reflow", () => {
  const keys = list.slice(list.indexOf("entry.KeyDown +="), list.indexOf("button.GotFocus +="));
  assert.match(keys, /composing \|\| Pressed\(VirtualKey\.Menu\)[^]*?position >= targets\.Count \|\| targets\[position\]\.Button != button/);
  assert.match(keys, /revision != view.Revision \|\| ticket != generation[^]*?button.FocusState == FocusState.Unfocused[^]*?LinkFor\(project.Id\)[^]*?link.FocusState == FocusState.Unfocused[^]*?targets\[destination\].Button.Focus\(FocusState.Keyboard\)/);
  assert.match(list, /button.GotFocus \+=[^]*?view.FocusLink = null;\s*view.Focus = project.Id;/);
  assert.match(keys, /ProjectBrowseModel\.Vertical\(rowStarts[^]*?destination < 0 && e\.Key == VirtualKey\.Up && !Modified\(\)[^]*?e\.Handled = search\.Focus\(FocusState\.Keyboard\);\s*if \(e\.Handled\) searchColumn = position;/);
  assert.match(list, /void Draw\(\)\s*\{\s*generation\+\+;\s*searchColumn = 0;/);
  assert.match(list, /search\.LostFocus \+= \(_, _\) =>\s*\{\s*searchColumn = 0;\s*if \(composing\) EndComposition\(\);/);
  assert.match(list, /static bool Modified\(\) => Pressed\(VirtualKey\.Control\)[^]*?VirtualKey\.Shift[^]*?VirtualKey\.Menu[^]*?VirtualKey\.LeftWindows[^]*?VirtualKey\.RightWindows/);
  assert.doesNotMatch(keys, /navigate\(|open\(|\.Click|Restore\(|VirtualKey\.Enter/);
});

test("project commands use the current live row and never launch a file in order to reveal it", () => {
  const helpers = actions.slice(actions.indexOf("bool Detected()"), actions.indexOf("async Task LinkAvatar()"));
  assert.match(helpers, /source == client && projectSource == source && workspace\.State\.Projects\.Contains\(project\)/);
  assert.match(helpers, /!Detected\(\) \|\| !hasPath[\s\S]*?"revealPath", \["path"\] = project\.ProjectFolder/);
  assert.match(helpers, /"projectScan", \["id"\] = project.Id, \["force"\] = true[\s\S]*?if \(!Detected\(\)\) return;[\s\S]*?scan\.Apply/);
  assert.doesNotMatch(helpers, /Process.Start|projectOpen|OpenLocal|UnityImport/);
  assert.match(actions, /if \(current\(\)\) CopyLibraryText\(label, value\)[\s\S]*?Copy\("パス", project.ProjectFolder\)[\s\S]*?AddProjectCopyCommands\(menu, project, Detected\)/);
  assert.match(actions, /"manual" or "linked"[\s\S]*?await ConfirmLive\("一覧から消しますか？"[\s\S]*?Request\("projectRemove"/);
});

test("list and card retain the same independent destinations and a checked count", () => {
  assert.match(row, /project\.Running == "open"/);
  assert.match(row, /project\.BridgeNeedsRepair/);
  assert.match(row, /foreach \(var avatar in related\)[\s\S]*?openAvatar\(avatar\)/);
  assert.match(row, /project.State == "ok"[\s\S]*?navigate\(Section.Contents\)[\s\S]*?project\.InstalledCount is long/);
  assert.match(row, /Place\(actions, launch, 1\)[\s\S]*?Place\(actions, more, 2\)/);
  assert.match(src("ProjectEntry"), /hints = FillEntry\(frame,[\s\S]*?KeepRowHover\(frame, opener, hints, tracker.Pointer\)/);
  assert.match(row, /attribution\.Opacity = hovering \? 1 : 0;\s*if \(!hovering\) Show\(""\)/);
  assert.doesNotMatch(row, /Host\.Send|Process\.Start|projectOpen/);
});
