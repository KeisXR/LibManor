/**
 * `npm run dev` の見本で使う「プロジェクト同期」の最小の代わり。切り替えと表示だけを再現する。
 * サーバーへの登録や、プロジェクトの同期・取り込み・clone は見本ではできない（同期エンジンはデスクトップアプリの中だけで動く）。
 * 一覧・状態・知らせ・サーバーの一覧・競合の画面・履歴と戻したときの差分は、架空の決まった値を返す。
 * 競合の確定・復帰・戻す操作はできない（戻す操作は、本物と同じく確認の履歴の先頭 `expectedHead` の形を
 * 確かめてから断る）。
 * 取り込みの確認（`project_sync_onboard_plan`）は、TestWorld で大きなシーンに止められる例を返し、選んだもの
 * （`choices`）に合わせて結果を変える（直し方の流れを見本で試せる）。「初回送信」はできない。
 */
import type { ProjectSyncEnvironment, ProjectSyncStatus, ProjectSyncTokenState } from "../projectSync";
import type {
  ProjectSyncEngineSettings,
  ProjectSyncLiveStatus,
  ProjectSyncNotice,
  ProjectSyncOnboardChoices,
  ProjectSyncOnboardIssue,
  ProjectSyncPlan,
  ProjectSyncPlanView,
  ProjectSyncRegistry,
  ProjectSyncRow,
  ProjectSyncServerView,
  ProjectSyncSnapshot,
} from "../projectSyncProjects";
import type {
  ProjectSyncConflictView,
  ProjectSyncHistory,
  ProjectSyncHistoryEntry,
  ProjectSyncRestorePlan,
} from "../projectSyncResolve";

const PREVIEW_ONLY = "見本ではサーバーに登録できません。デスクトップアプリで試してください";
const PREVIEW_ONLY_PROJECTS = "見本ではプロジェクトを操作できません。デスクトップアプリで試してください";
/** 本物（src-tauri/src/project_sync/resolve.rs の `BAD_HEAD`）と同じ文。 */
const BAD_HEAD = "確かめたときの履歴の先頭が分からないため、戻していません。もう一度「この時点といまを比べる」から確かめてください。";

/** 戻す操作の確認の履歴の先頭。本物と同じく、完全な id（16 進の 40 か 64 文字）だけを受け取る。 */
function planHead(value: unknown): string {
  const head = typeof value === "string" ? value.trim() : "";
  if (!/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(head)) throw new Error(BAD_HEAD);
  return head;
}

const ROOT = "C:\\Example\\UnityProjects";
const SANDBOX = "C:\\Example\\vcc-git-sync-projects";

const preview = { enabled: false, notices: [] as ProjectSyncNotice[] };

function tokenState(): ProjectSyncTokenState {
  return {
    server_url: "",
    username: "",
    registered: false,
    signed_in: false,
    helper_problem: null,
    transport: "",
    unencrypted_note: null,
    plain_http_allowed: false,
    check: null,
  };
}

function row(name: string, folder: string, overrides: Partial<ProjectSyncRow>): ProjectSyncRow {
  const path = `${folder}\\${name}`;
  return {
    path,
    normalized_path: path.toLowerCase(),
    name,
    source: "alcom",
    source_label: "ALCOM",
    registration: "unmanaged",
    list_label: "",
    enabled: false,
    stored: false,
    stored_enabled: false,
    switch_enabled: false,
    switch_reason: "",
    can_disable: false,
    can_remove: false,
    sandbox: false,
    real_project: false,
    in_place: false,
    repo_ready: false,
    folder_exists: true,
    record_only: false,
    remote: null,
    project_id: null,
    onboard: "",
    unpushed: 0,
    release_pending: false,
    can_relocate: false,
    ...overrides,
  };
}

function registry(): ProjectSyncRegistry {
  const projects = [
    row("MyWorld", ROOT, {
      registration: "enabled", list_label: "同期オン", enabled: true, stored: true, stored_enabled: true,
      can_disable: true, real_project: true, repo_ready: true, switch_reason: "この場所で同期しています。",
    }),
    row("SharedWorld", SANDBOX, {
      source: "manual", source_label: "手動", registration: "enabled", list_label: "同期オン", enabled: true, stored: true,
      stored_enabled: true, can_disable: true, sandbox: true, repo_ready: true, switch_reason: "同期中のコピーです。",
    }),
    row("MyAvatar", SANDBOX, {
      source: "manual", source_label: "手動", list_label: "未取り込み", stored: true, can_remove: true, sandbox: true,
      onboard: "onboard", switch_reason: "まだサーバーにありません。「取り込む」で初回送信します。",
    }),
    row("TestWorld", ROOT, {
      list_label: "読み取りのみ", onboard: "copy", in_place: true,
      switch_reason: "ALCOM の実フォルダです。この場所で始めるか、コピーを作って取り込めます。",
    }),
    row("OldWorld", SANDBOX, {
      source: "manual", source_label: "手動", registration: "missing", list_label: "一時停止（フォルダなし）", stored: true,
      stored_enabled: false, can_remove: true, folder_exists: false, can_relocate: true,
      switch_reason: "フォルダが見つかりません。新しい場所を指定するか、一覧から外してください。",
    }),
  ];
  return {
    config_path: "",
    vcc_root: "",
    message: "",
    used_source: "alcom",
    warnings: [],
    projects,
    tray: { label: "同期オン 2 件", detail: "", enabled_count: 2 },
    config_readable: true,
    config_writable: true,
  };
}

function statuses(): ProjectSyncLiveStatus[] {
  const base = {
    phase: "",
    dirty: false,
    unity_running: false,
    unity_source: "",
    unity_process_check: "ok",
    last_run: "2026-12-01T09:30:00Z",
    lock_owner: null,
    lock_heartbeat_at: null,
    lock_stale: false,
    lock_oid: null,
    waiting_launch: false,
  };
  return [
    { ...base, path: `${ROOT}\\MyWorld`, name: "MyWorld", state: "idle", message: "", last_ok: "2026-12-01T09:30:00Z" },
    {
      ...base,
      path: `${SANDBOX}\\SharedWorld`,
      name: "SharedWorld",
      state: "paused-conflict",
      phase: "paused-conflict",
      message: "pc-a と同じファイルを変更していたため、競合として退避しました。",
      last_ok: null,
    },
  ];
}

function snapshot(): ProjectSyncSnapshot {
  return {
    projects: statuses(),
    notices: preview.notices,
    label: "要対応 1 件",
    detail: "競合しています。一覧を開いて、ファイルごとにどちらを採用するか選んでください",
    running: true,
    startError: null,
    // 見本の設定は「バックグラウンドで動作」がオフ（タブに「閉じると同期も止まる」が出る）。
    backgroundMode: false,
  };
}

function serverView(): ProjectSyncServerView {
  return {
    server_url: "http://forgejo.example.test:3000/",
    clone_root: SANDBOX,
    owner: "alice",
    projects: [
      {
        repo: { name: "SharedAvatar", updated_at: "2026-11-30T12:00:00Z", size_kb: 52_000 },
        created_by: "pc-a",
        created_at: "2026-11-28T08:00:00Z",
      },
    ],
    here: [],
    skipped: 0,
    warnings: [],
  };
}

function engineSettings(): ProjectSyncEngineSettings {
  return {
    debounce_seconds: 20,
    pull_interval_seconds: 600,
    retry_seconds: 60,
    server_url: "",
    username: "",
    clone_root: "",
    unity_path: "",
    plain_http_allowed: [],
  };
}

function conflictView(): ProjectSyncConflictView {
  const side = (host: string, kind: string, commit: string, size: number | null) => ({
    host, kind, commit, message: `auto: ${host}`, committed_at: "2026-12-01T09:20:00+09:00", mtime: null, size, lfs: false,
  });
  return {
    phase: "paused-conflict",
    branch: "conflict/pc-b-20261201-0931",
    conflict_count: 1,
    message: "競合として退避しました。",
    files: [
      { path: "Assets/Scenes/Main.unity", conflict: true, local: side("pc-b", "変更", "4f2c9a1e", 52_000), remote: side("pc-a", "変更", "9b81d0c3", 51_200), default_take: null },
      { path: "Assets/Prefabs/Door.prefab", conflict: false, local: null, remote: side("pc-a", "追加", "9b81d0c3", 2_048), default_take: "remote" },
    ],
  };
}

function historyEntry(id: string, time: string, overrides: Partial<ProjectSyncHistoryEntry>): ProjectSyncHistoryEntry {
  return {
    id, short_id: id.slice(0, 7), committed_at: `${time.replace(" ", "T")}:00+09:00`, time, committed_utc: "",
    host: "pc-a", kind: "auto", auto_merged: false, restored_from: null, message: `auto: pc-a ${time}`, added: 0, modified: 1, deleted: 0,
    files: [{ path: "Assets/note.txt", kind: "変更" }], more_files: 0, sent: true, current: false, ...overrides,
  };
}

function history(): ProjectSyncHistory {
  return {
    entries: [
      historyEntry("20177a5c0000000000000000000000000000beef", "2026-12-02 08:45", {
        current: true, added: 0, modified: 2, deleted: 2,
        files: [
          { path: "Assets/Prefabs/cube.prefab", kind: "削除" },
          { path: "Assets/note.txt", kind: "変更" },
          { path: "Assets/Prefabs/cube.prefab.meta", kind: "削除" },
        ],
      }),
      historyEntry("ca6f5e6d0000000000000000000000000000cafe", "2026-12-02 08:44", {
        kind: "import", message: "import: pc-a (vcc-git-sync)", added: 14, modified: 0,
        files: [{ path: "Assets/note.txt", kind: "追加" }, { path: "Assets/Prefabs/cube.prefab", kind: "追加" }], more_files: 12,
      }),
    ],
    skip: 0,
    limit: 20,
    next_skip: null,
    head: "20177a5c0000000000000000000000000000beef",
    unsent: 0,
    behind: 0,
    messages: [],
  };
}

function restorePlan(target: string, paths: string[]): ProjectSyncRestorePlan {
  const entry = history().entries.find((item) => item.id === target) ?? history().entries[1];
  const all = [
    { path: "Assets/Prefabs/cube.prefab", change: "増える" },
    { path: "Assets/Prefabs/cube.prefab.meta", change: "増える" },
    { path: "Assets/note.txt", change: "変わる" },
  ];
  const whole = paths.length === 0;
  const changes = whole ? all : all.filter((item) => paths.some((path) => item.path.startsWith(path.split("\\").join("/"))));
  return {
    target: entry,
    head: history().head,
    whole,
    paths,
    selected: whole ? [] : changes.map((item) => item.path),
    changes,
    appear: changes.filter((item) => item.change === "増える").length,
    disappear: 0,
    change: changes.filter((item) => item.change === "変わる").length,
    uncommitted: [],
    blocking: [],
    notes: ["Library などの追跡していないフォルダは変えません。戻した結果は新しい記録として残り、戻す前の時点にもあとで戻せます。"],
  };
}

const MB = 1024 * 1024;
const MAIN_SCENE = "Assets/Open Maisonette/Open Maisonette.unity";
const HANDOFF = "ClaudeHandoff/";
const BACKUPS = [
  { path: "ClaudeHandoff/Backup_1/Open Maisonette.unity", size: 54 * MB },
  { path: "ClaudeHandoff/Backup_2/Open Maisonette.unity", size: 56 * MB },
];
const LFS_NOTE = "LFS はサーバーの容量を使います。サーバーの LFS の上限を確かめてください。";

/** 見本の選択（本物と同じ形でなければ空とみなす）。 */
function previewChoices(value: unknown): ProjectSyncOnboardChoices {
  const raw = (value ?? {}) as Partial<ProjectSyncOnboardChoices>;
  const list = (items: unknown) => (Array.isArray(items) ? items.map(String) : []);
  return {
    extra_lfs: list(raw.extra_lfs),
    extra_ignore: list(raw.extra_ignore),
    append_gitignore_template: Boolean(raw.append_gitignore_template),
    append_gitattributes_template: Boolean(raw.append_gitattributes_template),
  };
}

function tooLarge(id: string, path: string, size: number, handoff: boolean): ProjectSyncOnboardIssue {
  return {
    id,
    severity: "block",
    code: "too-large",
    title: "1 つのファイルが大きすぎます",
    detail: "50 MB を超えるファイルは、LFS に入れないとサーバーが受け取りません。",
    guidance: handoff
      ? "作業用の控え（バックアップ）なら、フォルダごと送らないのがおすすめです。同期したいときは LFS で送ってください。"
      : "シーンなど同期したいファイルは LFS で送ってください。",
    path,
    size_bytes: size,
    actions: [
      ...(handoff ? [{ kind: "add-ignore", label: `${HANDOFF} を送らない`, target: HANDOFF, note: null }] : []),
      { kind: "add-lfs", label: "LFS で送る", target: path, note: LFS_NOTE },
      { kind: "open-in-folder", label: "フォルダで見る", target: path, note: null },
    ],
  };
}

/** TestWorld の取り込みの確認。選んだものに合わせて、送るもの・止める理由・書くものを変える。 */
function testWorldPlan(repoName: string, inPlace: boolean, choices: ProjectSyncOnboardChoices): ProjectSyncPlanView {
  const lfs = new Set(choices.extra_lfs);
  const ignoreHandoff = choices.extra_ignore.some((path) => path.replace(/\\/g, "/").replace(/\/?$/, "/") === HANDOFF);
  let files = 1_240;
  let bytes = 820 * MB;
  let lfsFiles = 180;
  let lfsBytes = 600 * MB;
  const issues: ProjectSyncOnboardIssue[] = [];
  if (lfs.has(MAIN_SCENE)) {
    files += 1; bytes += 56 * MB; lfsFiles += 1; lfsBytes += 56 * MB;
  } else {
    issues.push(tooLarge("block-main-scene", MAIN_SCENE, 56 * MB, false));
  }
  BACKUPS.forEach((backup, index) => {
    if (ignoreHandoff) return;
    if (lfs.has(backup.path)) {
      files += 1; bytes += backup.size; lfsFiles += 1; lfsBytes += backup.size;
    } else {
      issues.push(tooLarge(`block-backup-${index + 1}`, backup.path, backup.size, true));
    }
  });
  if (!ignoreHandoff) { files += 3; bytes += 40_000; }
  issues.push({
    id: "warn-external-ref",
    severity: "warn",
    code: "external-package-ref",
    title: "プロジェクトの外のパッケージを参照しています",
    detail: "Packages/manifest.json が file:../SharedPackages/com.example.tools を参照しています。ほかの PC には届きません。",
    guidance: "ほかの PC でも同じ場所にパッケージを置くか、VPM のパッケージとして入れ直してください。",
    path: "Packages/manifest.json",
    size_bytes: null,
    actions: [{ kind: "open-in-folder", label: "フォルダで見る", target: "Packages/manifest.json", note: null }],
  });
  if (!choices.append_gitignore_template) {
    issues.push({
      id: "warn-gitignore",
      severity: "warn",
      code: "gitignore-missing",
      title: ".gitignore に Unity 用の除外がありません",
      detail: "Library/ や Temp/ は送りませんが、ほかの道具で commit したときに入ってしまいます。",
      guidance: "Unity 用の雛形を足しておくと安全です（今ある行は消しません）。",
      path: ".gitignore",
      size_bytes: null,
      actions: [{ kind: "append-gitignore-template", label: "雛形を足す", target: null, note: null }],
    });
  }
  ["Assets/テクスチャ/ガラス.png", "Assets/テクスチャ/ドア.png", "Assets/モデル/ベッド.fbx"].forEach((path, index) => {
    issues.push({
      id: `warn-nfd-${index + 1}`,
      severity: "warn",
      code: "nfd-name",
      title: "ファイル名の文字の形が違います（NFD）",
      detail: "Mac で作った名前です。Windows では別の名前として扱われることがあります。",
      guidance: "そのままでも送れます。気になるときは Unity の外で名前を付け直してください。",
      path,
      size_bytes: 120_000,
      actions: [],
    });
  });
  const blocks = issues.filter((issue) => issue.severity === "block");
  const writes = [
    ...(inPlace ? [".git/（新しく作ります）"] : []),
    ".gitattributes（LFS の設定）",
    ".gitignore（Unity 用の除外）",
    ...choices.extra_lfs.map((path) => `.gitattributes に追加：${path}`),
    ...choices.extra_ignore.map((path) => `.gitignore に追加：${path}`),
    ...(choices.append_gitignore_template ? [".gitignore に Unity 用の雛形を追加"] : []),
    ...(choices.append_gitattributes_template ? [".gitattributes に LFS の雛形を追加"] : []),
  ];
  const plan: ProjectSyncPlan = {
    path: `${ROOT}\\TestWorld`,
    folder_name: "TestWorld",
    repo_name: repoName,
    owner: "alice",
    can_run: blocks.length === 0,
    name_taken: null,
    alternative_name: null,
    integrity: { blocking: false, findings: [] },
    stop_reasons: blocks.map((issue) => `${issue.title}：${issue.path}`),
    files,
    bytes,
    lfs_files: lfsFiles,
    lfs_bytes: lfsBytes,
    ignored: [
      { path: "Library/", kind: "unity" },
      { path: "Packages/（vpm のもの）", kind: "packages" },
      ...choices.extra_ignore.map((path) => ({ path, kind: "user" })),
    ],
    warnings: issues.filter((issue) => issue.severity === "warn").map((issue) => issue.title),
    unity_version: "2022.3.22f1",
    leftovers: [],
    in_place: inPlace,
    writes,
    issues,
  };
  return { mode: inPlace ? "in-place" : "copy", plan, suggested_dest: `${SANDBOX}\\${repoName}`, server_url: "http://forgejo.example.test:3000/" };
}

/** 見本の取り込みの確認。TestWorld は止められる例、ほかは送れる例。 */
function onboardPlan(args: Record<string, unknown>): ProjectSyncPlanView {
  const path = String(args.path ?? "");
  const folder = path.split(/[\\/]/).pop() || "Project";
  const repoName = typeof args.repoName === "string" && args.repoName ? args.repoName : folder;
  const choices = previewChoices(args.choices);
  if (folder === "TestWorld") return testWorldPlan(repoName, Boolean(args.inPlace), choices);
  return {
    mode: args.inPlace ? "in-place" : "onboard",
    suggested_dest: `${SANDBOX}\\${repoName}`,
    server_url: "http://forgejo.example.test:3000/",
    plan: {
      path, folder_name: folder, repo_name: repoName, owner: "alice", can_run: true, name_taken: null, alternative_name: null,
      integrity: { blocking: false, findings: [] }, stop_reasons: [], files: 320, bytes: 180 * MB, lfs_files: 40, lfs_bytes: 150 * MB,
      ignored: [{ path: "Library/", kind: "unity" }], warnings: [], unity_version: "2022.3.22f1", leftovers: [],
      writes: [".gitattributes（LFS の設定）", ".gitignore（Unity 用の除外）"], issues: [],
    },
  };
}

function resetNotices() {
  preview.notices = [
    {
      id: 1,
      project: "SharedWorld",
      path: `${SANDBOX}\\SharedWorld`,
      kind: "conflict",
      title: "競合しました",
      message: "pc-a と同じファイルを変更していました。両方の内容を残しています。",
      at: "2026-12-01T09:31:00Z",
    },
  ];
}

/** 扱うコマンドなら `{ value }`、ほかは null。オフの間は本物と同じくエラーにする。 */
export function previewProjectSyncDispatch(command: string, args: Record<string, unknown>): { value: unknown } | null {
  if (!command.startsWith("project_sync_")) return null;
  if (command === "project_sync_status") return { value: { enabled: preview.enabled } satisfies ProjectSyncStatus };
  if (command === "project_sync_set_enabled") {
    preview.enabled = Boolean(args.enabled);
    if (preview.enabled) resetNotices();
    return { value: { enabled: preview.enabled } satisfies ProjectSyncStatus };
  }
  // 本物と同じく、押された OS の通知の行き先はオフの間も null（見本には通知が無い）。
  if (command === "project_sync_take_route") return { value: null };
  if (!preview.enabled) {
    throw new Error("プロジェクト同期はオフです。設定の「Unity」→「プロジェクト同期」をオンにしてください");
  }
  switch (command) {
    case "project_sync_environment":
      return { value: { git: "git version 2.47.0 (見本)", gitLfs: "git-lfs/3.6.0 (見本)" } satisfies ProjectSyncEnvironment };
    case "project_sync_token_state":
      return { value: tokenState() };
    case "project_sync_pair":
    case "project_sync_connect":
    case "project_sync_token_forget":
    case "project_sync_set_server":
      throw new Error(PREVIEW_ONLY);
    case "project_sync_projects":
      return { value: registry() };
    case "project_sync_sync_status":
      return { value: snapshot() };
    case "project_sync_progress":
      return { value: [] };
    case "project_sync_server_projects":
      return { value: serverView() };
    case "project_sync_settings":
      return { value: engineSettings() };
    case "project_sync_conflict_view":
      return { value: conflictView() };
    case "project_sync_history":
      return { value: history() };
    case "project_sync_restore_view":
      return { value: restorePlan(String(args.target ?? ""), Array.isArray(args.paths) ? args.paths.map(String) : []) };
    case "project_sync_dismiss": {
      const id = args.id;
      preview.notices = typeof id === "number" ? preview.notices.filter((notice) => notice.id !== id) : [];
      return { value: undefined };
    }
    case "project_sync_onboard_plan":
      return { value: onboardPlan(args) };
    case "project_sync_reveal_path":
      // 見本にはフォルダの画面が無いので、何もしない。
      return { value: undefined };
    case "project_sync_add":
    case "project_sync_remove":
    case "project_sync_switch_on":
    case "project_sync_switch_off":
    case "project_sync_relocate":
    case "project_sync_onboard_run":
    case "project_sync_onboard_in_place":
    case "project_sync_onboard_copy":
    case "project_sync_onboard_abandon":
    case "project_sync_clone":
    case "project_sync_save_settings":
    case "project_sync_launch_unity":
    case "project_sync_start_wait_launch":
    case "project_sync_cancel_wait_launch":
    case "project_sync_takeover_lock":
    case "project_sync_acknowledge_lock_lost":
    case "project_sync_open_folder":
    case "project_sync_conflict_apply":
    case "project_sync_recover_view":
    case "project_sync_recover_open":
    case "project_sync_name_repair_view":
    case "project_sync_name_repair_apply":
      throw new Error(PREVIEW_ONLY_PROJECTS);
    case "project_sync_restore_apply":
      planHead(args.expectedHead);
      throw new Error(PREVIEW_ONLY_PROJECTS);
    case "project_sync_close_window":
      throw new Error(PREVIEW_ONLY);
    default:
      return null;
  }
}
