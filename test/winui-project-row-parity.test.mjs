import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const react = read("src/pages/ProjectsPage.tsx");
const row = read("native/LibManor/ProjectRowContent.cs");
const hidden = row.split("FrameworkElement HiddenEntry(")[1].split(" FillEntry(")[0];

test("project hover survives a frame exposing just the list viewport during rediscovery", () => {
  const pages = read("native/LibManor/ProjectPages.cs");
  const tracker = read("native/LibManor/ProjectHover.cs");
  const transfer = read("native/LibManor/RowHover.cs").split("internal sealed class HoverTransfer")[1];
  assert.match(read("src/styles.css"), /\.project-row\.clickable:hover \{ background: var\(--hover\); \}/);
  assert.match(pages, /Content = body,[^]*?view\.Hover\.Attach\(root, body\)/);
  assert.match(tracker, /WeakReference<FrameworkElement>\? listing;[^]*?listing = new\(body\)/);
  assert.match(tracker, /RowHover\.FrontHit<DependencyObject>\(\s*VisualTreeHelper\.FindElementsInHostCoordinates\(position, content\), VisualTreeHelper\.GetParent\);\s*if \(hit == null\) return \(null, true\)/);
  assert.match(tracker, /listing\.TryGetTarget\(out var body\)[^]*?GetParent\(body\); parent != null && parent != page;[^]*?if \(parent == hit\) \{ realizing = true; break; \}/);
  assert.match(tracker, /if \(hit == page\) return \(target, realizing\);[^]*?rows\.TryGetValue\(frame, out var row\)[^]*?realizing = !frame\.IsLoaded;\s*target = row;[^]*?return default;/);
  assert.match(transfer, /if \(realizing && retry\)[^]*?nextFrame\(\(\) => Restore\(false\)\)/);
  assert.doesNotMatch(tracker, /Task\.Delay|DispatcherTimer|\.Background\s*=/);
});

test("project names show paths, list thumbnails show sources and both kinds of card share a source badge", () => {
  assert.match(react, /project-row-thumb" title=\{thumb.label\}/);
  assert.match(react, /project-thumb-source" aria-hidden="true">\s*\{thumb.label\}/);
  const hints = row.split("Action<bool> BindProjectHints(")[1].split("FrameworkElement HiddenEntry(")[0];
  assert.match(hints, /if \(card\)[^]*?ProjectBadge\(source, overlay: true\)[^]*?picture.Children.Add\(attribution\)/);
  assert.match(hints, /Show\(Inside\(title, e\) \? path : !card && Inside\(picture, e\) \? source : ""\)/);
  assert.match(hints, /if \(current == text\) return;[^]*?SetToolTip\(frame, null\)[^]*?new ToolTip \{ IsHitTestVisible = false \}/);
  assert.match(hints, /PointerEnteredEvent[^]*?PointerMovedEvent[^]*?if \(!hovering\) Show\(""\)/);
  assert.match(hidden, /BindProjectHints\(surface, picture, title, card, path, PictureSource\(project, related\)\)[^]*?KeepRowHover\(surface, opener, hints, tracker.Pointer\)/);
  assert.match(row, /return BindProjectHints\(frame, picture, title, card, InspectionDisplay.Label\(project.ProjectFolder\),\s*PictureSource\(project, related\)\)/);
  assert.doesNotMatch(hints, /SetValue\(|\.Background =|\.IsHitTestVisible = true/);
});

test("right-click keeps the folder beside launch and separates rechecking, while overflow leads with editing", () => {
  const entry = read("native/LibManor/ProjectEntry.cs");
  const live = read("native/LibManor/LiveProjects.cs");
  assert.match(react, /label: "Unityで開く"[^]*?label: "フォルダを表示"[^]*?kind: "separator"[^]*?label: "導入済みアセットを調べ直す"/);
  assert.match(react, /className="project-menu-wrap"[^]*?中身を見る[^]*?改変履歴を開く[^]*?サムネイルを設定…[^]*?フォルダを表示/);
  assert.match(live, /if \(searchMenu != null\) return launch;[^]*?var openItem[^]*?導入済みアセットを調べ直す[^]*?var rescan/);
  assert.match(live, /AddProjectCopyCommands\(menu, project, Detected\);\s*copies = menu.Items.Skip\(beforeCopies\).ToArray\(\);[^]*?folderItem = menu.Items\[\^1\][^]*?RowCommands\(openItem, rescan, folderItem, copies\)/);
  assert.match(entry, /context.Insert\(context.IndexOf\(actions.Rescan\), actions.Folder\)[^]*?context.Insert\(context.IndexOf\(actions.Rescan\), new MenuFlyoutSeparator\(\)\)/);
  assert.match(entry, /installed, actions.Open, actions.Rescan[^]*?Concat\(actions.Copies\)[^]*?overflow.Remove\(item\)[^]*?overflow.InsertRange\(overflow.FindLastIndex[^]*?shortcuts\)/);
  assert.match(entry, /menu.Opening [^]*?menu.Target == more[^]*?previous == fromMore[^]*?fromMore \? "中身を見る" : "詳細を開く（中身を見る）"[^]*?fromMore \? overflow : context/);
  assert.match(entry, /ProjectMenuButton\(project, menu\);[^]*?OrderCommands\(menu, more, commands, detail, installed\)/);
});

test("hidden project context menu and overflow share the guarded restore command, including unavailable rows", () => {
  assert.equal(react.match(/project\.hidden \? "一覧に戻す" : "一覧から隠す"/g)?.length, 2);
  assert.match(hidden, /Command\("一覧に戻す", info.Restore\)/);
  assert.match(hidden, /opener\.ContextFlyout = menu;[^]*?\n        \}\s*info\.AddCopyCommands\(menu\);\s*menu\.Items\.Add\(new MenuFlyoutSeparator\(\)\);\s*Add\("一覧に戻す", info\.Restore\);/);
  assert.match(hidden, /ProjectMenuButton\(project, menu\);\s*if \(opener == null\) more\.ContextFlyout = menu;/);
  assert.match(hidden, /keyboardTarget = opener \?\? more;/);
  assert.doesNotMatch(hidden, /info\.Restore\(\)|projectOpen|Host\.Send/);
});

test("a hidden row keeps unresolved avatar labels inert over the detail button", () => {
  assert.match(hidden, /opener = Command\(project.Name, Detail\)/);
  assert.match(hidden, /var unresolved = Matched\(name, terms, 12\);\s*unresolved\.IsHitTestVisible = false;\s*tags\.Children\.Add\(unresolved\)/);
  assert.match(hidden, /var link = AvatarLink\(avatar, terms, actionStyle, \(\) => openAvatar\(avatar\)\)/);
});

test("visible and hidden projects put running status beside list names or on the card thumbnail", () => {
  assert.match(react, /project-card-open-badge[^]*?project-open-inline/);
  assert.equal(row.match(/if \(project\.Running == "open"\) ShowRunning\(card, heading, picture\);/g)?.length, 2);
  const status = row.split("private static void ShowRunning(")[1].split("private static Button AvatarLink(")[0];
  assert.match(status, /IsHitTestVisible = false[^]*?Width = 7, Height = 7[^]*?if \(!card\)[^]*?heading\.Children\.Add\(status\);\s*return;[^]*?picture\.Children\.Add/);
  assert.match(hidden, /picture\.Children\.Insert\(0, Thumbnail\(/);
  assert.match(hidden, /Metadata\(project, showTime: false, card: card, listing: true, hidden: true\)/);
  assert.match(react, /viewMode === "list" && project\.state === "ok" \? PROJECT_KIND_LABEL/);
  assert.match(read("native/LibManor/ProjectControls.cs"), /!card && \(!listing \|\| project.State is "ok" or ""\)\) parts.Add\(Kind\(project\)\)/);
});

test("hidden projects can reveal the detected folder from either menu or detail without becoming targets", () => {
  const actions = read("native/LibManor/LiveProjects.cs").split("section == ProjectPages.Section.Hidden")[1].split("var line = LiveLine")[0];
  const reveal = actions.split("bool CanReveal()")[1].split("menu => AddProjectCopyCommands")[0];
  assert.match(react, /project\.state !== "missing" && \{\s+label: "フォルダを表示",\s+onSelect: onReveal/);
  assert.match(actions, /ProjectFolder = entry\.Text\("path"\)/);
  assert.match(reveal, /owner == client && projectSource == owner && hiddenProjects\.Contains\(entry\) &&\s+display\.State == "ok" && Path\.IsPathFullyQualified\(display\.ProjectFolder\)/);
  assert.match(reveal, /void Reveal\(\)[^]*?if \(!CanReveal\(\)\)\s*throw [^]*?"revealPath", \["path"\] = display\.ProjectFolder[^]*?Restore, CanReveal\(\) \? Reveal : null/);
  assert.doesNotMatch(reveal, /projectHide|projectOpen|Process\.Start|projectScan|UnityImport/);
  assert.match(hidden, /info\.RevealFolder is \{ \} reveal\) Add\("フォルダを表示", reveal\)[^]*?opener\.ContextFlyout = menu;[^]*?ProjectMenuButton\(project, menu\)/);
  const detail = read("native/LibManor/ProjectEntry.cs");
  assert.match(detail, /inspection\.RevealFolder is \{ \} reveal[^]*?Command\("フォルダを表示", reveal\)[^]*?Command\("非表示を解除", inspection.Restore\)/);
});

test("hidden cards put kind and version in separate slots and keep the bridge repair badge", () => {
  assert.match(react, /className="project-card-head"[^]*?PROJECT_KIND_LABEL[^]*?repairBadge[^]*?avatarChips[^]*?project-version-label/);
  const live = read("native/LibManor/LiveProjects.cs").split("section == ProjectPages.Section.Hidden")[1].split("void Restore()")[0];
  assert.match(live, /Source = entry.Text\("source"\)[^]*?BridgeNeedsRepair = entry.Flag\("bridgeNeedsRepair"\)/);
  assert.match(hidden, /card && project.State == "ok"\) heading.Children.Add\(ProjectBadge\(Kind\(project\)\)\)/);
  assert.match(hidden, /var flags = card \? new CommandStrip .* : heading;[^]*?project.Source == "linked"[^]*?ProjectBadge\("隠しています"\)[^]*?project.State == "ok" && project.BridgeNeedsRepair[^]*?Insert\(card \? 0 : flags.Children.Count, ProjectBadge\("Unity 拡張の参照切れ"\)/);
  assert.match(hidden, /summary.Children.Add\(flags\)[^]*?summary.Children.Add\(tags\)[^]*?if \(card && project.Version.Length > 0\)[^]*?"Unity " \+ project.Version/);
});

test("smoke builds include the hidden project surface in the same pointer checks as other rows", () => {
  assert.match(hidden, /tracker.Register\(surface, KeepRowHover\(surface, opener,[^]*?#if LIBMANOR_TRIAL_SMOKE\s+MainPage.WatchProjectHover\(surface, opener\);\s+#endif/);
});
