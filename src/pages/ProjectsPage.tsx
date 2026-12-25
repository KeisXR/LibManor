import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { api, chooseFolder, chooseProjectThumbnail, listenLocalHistoryChanged, revealInFolder } from "../api";
import { useShell } from "../App";
import { copyWithFeedback } from "../clipboard";
import { contextMenuProps, useContextMenu, type ContextMenuEntry } from "../components/ContextMenu";
import { UnityBridgePrompt, repairUnityBridge, useOpenUnityProject, useUnityProjects } from "../components/UnityProjects";
import { confirmAction } from "../confirm";
import { productName, unityProductName } from "../desktopProduct";
import { normalizeHistoryPathKey, trackingStateLabel, type TrackedProjectRecord } from "../localHistory";
import { popoverOpensUp } from "../popoverPlacement";
import type { AvatarCard, UnityProject } from "../types";
import { ProgressTrack, errorText } from "../ui";
import { readViewState, writeViewState } from "../viewState";
import {
  PROJECT_KIND_LABEL,
  type ProjectGroupMode,
  type ProjectKindFilter,
  type ProjectViewMode,
  backgroundSyncProgress,
  canOpenProject,
  filterProjects,
  groupProjects,
  hasUnityBridgePackage,
  modifiedLabel,
  normalizeProjectsView,
  projectDetailHref,
  projectStateNote,
  resolveProjectThumb,
} from "../unityProjects";
import "../projectDetail.css";

/** Unity プロジェクトの一覧（docs/unity-projects.md）。フォルダは読むだけ。 */
export function ProjectsPage() {
  const { fail, notify, progressBoard } = useShell();
  const { list, loading, error, reload, apply } = useUnityProjects();
  const bgSync = backgroundSyncProgress(progressBoard);
  const { open, opening } = useOpenUnityProject();
  const initialView = useMemo(
    () => readViewState("projects", { query: "", kind: "all" as ProjectKindFilter, groupMode: "recent" as ProjectGroupMode, showHidden: false }),
    [],
  );
  const [query, setQuery] = useState(initialView.query);
  const [kind, setKind] = useState<ProjectKindFilter>(initialView.kind);
  const [groupMode, setGroupMode] = useState<ProjectGroupMode>(initialView.groupMode);
  const [viewMode, setViewMode] = useState<ProjectViewMode>("list");
  const [showHidden, setShowHidden] = useState(initialView.showHidden);

  useEffect(() => {
    writeViewState("projects", { query, kind, groupMode, showHidden });
  }, [query, kind, groupMode, showHidden]);
  const [allAvatars, setAllAvatars] = useState<AvatarCard[]>([]);
  const [localHistoryEnabled, setLocalHistoryEnabled] = useState(false);
  const [trackedByPath, setTrackedByPath] = useState<ReadonlyMap<string, TrackedProjectRecord>>(new Map());
  const [busy, setBusy] = useState<string | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [bridgeHintDismissed, setBridgeHintDismissed] = useState(() => {
    try {
      return window.sessionStorage.getItem("vrclibman.projects.bridgeHintDismissed") === "1";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    let live = true;
    api.avatars().then(
      (cards) => {
        if (live) setAllAvatars(cards);
      },
      () => {
        if (live) setAllAvatars([]);
      },
    );
    api.settings().then(
      (settings) => {
        if (live) setViewMode(normalizeProjectsView(settings.uiProjectsView));
      },
      () => undefined,
    );
    const loadHistoryState = () => {
      api.localHistoryStatus().then(
        (st) => {
          if (!live) return;
          if (!st.supported || !st.enabled) {
            setLocalHistoryEnabled(false);
            setTrackedByPath(new Map());
            return;
          }
          setLocalHistoryEnabled(true);
          return api.localHistoryTrackedProjects().then(
            (reply) => {
              if (!live) return;
              const next = new Map<string, TrackedProjectRecord>();
              for (const rec of reply.projects) {
                next.set(normalizeHistoryPathKey(rec.projectPath), rec);
              }
              setTrackedByPath(next);
            },
            () => {
              if (live) setTrackedByPath(new Map());
            },
          );
        },
        () => {
          if (live) {
            setLocalHistoryEnabled(false);
            setTrackedByPath(new Map());
          }
        },
      );
    };
    loadHistoryState();
    const stopHistory = listenLocalHistoryChanged(() => { if (live) loadHistoryState(); });
    return () => {
      live = false;
      void stopHistory.then((unlisten) => unlisten());
    };
  }, []);

  useEffect(() => {
    if (!openMenuId) return;
    const onPointer = () => setOpenMenuId(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenMenuId(null);
    };
    window.addEventListener("click", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, [openMenuId]);

  const avatarsById = useMemo(() => new Map(allAvatars.map((card) => [card.id, card])), [allAvatars]);

  const visibleBase = useMemo(
    () => (list?.projects ?? []).filter((project) => !project.hidden || showHidden),
    [list, showHidden],
  );
  const kindCounts = useMemo(
    () => ({
      all: visibleBase.length,
      avatar: visibleBase.filter((project) => project.kind === "avatar").length,
      world: visibleBase.filter((project) => project.kind === "world").length,
    }),
    [visibleBase],
  );
  const projects = useMemo(
    () => filterProjects(list?.projects ?? [], query, showHidden, kind),
    [list, query, showHidden, kind],
  );
  const groups = useMemo(() => groupProjects(projects, groupMode), [projects, groupMode]);
  const hiddenCount = list?.projects.filter((project) => project.hidden).length ?? 0;
  const visibleOk = useMemo(
    () => (list?.projects ?? []).filter((project) => !project.hidden && project.state === "ok"),
    [list],
  );
  const uninstalledBridge = useMemo(
    () => visibleOk.filter((project) => !hasUnityBridgePackage(project)),
    [visibleOk],
  );
  const installedBridgeCount = visibleOk.filter((project) => hasUnityBridgePackage(project) && !project.bridgeNeedsRepair).length;
  const showBridgeBanner = !bridgeHintDismissed && uninstalledBridge.length > 0;

  const dismissBridgeHint = () => {
    setBridgeHintDismissed(true);
    try {
      window.sessionStorage.setItem("vrclibman.projects.bridgeHintDismissed", "1");
    } catch {
      // sessionStorage が使えない環境では画面状態だけ閉じる。
    }
  };

  const run = async (key: string, work: () => Promise<void>) => {
    setBusy(key);
    try {
      await work();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const changeViewMode = (next: ProjectViewMode) => {
    setViewMode(next);
    void api.updateSettings({ uiProjectsView: next }).catch(() => undefined);
  };

  const addProject = () =>
    run("add", async () => {
      const path = await chooseFolder();
      if (path) apply(await api.addUnityProject(path));
    });

  const pickThumbnail = (project: UnityProject) =>
    run(project.id, async () => {
      const sourcePath = await chooseProjectThumbnail();
      if (!sourcePath) return;
      apply(await api.setUnityProjectThumbnail(project.id, sourcePath));
      notify(`${project.name} のサムネイルを設定しました`);
    });

  const clearThumbnail = (project: UnityProject) =>
    run(project.id, async () => {
      apply(await api.clearUnityProjectThumbnail(project.id));
      notify(`${project.name} のサムネイルを外しました`);
    });

  const installBridge = async (project: UnityProject) => {
    if (project.bridgeNeedsRepair) {
      return run(project.id, () => repairUnityBridge(project, apply, notify));
    }
    if (
      !(await confirmAction(
        `「${project.name}」の Packages/manifest.json に ${productName} の Unity エディタ拡張を追加します。続けますか？`,
      ))
    ) {
      return;
    }
    await run(project.id, async () => {
      apply(await api.installUnityBridgeToProject(project.id));
      notify(`${project.name} に Unity エディタ拡張を追加しました。Unity を開くと「Tools > ${unityProductName()}」が使えます`);
    });
  };

  const removeProject = async (project: UnityProject) => {
    if (
      !(await confirmAction(
        `「${project.name}」を一覧から消しますか？アバターの紐づけやサムネイルも外れます（プロジェクトのフォルダ自体は消えません）。`,
      ))
    ) {
      return;
    }
    await run(project.id, async () => {
      apply(await api.removeUnityProject(project.id));
      notify(`${project.name} を一覧から消しました`);
    });
  };

  const rescanProject = (project: UnityProject) =>
    run(project.id, async () => {
      await api.scanUnityProject(project.id, true);
      notify(`${project.name} の導入済みアセットを再スキャンしました`);
    });

  const linkAvatar = async (project: UnityProject, avatarId: string, linked: boolean) => {
    const avatarName =
      project.avatars.find((item) => item.id === avatarId)?.name ??
      avatarsById.get(avatarId)?.displayName ??
      avatarId;
    await run(project.id, async () => {
      apply(await api.linkUnityProjectAvatar(project.id, avatarId, linked));
      if (!linked) {
        notify(`${project.name} から ${avatarName} の紐づけを外しました`, () => {
          void run(project.id, async () => {
            apply(await api.linkUnityProjectAvatar(project.id, avatarId, true));
            notify(`${project.name} と ${avatarName} の紐づけを元に戻しました`);
          });
        });
      }
    });
  };

  return (
    <section className="projects-page">
      <div className="page-head">
        <div>
          <h1>プロジェクト</h1>
        </div>
        <div className="button-row">
          <button className="button secondary" type="button" onClick={reload} disabled={loading}>
            再読み込み
          </button>
          <button className="button secondary" type="button" onClick={() => void addProject()} disabled={busy === "add"}>
            フォルダを選んで追加
          </button>
        </div>
      </div>

      {error && !list && (
        <div className="empty" role="alert">
          <p>プロジェクトを読み込めませんでした。{error}</p>
          <div className="row-actions">
            <button className="button secondary" type="button" onClick={reload} disabled={loading}>
              もう一度読み込む
            </button>
            <button className="button secondary" type="button" onClick={() => void addProject()} disabled={busy === "add"}>
              フォルダを選んで追加
            </button>
          </div>
        </div>
      )}
      {error && list && (
        <div className="note note-strong" role="alert">
          <p>{error}</p>
          <div className="row-actions">
            <button className="button secondary" type="button" onClick={reload} disabled={loading}>
              もう一度読み込む
            </button>
          </div>
        </div>
      )}
      {bgSync && (
        <div className="project-bg-sync" role="status">
          <span className="meta">{bgSync.message}</span>
          <ProgressTrack current={bgSync.current} total={bgSync.total} label={bgSync.message} state={bgSync.state} />
        </div>
      )}
      {showBridgeBanner && (
        <details className="projects-bridge-options">
          <summary>Unity エディタ拡張を管理 <span className="label-detail">未導入 {uninstalledBridge.length} 件</span></summary>
          <UnityBridgePrompt
            scope="list"
            projects={uninstalledBridge}
            installedCount={installedBridgeCount}
            onInstalled={apply}
            onDismiss={dismissBridgeHint}
          />
        </details>
      )}
      {list && !list.alcomFound && (
        <div className="empty">
          <p>ALCOM か VCC のプロジェクトが見つかりません。ALCOM を使っていないときは、「フォルダを選んで追加」でプロジェクトを追加できます。</p>
          <p className="meta">読み込み元: {list.alcomPath || "（不明）"}</p>
          <div className="row-actions">
            <button
              className={list.projects.length === 0 ? "button primary" : "button secondary"}
              type="button"
              onClick={() => void addProject()}
              disabled={busy === "add"}
            >
              フォルダを選んで追加
            </button>
            <button className="button secondary" type="button" onClick={reload} disabled={loading}>
              再読み込み
            </button>
          </div>
        </div>
      )}

      {list && list.projects.length > 0 && (
        <div className="projects-controls">
          <div className="projects-controls-top">
            <nav className="tabs projects-kind-tabs" aria-label="プロジェクトの種類">
              {(
                [
                  ["all", "すべて", kindCounts.all],
                  ["avatar", "アバター", kindCounts.avatar],
                  ["world", "ワールド", kindCounts.world],
                ] as const
              ).map(([key, label, count]) => (
                <button
                  key={key}
                  type="button"
                  className={kind === key ? "tab active" : "tab"}
                  aria-current={kind === key ? "true" : undefined}
                  onClick={() => setKind(key)}
                >
                  {label}
                  <span className="tab-count">{count}</span>
                </button>
              ))}
            </nav>
            <div className="projects-view-controls">
              <div className="segment-control" role="group" aria-label="表示のまとめ方">
                <button
                  type="button"
                  className="segment-button"
                  aria-pressed={groupMode === "recent"}
                  onClick={() => setGroupMode("recent")}
                >
                  更新順
                </button>
                <button
                  type="button"
                  className="segment-button"
                  aria-pressed={groupMode === "avatar"}
                  onClick={() => setGroupMode("avatar")}
                >
                  アバター別
                </button>
              </div>
              <div className="segment-control" role="group" aria-label="表示形式">
                <button
                  type="button"
                  className="segment-button"
                  aria-pressed={viewMode === "list"}
                  onClick={() => changeViewMode("list")}
                >
                  <ListViewIcon />
                  リスト
                </button>
                <button
                  type="button"
                  className="segment-button"
                  aria-pressed={viewMode === "card"}
                  onClick={() => changeViewMode("card")}
                >
                  <CardViewIcon />
                  カード
                </button>
              </div>
            </div>
          </div>

          <div className="toolbar projects-toolbar">
            <input
              className="search"
              type="search"
              value={query}
              placeholder="プロジェクト名・アバターで絞り込む"
              aria-label="プロジェクトを絞り込む"
              onChange={(event) => setQuery(event.target.value)}
            />
            {hiddenCount > 0 && (
              <label className="switch-label">
                <input type="checkbox" role="switch" checked={showHidden} onChange={(event) => setShowHidden(event.target.checked)} />
                隠したものも表示 <span className="label-detail">{hiddenCount}</span>
              </label>
            )}
          </div>
        </div>
      )}

      {loading && !list && <p className="meta">プロジェクトを読んでいます…</p>}
      {list && list.alcomFound && list.projects.length === 0 && (
        <div className="empty">
          <p>ALCOM にプロジェクトがありません。ALCOM でプロジェクトを作るか、「フォルダを選んで追加」で追加してください。</p>
          <div className="row-actions">
            <button className="button primary" type="button" onClick={() => void addProject()} disabled={busy === "add"}>
              フォルダを選んで追加
            </button>
            <button className="button secondary" type="button" onClick={reload} disabled={loading}>
              再読み込み
            </button>
          </div>
        </div>
      )}
      {list && list.projects.length > 0 && projects.length === 0 && (
        <div className="empty">
          <p>当てはまるプロジェクトはありません。</p>
          <div className="row-actions">
            {(query !== "" || kind !== "all") && (
              <button
                className="button secondary"
                type="button"
                onClick={() => {
                  setQuery("");
                  setKind("all");
                }}
              >
                絞り込みを解除
              </button>
            )}
            {hiddenCount > 0 && !showHidden && (
              <button className="button secondary" type="button" onClick={() => setShowHidden(true)}>
                隠したものも表示 <span className="label-detail">{hiddenCount}</span>
              </button>
            )}
          </div>
        </div>
      )}

      <div className="project-groups">
        {groups.map((group) => (
          <div className="project-group" key={group.key}>
            {group.title && (
              <h2 className="project-group-title">
                {group.title}
                <span className="count">{group.items.length}</span>
              </h2>
            )}
            <ul className={viewMode === "card" ? "project-grid" : "project-list"}>
              {group.items.map((project) => (
                <ProjectEntry
                  key={project.id}
                  project={project}
                  viewMode={viewMode}
                  avatars={allAvatars}
                  avatarsById={avatarsById}
                  localHistoryEnabled={localHistoryEnabled}
                  historyTracked={trackedByPath.get(normalizeHistoryPathKey(project.path)) ?? null}
                  busy={busy === project.id}
                  opening={opening === project.id}
                  menuOpen={openMenuId === project.id}
                  onToggleMenu={() => setOpenMenuId((cur) => (cur === project.id ? null : project.id))}
                  onCloseMenu={() => setOpenMenuId(null)}
                  onOpen={() => void open(project)}
                  onInspect={() => (window.location.hash = projectDetailHref(project.id))}
                  onOpenAssets={() => (window.location.hash = projectDetailHref(project.id, "assets"))}
                  onOpenHistory={() => (window.location.hash = projectDetailHref(project.id, "history"))}
                  onRescan={() => void rescanProject(project)}
                  onCopyPath={() => copyWithFeedback(project.path, "プロジェクトのパスをコピーしました", notify, fail)}
                  onCopyName={() => copyWithFeedback(project.name, "プロジェクト名をコピーしました", notify, fail)}
                  onReveal={() => void revealInFolder(project.path).catch((err: unknown) => fail(errorText(err)))}
                  onHide={(hidden) => void run(project.id, async () => apply(await api.setUnityProjectHidden(project.id, hidden)))}
                  onRemove={() => void removeProject(project)}
                  onLink={(avatarId, linked) => void linkAvatar(project, avatarId, linked)}
                  onPickThumbnail={() => void pickThumbnail(project)}
                  onClearThumbnail={() => void clearThumbnail(project)}
                  onInstallBridge={() => void installBridge(project)}
                />
              ))}
            </ul>
          </div>
        ))}
      </div>
      {list?.alcomFound && <p className="meta projects-source">ALCOM / VCC の一覧（{list.alcomPath}）を読んでいます。</p>}
    </section>
  );
}

function ProjectEntry({
  project,
  viewMode,
  avatars,
  avatarsById,
  localHistoryEnabled,
  historyTracked,
  busy,
  opening,
  menuOpen,
  onToggleMenu,
  onCloseMenu,
  onOpen,
  onInspect,
  onOpenAssets,
  onOpenHistory,
  onRescan,
  onCopyPath,
  onCopyName,
  onReveal,
  onHide,
  onRemove,
  onLink,
  onPickThumbnail,
  onClearThumbnail,
  onInstallBridge,
}: {
  project: UnityProject;
  viewMode: ProjectViewMode;
  avatars: AvatarCard[];
  avatarsById: ReadonlyMap<string, AvatarCard>;
  localHistoryEnabled: boolean;
  historyTracked: TrackedProjectRecord | null;
  busy: boolean;
  opening: boolean;
  menuOpen: boolean;
  onToggleMenu: () => void;
  onCloseMenu: () => void;
  onOpen: () => void;
  onInspect: () => void;
  onOpenAssets: () => void;
  onOpenHistory: () => void;
  onRescan: () => void;
  onCopyPath: () => void;
  onCopyName: () => void;
  onReveal: () => void;
  onHide: (hidden: boolean) => void;
  onRemove: () => void;
  onLink: (avatarId: string, linked: boolean) => void;
  onPickThumbnail: () => void;
  onClearThumbnail: () => void;
  onInstallBridge: () => void;
}) {
  const contextMenu = useContextMenu();
  const [linkPickerOpen, setLinkPickerOpen] = useState(false);
  const [menuUp, setMenuUp] = useState(false);
  const menuWrapRef = useRef<HTMLDivElement | null>(null);
  const selectRef = useRef<HTMLSelectElement | null>(null);
  const note = projectStateNote(project);
  const linkedIds = new Set(project.avatars.map((avatar) => avatar.id));
  // ワールドのプロジェクトはアバターに結び付けない。ワールドの商品の「Unityで開く」で、結び付けなしに候補になる。
  const linkable = project.kind === "world" ? [] : avatars.filter((avatar) => !linkedIds.has(avatar.id));
  const ownedLinkable = linkable.filter((avatar) => avatar.owned);
  const unownedLinkable = linkable.filter((avatar) => !avatar.owned);
  const modified = modifiedLabel(project.modified);
  const thumb = resolveProjectThumb(project, avatarsById);
  const hasCustomThumb = Boolean(project.thumbnailPath);
  const canInspect = project.state === "ok";
  const canOpen = canOpenProject(project) && project.running !== "open";
  const canManageBridge = canInspect && (project.bridgeNeedsRepair || !hasUnityBridgePackage(project));
  const repairBadge = canInspect && project.bridgeNeedsRepair && (
    <span className="badge attention">Unity 拡張の参照切れ</span>
  );
  const historyBadge = localHistoryEnabled && historyTracked && (
    <span
      className={
        historyTracked.state === "needs_relink" || historyTracked.state === "initializing"
          ? "badge lhv-warn-label"
          : historyTracked.state === "active"
            ? "badge new-file"
            : "badge"
      }
    >
      履歴 {trackingStateLabel(historyTracked.state)}
    </span>
  );

  const buildContextMenu = (): ContextMenuEntry[] => [
    canInspect && {
      label: "詳細を開く（中身を見る）",
      restoreFocus: false,
      onSelect: onInspect,
    },
    canInspect && {
      label: "導入済みアセットを見る",
      restoreFocus: false,
      onSelect: onOpenAssets,
    },
    canInspect && localHistoryEnabled && {
      label: "改変履歴を開く",
      restoreFocus: false,
      onSelect: onOpenHistory,
    },
    canOpen && {
      label: "Unityで開く",
      disabled: opening,
      onSelect: onOpen,
    },
    project.state !== "missing" && {
      label: "フォルダを表示",
      onSelect: onReveal,
    },
    { kind: "separator" },
    canInspect && {
      label: "導入済みアセットを再スキャン",
      disabled: busy,
      onSelect: onRescan,
    },
    {
      label: "サムネイルを設定…",
      disabled: busy,
      restoreFocus: false,
      onSelect: onPickThumbnail,
    },
    hasCustomThumb && {
      label: "サムネイルを外す",
      disabled: busy,
      onSelect: onClearThumbnail,
    },
    canManageBridge && {
      label: project.bridgeNeedsRepair ? "Unity 拡張の参照を修復" : "Unity エディタ拡張を追加",
      disabled: busy,
      restoreFocus: false,
      onSelect: onInstallBridge,
    },
    {
      label: "パスをコピー",
      onSelect: onCopyPath,
    },
    {
      label: "プロジェクト名をコピー",
      onSelect: onCopyName,
    },
    { kind: "separator" },
    project.source === "alcom"
      ? {
          label: project.hidden ? "一覧に戻す" : "一覧から隠す",
          disabled: busy,
          onSelect: () => onHide(!project.hidden),
        }
      : {
          label: "一覧から消す",
          danger: true,
          disabled: busy,
          restoreFocus: false,
          onSelect: onRemove,
        },
  ];

  const baseMenuProps = contextMenuProps(contextMenu, buildContextMenu, {
    label: `${project.name} の操作`,
  });
  const entryMenuProps = {
    onContextMenu: (event: ReactMouseEvent<HTMLElement>) => {
      if (menuOpen) onCloseMenu();
      baseMenuProps.onContextMenu(event);
    },
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
      if (menuOpen && (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))) {
        onCloseMenu();
      }
      baseMenuProps.onKeyDown(event);
    },
  };

  useEffect(() => {
    if (!menuOpen) setLinkPickerOpen(false);
  }, [menuOpen]);

  useLayoutEffect(() => {
    if (!menuOpen || !menuWrapRef.current) return;
    setMenuUp(popoverOpensUp(menuWrapRef.current.getBoundingClientRect(), window.innerHeight, 260));
  }, [menuOpen]);

  useEffect(() => {
    if (linkPickerOpen) selectRef.current?.focus();
  }, [linkPickerOpen]);

  const metaParts = [
    viewMode === "list" && project.state === "ok" ? PROJECT_KIND_LABEL[project.kind] : null,
    viewMode === "list" && project.version ? `Unity ${project.version}` : null,
    modified ? `更新 ${modified}` : null,
    note && note !== "開いています" ? note : null,
  ].filter(Boolean);

  const actionMenu = (
    <div className="project-menu-wrap" ref={menuWrapRef} onClick={(event) => event.stopPropagation()}>
      {canInspect && localHistoryEnabled && historyTracked && (
        <a
          className="button secondary project-history-link"
          href={projectDetailHref(project.id, "history")}
          aria-label={`${project.name} の改変履歴を開く`}
          title="改変履歴を開く"
        >
          履歴
        </a>
      )}
      {canInspect && (
        <a className="button secondary project-installed-link" href={projectDetailHref(project.id, "assets")}
          aria-label={`${project.name} の導入済みアセットを確認`} title="導入済みアセットを確認">
          導入済みアセット
          {project.installedCount != null && <span className="tab-count">{project.installedCount}</span>}
        </a>
      )}
      <button
        className="button secondary project-open-btn"
        type="button"
        disabled={!canOpenProject(project) || opening}
        onClick={onOpen}
      >
        {project.running === "open" ? "開いています" : "開く"}
      </button>
      <button
        className="button project-more-btn"
        type="button"
        aria-label={`${project.name} の操作`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={onToggleMenu}
      >
        ⋯
      </button>
      {menuOpen && (
        <div className={menuUp ? "account-popover project-popover up" : "account-popover project-popover"} role="menu">
          {canInspect && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onCloseMenu();
                onInspect();
              }}
            >
              中身を見る
            </button>
          )}
          {canInspect && localHistoryEnabled && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onCloseMenu();
                onOpenHistory();
              }}
            >
              改変履歴を開く
            </button>
          )}
          {linkable.length > 0 &&
            (linkPickerOpen ? (
              <div className="project-menu-select-wrap">
                <select
                  ref={selectRef}
                  className="project-avatar-add"
                  aria-label={`${project.name} にアバターを紐づける`}
                  value=""
                  disabled={busy}
                  onChange={(event) => {
                    if (event.target.value) {
                      onLink(event.target.value, true);
                      onCloseMenu();
                    }
                  }}
                >
                  <option value="">アバターを選ぶ…</option>
                  {ownedLinkable.length > 0 && (
                    <optgroup label="所持アバター">
                      {ownedLinkable.map((avatar) => (
                        <option key={avatar.id} value={avatar.id}>
                          {avatar.displayName}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {unownedLinkable.length > 0 && (
                    <optgroup label="未所持アバター">
                      {unownedLinkable.map((avatar) => (
                        <option key={avatar.id} value={avatar.id}>
                          {avatar.displayName}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </div>
            ) : (
              <button type="button" role="menuitem" disabled={busy} onClick={() => setLinkPickerOpen(true)}>
                {project.avatars.length === 0 ? "アバターを紐づける…" : "アバターを追加…"}
              </button>
            ))}
          <button
            type="button"
            role="menuitem"
            disabled={busy}
            onClick={() => {
              onCloseMenu();
              onPickThumbnail();
            }}
          >
            サムネイルを設定…
          </button>
          {hasCustomThumb && (
            <button
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                onCloseMenu();
                onClearThumbnail();
              }}
            >
              サムネイルを外す
            </button>
          )}
          {canInspect && (project.bridgeNeedsRepair || !hasUnityBridgePackage(project)) && (
            <button
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                onCloseMenu();
                onInstallBridge();
              }}
            >
              {project.bridgeNeedsRepair ? "Unity 拡張の参照を修復" : "Unity エディタ拡張を追加"}
            </button>
          )}
          <div className="project-menu-sep" role="separator" />
          <button
            type="button"
            role="menuitem"
            disabled={project.state === "missing"}
            onClick={() => {
              onCloseMenu();
              onReveal();
            }}
          >
            フォルダを表示
          </button>
          {project.source === "alcom" ? (
            <button
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                onCloseMenu();
                onHide(!project.hidden);
              }}
            >
              {project.hidden ? "一覧に戻す" : "一覧から隠す"}
            </button>
          ) : (
            <button
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                onCloseMenu();
                onRemove();
              }}
            >
              一覧から消す
            </button>
          )}
        </div>
      )}
    </div>
  );

  const avatarChips = project.avatars.length > 0 && (
    <div className="project-avatars" onClick={(event) => event.stopPropagation()}>
      {project.avatars.map((avatar) => (
        <span className="chip project-avatar" key={avatar.id}>
          <a href={`#/avatar/${encodeURIComponent(avatar.id)}`}>{avatar.name}</a>
          <button
            className="chip-remove"
            type="button"
            aria-label={`${avatar.name} の紐づけを外す`}
            title="紐づけを外す"
            disabled={busy}
            onClick={() => onLink(avatar.id, false)}
          >
            ×
          </button>
        </span>
      ))}
    </div>
  );

  const thumbContent = thumb.src ? (
    <img className="project-thumb-img" src={thumb.src} alt="" loading="lazy" />
  ) : (
    <span className="project-thumb-placeholder" aria-hidden="true">
      <ProjectPlaceholderIcon kind={project.kind} />
    </span>
  );

  if (viewMode === "card") {
    return (
      <li
        className={[
          "project-card",
          project.hidden ? "hidden-project" : "",
          menuOpen ? "menu-open" : "",
          canInspect ? "clickable" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        onClick={canInspect ? onInspect : undefined}
        {...entryMenuProps}
      >
        <div className="project-card-media">
          {thumbContent}
          {project.running === "open" && (
            <span className="project-card-open-badge">
              <span className="project-open-dot" aria-hidden="true" />
              開いています
            </span>
          )}
          <span className="project-thumb-source" aria-hidden="true">
            {thumb.label}
          </span>
        </div>
        <div className="project-card-body">
          <div className="project-card-head">
            <strong className="project-name" title={project.path}>
              {project.name}
            </strong>
            {project.state === "ok" && <span className="badge">{PROJECT_KIND_LABEL[project.kind]}</span>}
          </div>
          <p className="meta project-meta">{metaParts.join("・")}</p>
          {(project.source !== "alcom" || project.hidden || repairBadge || historyBadge) && (
            <div className="project-flags">
              {historyBadge}
              {repairBadge}
              {project.source !== "alcom" && (
                <span className="badge">{project.source === "manual" ? "手動追加" : "ALCOM の一覧に無し"}</span>
              )}
              {project.hidden && <span className="badge">隠しています</span>}
            </div>
          )}
          {avatarChips}
          {project.version && <span className="meta project-version-label">Unity {project.version}</span>}
          <div className="project-card-foot">
            {actionMenu}
          </div>
        </div>
      </li>
    );
  }

  return (
    <li
      className={[
        "project-row",
        project.hidden ? "hidden-project" : "",
        menuOpen ? "menu-open" : "",
        canInspect ? "clickable" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      onClick={canInspect ? onInspect : undefined}
      {...entryMenuProps}
    >
      <div className="project-row-thumb" title={thumb.label}>
        {thumbContent}
      </div>
      <div className="project-main">
        <div className="project-title">
          <strong className="project-name" title={project.path}>
            {project.name}
          </strong>
          {project.running === "open" && (
            <span className="project-open-inline">
              <span className="project-open-dot" aria-hidden="true" />
              開いています
            </span>
          )}
          {project.source !== "alcom" && (
            <span className="badge">{project.source === "manual" ? "手動追加" : "ALCOM の一覧に無し"}</span>
          )}
          {project.hidden && <span className="badge">隠しています</span>}
          {historyBadge}
          {repairBadge}
          {avatarChips}
        </div>
        <p className="meta project-meta">{metaParts.join("・")}</p>
      </div>
      <div className="project-actions">{actionMenu}</div>
    </li>
  );
}

function ListViewIcon() {
  return (
    <svg className="project-seg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <path d="M2.5 4h11M2.5 8h11M2.5 12h11" strokeLinecap="round" />
    </svg>
  );
}

function CardViewIcon() {
  return (
    <svg className="project-seg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <rect x="2" y="2" width="5" height="5" rx="1" />
      <rect x="9" y="2" width="5" height="5" rx="1" />
      <rect x="2" y="9" width="5" height="5" rx="1" />
      <rect x="9" y="9" width="5" height="5" rx="1" />
    </svg>
  );
}

function ProjectPlaceholderIcon({ kind }: { kind: UnityProject["kind"] }) {
  if (kind === "world") {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
        <circle cx="12" cy="12" r="9" />
        <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
      <path d="M12 10.5l3 1.7v3.4l-3 1.7-3-1.7v-3.4l3-1.7z" />
    </svg>
  );
}
