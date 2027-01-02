// Non-product search rows share existing catalog controls, menus and guarded project commands.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const ui = read("native/LibManor/SearchDestinations.cs");
const live = read("native/LibManor/LiveProjects.cs");
const react = read("src/pages/SearchPage.tsx");
const avatar = ui.slice(ui.indexOf("private Grid SearchAvatar("), ui.indexOf("private Grid SearchSet("));
const set = ui.slice(ui.indexOf("private Grid SearchSet("), ui.indexOf("private Grid SearchProject("));
const project = ui.slice(ui.indexOf("private Grid SearchProject("));

function ordered(text, ...parts) {
  let start = 0;
  for (const part of parts) {
    const index = text.indexOf(part, start);
    assert.notEqual(index, -1, part);
    start = index + part.length;
  }
}

test("search rows leave navigation and focus to the host list and wrap only the trailing commands", () => {
  ordered(ui, "ConditionalWeakTable<LibraryState, SearchCatalog>", "searchCatalogs.GetValue(workspace.State",
    "private Grid DestinationRow(", "Flyout = menu", "LibraryPages.IconButton(more", "new CommandStrip",
    "actions.Children.Add(primary)", "actions.Children.Add(more)", "LibraryPages.Line(image, text, false)",
    "LibraryPages.Band(content, actions", "row.ContextFlyout = menu", "return row");
  assert.doesNotMatch(ui, /new (?:ScrollViewer|ListView|GridLength)|InspectorRow\(|\.Tag\s*=|\.Width\s*=|\.Tapped\s*\+=/);
  assert.doesNotMatch(ui, /await |\.Send\(|Request\(|\.Loaded\s*\+=|\.Click\s*\+=/);
});

test("avatar search uses the same portrait, eligible item counts and guarded menu as the avatar list", () => {
  const page = read("native/LibManor/AvatarPages.cs");
  const menu = read("native/LibManor/AvatarDetailView.cs");
  assert.match(react, /<AvatarCardLink key=\{card.id\} card=\{card\}/);
  ordered(read("src/pages/AvatarsPage.tsx"), "function AvatarCardLink", "card.outfitCount", "card.hairCount",
    "card.gimmickCount", "card.genericCount > 0");
  ordered(page, "AvatarCounts(LibraryState state)", "item.Coverage?.Generic == true", "a.AvatarKeys",
    "state.KeyFor(avatar)", '"衣装"', '"髪型"', '"ギミック"', "genericCount > 0", "汎用",
    "countsFor = AvatarCounts(state)", "countsFor(a)", "LocalPortrait(a, 56)");
  ordered(avatar, "SearchAvatar(Avatar avatar)", "Destinations.Counts(avatar)", "CardBadge(count)",
    "avatar.Owned", "avatar.Body", "LibraryPages.LocalPortrait(avatar, 56)", "AvatarMenu(avatar, true)");
  ordered(menu, "MenuFlyout AvatarMenu", "詳細を開く", "対応表でこのアバターを編集", "ヒーロー画像を変更",
    "アバター名をコピー", "client.Host != null && !avatar.IsBuiltin", "このアバターを削除");
});

test("set results show the 44-pixel cover, targets, counts and the reason a member matched", () => {
  ordered(react, "function AssetSetSearchChunk", "SetCover set={match.set} size={44}", "ピン留め", "編集中",
    "match.summary", "match.matchDetail");
  ordered(read("src/assetSetSearch.ts"), "formatAssetSetTargets(", "汎用", "names.length <= 2", "ほか",
    "formatAssetSetSummary(", "uniqueAssetSetItemCount(set)", "フォルダ");
  ordered(read("native/LibManor/SetPages.cs"), "string SetTargets(", 'return "汎用"', "AvatarIds.Take(2)",
    "ほか", "AvatarIds.Length - 2", "Target(AssetSet s) => SetTargets(");
  ordered(set, "SearchSet(LibrarySearch.Set match)", 'set.ReadOnly ? "閲覧のみ" : "編集中"', "set.Pinned", "ピン留め",
    "LibraryPages.SetTargets(set, catalog.Name)", "set.Ids.Distinct().Count()", "フォルダ",
    "InspectorNote(match.Reason)", "LibraryPages.Cover(set, set.Ids.SelectMany(id => catalog.Products[id]), 44)");
  assert.match(ui, /products \?\?= state.Items.Concat\(state.Worlds\).ToLookup/);
});

test("set context actions open the matched member, only edit writable sets and copy the set name", () => {
  for (const text of ["詳細を開く", "商品を追加（編集開始）", "セット名をコピー"])
    assert.ok(react.includes(text) && set.includes(text));
  ordered(set, "OpenSetMatch(match)", "if (!set.ReadOnly)", "void Edit() => BeginEditing(set, stayOnPage: true)",
    'ActionItem(menu, "商品を追加（編集開始）", Edit)', 'FileLink("商品を追加", Edit)', "new MenuFlyoutSeparator()",
    'CopyLibraryText("セット名", set.Name)', "if (!set.ReadOnly)", "BindSearchEditBadge(row, status, set.Id)", "BindSetDrop(row, set)");
  ordered(read("native/LibManor/Routes.cs"), "void OpenSetMatch(", "match.MemberId", "workspace.Select(id)");
});

test("only a detected project on the same live snapshot can show and copy its path", () => {
  ordered(react, 'id: "project-open-detail"', 'id: "project-open-unity"', 'id: "project-copy-path"',
    "PROJECT_KIND_LABEL[project.kind]", "開いています", "project.avatars", "project.path");
  ordered(project, "owner.Host != null && client == owner && projectSource == owner",
    "Destinations == catalog && catalog.Contains(project)", 'project.Running == "open" ? "開いています"',
    "ProjectPages.Kind(project)", 'ActionItem(menu, "詳細を開く"', "OpenProject(project.Id)",
    "if (Detected())", "ProjectActions(project, ProjectPages.Section.Row, menu)", "IsEnabled: true",
    "Path.IsPathFullyQualified(project.ProjectFolder)", "else if (owner.Host != null)", "DetectProjects",
    "if (path.Length > 0)", "パスをコピー", 'if (Detected() && project.ProjectFolder == path) CopyLibraryText("パス", path)',
    "プロジェクト名をコピー", "project.AvatarIds.Select(catalog.Name)", "related, version, path",
    "ProjectPages.Thumbnail(project, catalog.Avatars, card: false)");
  assert.doesNotMatch(project, /revealPath|projectOpen|Launcher|Process\.Start|Clipboard|File\.|Directory\./);
});

test("project row and menu share sync checks, trial confirmation and host launch without management commands in search", () => {
  ordered(live, "ProjectActions(UnityProject? project, ProjectPages.Section section, MenuFlyout? searchMenu)",
    'IsTrial && project.SyncBlocked && project.Running != "open"', 'bool recheck = !blocked && project.Running == "maybe"',
    'recheck ? "起動状態を再確認" : "Unityで開く"', 'recheck ? "再確認"', "client != owner",
    "!workspace.State.Projects.Contains(project)", "searchMenu != null && projectSource != owner",
    "async Task Launch()", "CheckTarget();", "if (blocked)", "await ShowProjectSync(project)", "return;",
    "if (recheck)", "await DetectProjects();", 'p.Id == project.Id && p.Running == "maybe"', "return;",
    "if (IsTrial && !await ConfirmLive(", "CheckTarget();", 'Request("projectOpen", project.Id)',
    "ShowProjectSync(project, onlyBlocked: true)", "void Open() => LiveWork(launchLabel, Launch",
    "LiveButton(launchLabel, Open)", 'launch.IsEnabled = blocked || recheck || (project.CanOpen && project.Running != "open")',
    'if (launch.IsEnabled) ActionItem(menu, menuLabel, Open)',
    'if (searchMenu != null && hasPath && project.State == "ok")',
    'ActionItem(menu, "フォルダを表示", () => LiveWork("フォルダを表示", RevealProject, compact: true))',
    "if (searchMenu != null) return launch", "一覧から隠す");
});
