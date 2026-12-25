import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, chooseProjectThumbnail, listenLocalHistoryChanged, onUnityIndexChanged, openBoothLink, revealInFolder } from "../api";
import { useShell } from "../App";
import { jumpToAppLocation } from "../appSearchJump";
import { useAssetSets } from "../assetSets";
import { copyWithFeedback } from "../clipboard";
import { contextMenuProps, useContextMenu, type ContextMenuEntry } from "../components/ContextMenu";
import { ProjectAvatars } from "../components/ProjectAvatars";
import { HistoryRegistryError } from "../components/HistoryRegistryError";
import { LocalHistoryTimeline } from "../components/LocalHistoryTimeline";
import { SettingsLink } from "../components/SettingsLink";
import {
  normalizeHistoryPathKey,
  type ImportLedgerEntry,
  type TrackedProjectRecord,
} from "../localHistory";
import { useRightPanelPreviewOptional } from "../components/RightPanel";
import { UnityBridgePrompt, useOpenUnityProject, useUnityProjects } from "../components/UnityProjects";
import { mediaSrc } from "../media";
import { readBridgeHintDismissed, writeBridgeHintDismissed } from "../projectAvatars";
import { useRemoteProductProbe } from "../remoteProductProbe";
import { matchesSearch } from "../searchUtils";
import { GENRE_LABEL } from "../types";
import type { AvatarCard, ItemView, ProjectContents, ProjectProduct } from "../types";
import { errorText } from "../ui";
import { ItemCard } from "./AvatarDetailPage";
import {
  PROJECT_KIND_LABEL,
  UNITY_BRIDGE_PACKAGE,
  VERDICT_LABEL,
  backgroundSyncProgress,
  bodySuggestions,
  canOpenProject,
  hasUnityBridgePackage,
  needsScan,
  projectProductHref,
  projectDetailHref,
  projectAvatarHref,
  type ProjectView,
  projectSections,
  projectStateNote,
  resolveProjectThumb,
  scannedLabel,
  versionLines,
  vpmPackageLabel,
} from "../unityProjects";
import "../projectDetail.css";

/** 「まだ入っていない対応アセット」を一度に出す件数。 */
const SUGGESTION_PAGE = 30;

/** プロジェクトの詳細（docs/unity-projects.md の段階 2）。入っている商品を GUID の一致で見せる。読むだけ。 */
export function ProjectDetailPage({ id, view, avatarKey: selectedAvatarKey }: { id: string; view?: ProjectView; avatarKey?: string }) {
  const { fail, notify, progressBoard } = useShell();
  const openSavedAvatars = useAssetSets()?.openSavedAvatars;
  const { list, apply } = useUnityProjects();
  const bgSync = backgroundSyncProgress(progressBoard);
  const { open, opening } = useOpenUnityProject();
  const project = list?.projects.find((item) => item.id === id) ?? null;
  const hasAvatars = project?.state === "ok" && project.kind !== "world";
  const viewingAvatar = hasAvatars && !view && !!selectedAvatarKey;
  const showAssets = view === "assets" || (!view && !!project && !hasAvatars);
  const [contents, setContents] = useState<ProjectContents | null>(null);
  const [allAvatars, setAllAvatars] = useState<AvatarCard[]>([]);
  const [avatarsById, setAvatarsById] = useState<Map<string, AvatarCard>>(new Map());
  const [linkBusy, setLinkBusy] = useState(false);
  const [thumbBusy, setThumbBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bridgeHintDismissed, setBridgeHintDismissed] = useState(() => readBridgeHintDismissed(id));
  const [localHistoryEnabled, setLocalHistoryEnabled] = useState(false);
  const [historyTracked, setHistoryTracked] = useState<TrackedProjectRecord | null>(null);
  const [historyUnresolvedImports, setHistoryUnresolvedImports] = useState<ImportLedgerEntry[]>([]);
  const autoScanned = useRef<string | null>(null);

  const [historyError, setHistoryError] = useState<string | null>(null);
  const historyRequest = useRef(0);
  const loadHistoryForProject = useCallback(async (projectPath: string) => {
    const request = ++historyRequest.current;
    setHistoryError(null);
    try {
      const st = await api.localHistoryStatus();
      if (request !== historyRequest.current) return;
      if (!st.supported || !st.enabled) {
        setLocalHistoryEnabled(false);
        setHistoryTracked(null);
        setHistoryUnresolvedImports([]);
        return;
      }
      const trackedReply = await api.localHistoryTrackedProjects();
      if (request !== historyRequest.current) return;
      const targetKey = normalizeHistoryPathKey(projectPath);
      const trackedRec = trackedReply.projects.find((p) => normalizeHistoryPathKey(p.projectPath) === targetKey) ?? null;
      // For untracked projects the initial preview resolves the old store on demand.
      setLocalHistoryEnabled(true);
      setHistoryTracked(trackedRec);
      setHistoryUnresolvedImports(
        trackedReply.unresolvedImports.filter(
          (e) =>
            (trackedRec && e.trackingId === trackedRec.trackingId) ||
            normalizeHistoryPathKey(e.projectPath) === targetKey,
        ),
      );
    } catch (err) {
      if (request !== historyRequest.current) return;
      setHistoryError(errorText(err));
      setLocalHistoryEnabled(false);
      setHistoryTracked(null);
      setHistoryUnresolvedImports([]);
    }
  }, []);

  const historyPath = project?.path;
  useEffect(() => {
    setLocalHistoryEnabled(false);
    if (!historyPath) return;
    void loadHistoryForProject(historyPath);
    let alive = true;
    const stop = listenLocalHistoryChanged(() => { if (alive) void loadHistoryForProject(historyPath); });
    return () => {
      alive = false;
      ++historyRequest.current;
      void stop.then((unlisten) => unlisten());
    };
  }, [historyPath, loadHistoryForProject]);

  useEffect(() => {
    setBridgeHintDismissed(readBridgeHintDismissed(id));
  }, [id]);

  const dismissBridgeHint = () => {
    setBridgeHintDismissed(true);
    writeBridgeHintDismissed(id, true);
  };

  const reopenBridgeHint = () => {
    setBridgeHintDismissed(false);
    writeBridgeHintDismissed(id, false);
  };

  useEffect(() => {
    let live = true;
    api.avatars().then(
      (cards) => {
        if (live) {
          setAllAvatars(cards);
          setAvatarsById(new Map(cards.map((card) => [card.id, card])));
        }
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);

  // いま表示しているプロジェクト。調べている間に別のプロジェクトへ移ったら、遅れて届いた結果を捨てる。
  const shown = useRef(id);
  shown.current = id;

  const scan = useCallback(async (force = true) => {
    setScanning(true);
    setError(null);
    try {
      const value = await api.scanUnityProject(id, force);
      if (shown.current === id) setContents(value);
    } catch (err) {
      if (shown.current === id) setError(errorText(err));
    } finally {
      if (shown.current === id) setScanning(false);
    }
  }, [id]);

  useEffect(() => {
    let cancelled = false;
    setContents(null);
    setError(null);
    setScanning(false);
    const load = () =>
      api.unityProjectContents(id).then(
        (value) => {
          if (!cancelled) setContents(value);
        },
        (err: unknown) => {
          if (!cancelled) fail(errorText(err));
        },
      );
    void load();
    // ライブラリの索引が変わった（裏でファイルを読んだ）ら、結果を読み直す。調べ直しはしない。
    const stop = onUnityIndexChanged(() => {
      if (!cancelled) void load();
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [id, fail]);

  // 結果が無いか古ければ、開いたときに 1 回だけ優先して調べる（直前に裏の照合が終わっていれば再走査しない）。
  useEffect(() => {
    if (!contents || !project || project.state !== "ok" || autoScanned.current === id) return;
    if (needsScan(contents)) {
      autoScanned.current = id;
      void scan(false);
    }
  }, [contents, project, id, scan]);

  const sections = useMemo(() => (contents ? projectSections(contents) : null), [contents]);
  const bodies = useMemo(() => bodySuggestions(contents, project), [contents, project]);
  const [installedQuery, setInstalledQuery] = useState("");
  const [suggestionsQuery, setSuggestionsQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const rightPanel = useRightPanelPreviewOptional();
  const previewOpen = rightPanel?.previewActive ?? false;
  const publishPreview = rightPanel?.publishPreview;

  useEffect(() => {
    setInstalledQuery("");
    setSuggestionsQuery("");
    setSelectedId(null);
  }, [id]);

  // 結び付けたアバターに対応していて、入っていないと分かった商品。結果が変わるたびに読み直す。
  const [suggestions, setSuggestions] = useState<ItemView[]>([]);
  const [shownSuggestions, setShownSuggestions] = useState(SUGGESTION_PAGE);
  const filteredInstalled = useMemo(() => {
    const items = sections?.installed ?? [];
    if (!installedQuery.trim()) return items;
    return items.filter((product) =>
      matchesSearch(
        [product.title, product.boothId, ...product.packages.map((pkg) => pkg.name)].join("\n"),
        installedQuery,
      ),
    );
  }, [sections, installedQuery]);
  const filteredSuggestions = useMemo(() => {
    if (!suggestionsQuery.trim()) return suggestions;
    return suggestions.filter((item) =>
      matchesSearch(
        [item.title, item.shop, item.boothId, item.genre ? (GENRE_LABEL[item.genre] ?? item.genre) : ""].join("\n"),
        suggestionsQuery,
      ),
    );
  }, [suggestions, suggestionsQuery]);
  // 見せている分だけ、リモートにあるファイルを確かめる（アバター詳細と同じ）。
  const shownSuggestionItems = useMemo(
    () => showAssets ? filteredSuggestions.slice(0, shownSuggestions) : [],
    [showAssets, filteredSuggestions, shownSuggestions],
  );
  const suggestionProbe = useRemoteProductProbe(shownSuggestionItems);
  const probedSuggestions = useMemo(
    () => new Map(suggestionProbe.items.map((item) => [item.boothId, item])),
    [suggestionProbe.items],
  );
  const selectedSuggestion = selectedId
    ? probedSuggestions.get(selectedId) ?? suggestions.find((item) => item.boothId === selectedId) ?? null
    : null;
  const clearSelection = useCallback(() => setSelectedId(null), []);
  const publishedSuggestion = showAssets && previewOpen ? selectedSuggestion : null;
  useEffect(() => {
    publishPreview?.({ item: publishedSuggestion, clear: clearSelection });
  }, [publishPreview, publishedSuggestion, clearSelection]);
  useEffect(() => () => publishPreview?.(null), [publishPreview]);
  const avatarKey = project?.avatars.map((avatar) => avatar.id).join(",") ?? "";
  useEffect(() => {
    setSuggestions([]);
    setShownSuggestions(SUGGESTION_PAGE);
    if (!showAssets || !contents || contents.scannedAt == null || contents.stale || !avatarKey) return;
    let cancelled = false;
    api.unityProjectSuggestions(id).then(
      (value) => {
        if (!cancelled) setSuggestions(value.items);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [id, contents, avatarKey, showAssets]);

  const setAvatarLink = async (avatarId: string, linked: boolean) => {
    const avatarName = project?.avatars.find((avatar) => avatar.id === avatarId)?.name;
    setLinkBusy(true);
    try {
      apply(await api.linkUnityProjectAvatar(id, avatarId, linked));
      if (!linked && avatarName) {
        notify(`${avatarName} の紐づけを外しました`, {
          label: "元に戻す",
          run: async () => {
            try {
              apply(await api.linkUnityProjectAvatar(id, avatarId, true));
            } catch (err) {
              fail(errorText(err));
            }
          },
        });
      }
    } catch (err) {
      fail(errorText(err));
    } finally {
      setLinkBusy(false);
    }
  };
  const linkBody = (avatarId: string) => setAvatarLink(avatarId, true);

  const pickThumbnail = async () => {
    if (!project) return;
    setThumbBusy(true);
    try {
      const sourcePath = await chooseProjectThumbnail();
      if (!sourcePath) return;
      apply(await api.setUnityProjectThumbnail(project.id, sourcePath));
      notify(`${project.name} のサムネイルを設定しました`);
    } catch (err) {
      fail(errorText(err));
    } finally {
      setThumbBusy(false);
    }
  };

  const clearThumbnail = async () => {
    if (!project) return;
    setThumbBusy(true);
    try {
      apply(await api.clearUnityProjectThumbnail(project.id));
      notify(`${project.name} のサムネイルを外しました`);
    } catch (err) {
      fail(errorText(err));
    } finally {
      setThumbBusy(false);
    }
  };

  if (list && !project) {
    return (
      <section>
        <p className="back-link-row"><a className="button back-link" href="#/projects">プロジェクト一覧へ戻る</a></p>
        <div className="empty"><p>プロジェクトが見つかりません。一覧から隠したか、ALCOM の一覧から消えた可能性があります。</p></div>
      </section>
    );
  }
  const installedCount = contents
    ? contents.scannedAt != null && !contents.stale ? sections?.installed.length : undefined
    : project?.installedCount;
  const note = project ? projectStateNote(project) : null;
  const thumb = project ? resolveProjectThumb(project, avatarsById) : null;
  const linkedAvatarIds = new Set(project?.avatars.map((avatar) => avatar.id) ?? []);
  const linkableAvatars =
    project && project.kind !== "world" ? allAvatars.filter((avatar) => !linkedAvatarIds.has(avatar.id)) : [];
  const ownedLinkable = linkableAvatars.filter((avatar) => avatar.owned);
  const unownedLinkable = linkableAvatars.filter((avatar) => !avatar.owned);

  return (
    <section className="project-detail">
      {!viewingAvatar && (
        <>
          <p className="back-link-row"><a className="button back-link" href="#/projects">プロジェクト一覧へ戻る</a></p>
          <div className="page-head">
            <div className="project-detail-head-main">
              {project && (
                <div className="project-detail-thumb" title={thumb?.label}>
                  {thumb?.src ? (
                    <img className="project-thumb-img" src={thumb.src} alt="" />
                  ) : (
                    <span className="project-thumb-placeholder" aria-hidden="true">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                        {project.kind === "world" ? (
                          <>
                            <circle cx="12" cy="12" r="9" />
                            <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
                          </>
                        ) : (
                          <>
                            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
                            <path d="M12 10.5l3 1.7v3.4l-3 1.7-3-1.7v-3.4l3-1.7z" />
                          </>
                        )}
                      </svg>
                    </span>
                  )}
                </div>
              )}
              <div>
                <h1>{project?.name ?? "プロジェクト"}</h1>
                {project && (
                  <p>
                    {[PROJECT_KIND_LABEL[project.kind], project.version && `Unity ${project.version}`, note].filter(Boolean).join("・")}
                  </p>
                )}
              </div>
            </div>
            {project && (
              <div className="button-row">
                <button className="button primary" type="button" disabled={!canOpenProject(project) || opening === project.id} onClick={() => void open(project)}>
                  {project.running === "open" ? "開いています" : "Unityで開く"}
                </button>
              </div>
            )}
          </div>
        </>
      )}

      {project && (
        <nav className="tabs project-detail-nav" aria-label="プロジェクトの内容">
          {viewingAvatar ? (
            <a className="button back-link project-roster-return" href={projectDetailHref(id)} title={project.name}>
              <span>{project.name}</span>の改変アバター一覧へ戻る
            </a>
          ) : hasAvatars && (
            <a href={projectDetailHref(id)} className={!view ? "tab active" : "tab"} aria-current={!view ? "page" : undefined}>
              改変アバター
            </a>
          )}
          <a href={projectDetailHref(id, "assets")} className={showAssets ? "tab active" : "tab"} aria-current={showAssets ? "page" : undefined}>
            導入済みアセット
            {installedCount != null && <span className="tab-count">{installedCount}</span>}
          </a>
          <a href={projectDetailHref(id, "manage")} className={view === "manage" ? "tab active" : "tab"} aria-current={view === "manage" ? "page" : undefined}>
            管理
            {project.bridgeNeedsRepair && <span className="warn-text">拡張の参照切れ</span>}
          </a>
          {localHistoryEnabled && (
            <a href={projectDetailHref(id, "history")} className={view === "history" ? "tab active" : "tab"} aria-current={view === "history" ? "page" : undefined}>
              改変履歴
              {(historyUnresolvedImports.length > 0 ||
                historyTracked?.state === "needs_relink" ||
                historyTracked?.state === "initializing" ||
                historyTracked?.backupRecoveryPending) && (
                <span className="warn-text">要確認</span>
              )}
            </a>
          )}
        </nav>
      )}
      {error && <p className="note note-strong">{error}</p>}
      {historyError && project && (
        <HistoryRegistryError message={historyError} reload={() => loadHistoryForProject(project.path)}
          onRepaired={(message) => notify(message, undefined, { persist: true })} />
      )}

      {project && view === "history" && localHistoryEnabled && (
        <LocalHistoryTimeline
          key={project.path}
          projectId={project.id}
          projectName={project.name}
          projectPath={project.path}
          storePath={historyTracked?.storePath ?? null}
          trackedRecord={historyTracked}
          unresolvedImports={historyUnresolvedImports}
          unityRunning={project.running === "open"}
          onStoresChanged={() => void loadHistoryForProject(project.path)}
        />
      )}

      {project && view === "history" && !localHistoryEnabled && !historyError && (
        <div className="project-sync-card">
          <p className="meta">改変履歴は現在オフです。設定の「Unity」→「改変履歴」から有効にできます。</p>
          <div className="row-actions">
            <SettingsLink section="settings-unity-local-history">改変履歴の設定を開く</SettingsLink>
          </div>
        </div>
      )}

      {project && view === "manage" && (
        <div className="project-management">
          <h2>プロジェクト</h2>
          <div className="button-row">
            <button
              className="button secondary"
              type="button"
              disabled={project.state === "missing"}
              onClick={() => void revealInFolder(project.path).catch((err: unknown) => fail(errorText(err)))}
            >
              フォルダを表示
            </button>
            <button className="button secondary" type="button" disabled={thumbBusy} onClick={() => void pickThumbnail()}>
              サムネイルを設定…
            </button>
            {project.thumbnailPath && (
              <button className="button secondary" type="button" disabled={thumbBusy} onClick={() => void clearThumbnail()}>
                サムネイルを外す
              </button>
            )}
          </div>
          {project.kind !== "world" && <h2>対象アバター</h2>}
          {project.kind !== "world" && (
            <div className="project-detail-avatars">
              {project.avatars.map((avatar) => (
                <span className="chip project-avatar" key={avatar.id}>
                  <a href={`#/avatar/${encodeURIComponent(avatar.id)}`}>{avatar.name}</a>
                  <button
                    className="chip-remove"
                    type="button"
                    aria-label={`${avatar.name} の紐づけを外す`}
                    title="紐づけを外す"
                    disabled={linkBusy}
                    onClick={() => void setAvatarLink(avatar.id, false)}
                  >
                    ×
                  </button>
                </span>
              ))}
              {linkableAvatars.length > 0 && (
                <select
                  className="project-avatar-add"
                  aria-label={`${project.name} にアバターを紐づける`}
                  value=""
                  disabled={linkBusy}
                  onChange={(event) => {
                    if (event.target.value) void setAvatarLink(event.target.value, true);
                  }}
                >
                  <option value="">
                    {project.avatars.length === 0 ? "アバターを紐づける…" : "ほかのアバターも紐づける…"}
                  </option>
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
              )}
            </div>
          )}
          {bodies.map((product) =>
            product.link?.avatarId ? (
              <p className="note project-body-suggestion" key={product.boothId}>
                <span>このプロジェクトに「{product.title}」が入っています。このアバターと紐づけると、アバター詳細から開けて、対応アセットに導入済みバッジも表示されます。</span>
                <button className="button secondary" type="button" onClick={() => void linkBody(product.link!.avatarId!)}>
                  紐づける
                </button>
              </p>
            ) : null,
          )}
          {openSavedAvatars && project.state === "ok" && project.kind !== "world" && (
            <div className="button-row">
              <button className="button secondary" type="button" onClick={() => openSavedAvatars(project)}
                title="保存済みのシーンや Prefab から選びます。Unity の起動や拡張は不要です。">
                アバターからセット作成
              </button>
            </div>
          )}
          {project.state === "ok" && (
            <>
              <h2>Unity エディタ拡張</h2>
              {hasUnityBridgePackage(project) && !project.bridgeNeedsRepair ? (
                project.packages.some((pkg) => pkg.name === UNITY_BRIDGE_PACKAGE) ? (
                  <>
                    <p className="meta">VPM で追加済みです。取り込み手順のバージョンが異なる場合は、Unity を閉じて ALCOM や VCC で拡張を更新してください。</p>
                    <button className="button secondary" type="button" onClick={() => jumpToAppLocation("#/settings", "settings-unity-bridge-alcom", "settings-unity-bridge")}>
                      Unity 拡張の更新手順を確認
                    </button>
                  </>
                ) : <p className="meta">このプロジェクトに追加済みです。</p>
              ) : bridgeHintDismissed ? (
                <button className="button secondary" type="button" onClick={reopenBridgeHint}>Unity 拡張の導入案内を表示</button>
              ) : (
                <UnityBridgePrompt scope="project" projects={[project]} onInstalled={apply} onDismiss={dismissBridgeHint} />
              )}
            </>
          )}
        </div>
      )}

      {hasAvatars && !view && (
        <ProjectAvatars
          key={project.id}
          project={project}
          contents={contents}
          avatarsById={avatarsById}
          selectedKey={selectedAvatarKey ?? null}
          onSelect={(key) => { window.location.hash = projectAvatarHref(id, key); }}
          onRescanProject={() => void scan(true)}
        />
      )}

      {showAssets && project && (
        <>
          <div className="project-detail-tools">
            {contents?.scannedAt != null && !contents.stale && !!sections?.installed.length && (
              <div className="toolbar project-section-filter">
                <input className="search" type="search" value={installedQuery} aria-label="導入済みアセットを絞り込む"
                  placeholder="商品名・ファイル名で絞り込む" onChange={(event) => setInstalledQuery(event.target.value)} />
                {installedQuery.trim() && <span className="meta">{filteredInstalled.length} / {sections.installed.length}</span>}
              </div>
            )}
            <p className="meta project-scan-note" role="status">
              {scanning
                ? "ライブラリの Unity パッケージと、このプロジェクトの Assets を照らし合わせています…"
                : contents
                  ? `${scannedLabel(contents.scannedAt)}${contents.stale ? "（再確認が必要です）" : ""}`
                  : "読み込んでいます…"}
            </p>
            <button className="button secondary" type="button" disabled={scanning || project.state !== "ok"} onClick={() => void scan(true)}>
              {scanning ? "スキャン中…" : "再スキャン"}
            </button>
          </div>
          {contents && contents.scannedAt != null && !contents.complete && !contents.stale && !scanning && (
            <p className="note note-strong">プロジェクトが大きいか、読めないファイルがあったため、途中までしかスキャンできませんでした。ここに無い商品も、入っていないとは限りません。</p>
          )}

          {contents?.scannedAt != null && contents.stale && !scanning && (
            <p className="note">
              {bgSync
                ? "バックグラウンドでプロジェクトを照合しています。終わると自動で更新されます。"
                : "前回のスキャン後にライブラリが変わったか、このプロジェクトに Unity パッケージを渡しました。バックグラウンドで順に再スキャンします（今すぐ確認するときは「再スキャン」を押してください）。"}
            </p>
          )}

          {/* 古い結果からは何も言わない（入っている・入っていないのどちらも）。調べ直すと出る。 */}
          {sections && contents?.scannedAt != null && !contents.stale && (
            <>
              <ProductSection
                title="導入済みアセット"
                hideHeading
                products={filteredInstalled}
                empty={
                  installedQuery.trim()
                    ? "条件に合う商品はありません。"
                    : "ライブラリの商品で、このプロジェクトに入っていると分かったものはありません。"
                }
              />
              {suggestions.length > 0 && (
                <details className="generic project-section project-suggestions">
                  <summary>まだ入っていない対応アセット <span className="label-detail">{suggestions.length}</span></summary>
                  <p className="meta">
                    紐づけたアバターに対応していて、このプロジェクトに入っていないと分かった商品です。ライブラリかリモートにファイルがあるので、「Unityで開く」で取り込めます（リモートにだけあるファイルもそのまま渡せます）。
                  </p>
                  <div className="toolbar project-section-filter">
                    <input
                      className="search"
                      type="search"
                      aria-label="まだ入っていない対応アセットを絞り込む"
                      placeholder="商品名・ショップ名で絞り込み"
                      value={suggestionsQuery}
                      onChange={(event) => {
                        setSuggestionsQuery(event.target.value);
                        setShownSuggestions(SUGGESTION_PAGE);
                      }}
                    />
                    {suggestionsQuery.trim() && (
                      <button className="button secondary" type="button" onClick={() => setSuggestionsQuery("")}>
                        条件を外す
                      </button>
                    )}
                  </div>
                  {filteredSuggestions.length === 0 ? (
                    <p className="meta">条件に合うアセットはありません。</p>
                  ) : (
                    shownSuggestionItems.map((item) => (
                      <ItemCard
                        key={item.boothId}
                        item={probedSuggestions.get(item.boothId) ?? item}
                        remoteProbeStatus={suggestionProbe.statusFor(item.boothId)}
                        onRetryRemoteProbe={() => suggestionProbe.retryProbe([item.boothId])}
                        selectable={previewOpen}
                        selected={previewOpen && item.boothId === selectedId}
                        onSelect={previewOpen ? () => setSelectedId(item.boothId) : undefined}
                      />
                    ))
                  )}
                  {filteredSuggestions.length > shownSuggestions && (
                    <button className="button secondary" type="button" onClick={() => setShownSuggestions((count) => count + SUGGESTION_PAGE)}>
                      さらに表示 <span className="label-detail">残り {filteredSuggestions.length - shownSuggestions} 件</span>
                    </button>
                  )}
                </details>
              )}
              {sections.partial.length > 0 && (
                <ProductSection
                  title="一部が入っています"
                  products={sections.partial}
                  lede="パッケージのファイルの一部だけが見つかりました。取り込んだあとに消したか、ほかの商品と同じファイルを使っている可能性があります。"
                />
              )}
              {sections.bundled.length > 0 && (
                <details className="generic project-section">
                  <summary>同梱されていた共通パッケージ <span className="label-detail">{sections.bundled.length}</span></summary>
                  <p className="meta">
                    商品の zip に入っていた lilToon などの共通パッケージです。同じものを ALCOM で入れているプロジェクトでは、取り込む必要はありません。
                  </p>
                  <ProductList products={sections.bundled} />
                </details>
              )}
              {sections.unknown.length > 0 && (
                <details className="generic project-section">
                  <summary>判定できない商品 <span className="label-detail">{sections.unknown.length}</span></summary>
                  <p className="meta">この商品だけのファイルが無いため（ほかの商品と同じファイルだけ、など）、入っているかを判定できません。</p>
                  <ProductList products={sections.unknown} />
                </details>
              )}
            </>
          )}

          {project && project.packages.length > 0 && (
            <details className="generic project-section project-vpm-packages">
              <summary>入っているパッケージ <span className="label-detail">{project.packages.length}</span></summary>
              <p className="meta">ALCOM で入れたパッケージです（vpm-manifest.json）。追加や更新は ALCOM で行ってください。</p>
              <ul className="project-packages">
                {project.packages.map((item) => (
                  <li key={item.name} className="meta">
                    {vpmPackageLabel(item.name, contents?.packageNames)}
                    {item.version && ` ${item.version}`}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </section>
  );
}

function ProductSection({
  title,
  products,
  hideHeading,
  empty,
  lede,
}: {
  title: string;
  products: ProjectProduct[];
  hideHeading?: boolean;
  empty?: string;
  lede?: string;
}) {
  return (
    <div className="project-section" aria-label={title}>
      {!hideHeading && <h2>{title}<span className="tab-count">{products.length}</span></h2>}
      {lede && <p className="meta">{lede}</p>}
      {products.length === 0 && empty ? <p className="meta">{empty}</p> : <ProductList products={products} />}
    </div>
  );
}

function ProductList({ products }: { products: ProjectProduct[] }) {
  const { notify, fail } = useShell();
  const contextMenu = useContextMenu();
  return (
    <ul className="project-products">
      {products.map((product) => {
        const href = projectProductHref(product);
        const src = mediaSrc(product.thumbnailPath, product.thumbnailUrl);
        const shown = product.packages.filter((item) => item.verdict !== "missing" || product.verdict === "missing");
        const version = versionLines(product);
        const firstSourcePath = product.packages[0]?.sourcePath || null;
        const buildMenuEntries = (): ContextMenuEntry[] => [
          href
            ? {
                label: "詳細を開く",
                restoreFocus: false,
                onSelect: () => {
                  window.location.hash = href;
                },
              }
            : null,
          product.boothId
            ? {
                label: "BOOTH ページを開く",
                restoreFocus: false,
                onSelect: () => {
                  void openBoothLink(`https://booth.pm/ja/items/${product.boothId}`).catch((err: unknown) => fail(errorText(err)));
                },
              }
            : null,
          firstSourcePath
            ? {
                label: "保存先フォルダを開く",
                onSelect: () => {
                  void revealInFolder(firstSourcePath).catch((err: unknown) => fail(errorText(err)));
                },
              }
            : null,
          { kind: "separator" },
          {
            label: "商品名をコピー",
            onSelect: () => copyWithFeedback(product.title, "商品名をコピーしました", notify, fail),
          },
          product.boothId
            ? {
                label: "商品ID をコピー",
                onSelect: () => copyWithFeedback(product.boothId, "商品IDをコピーしました", notify, fail),
              }
            : null,
        ];
        return (
          <li
            key={product.boothId}
            className="project-product"
            {...contextMenuProps(contextMenu, buildMenuEntries, { label: `${product.title} の操作` })}
          >
            {src ? <img className="project-product-thumb" src={src} alt="" loading="lazy" /> : <span className="project-product-thumb" aria-hidden="true" />}
            <div className="project-product-main">
              {href ? <a href={href}>{product.title}</a> : <span>{product.title}</span>}
              <ul className="project-packages">
                {shown.map((item) => (
                  <li key={`${item.sourcePath}:${item.name}`} className="meta">
                    {item.name}
                    {" — "}
                    {item.verdict === "bundled"
                      ? `${item.bundledWith ?? "VPM パッケージ"} の同梱版`
                      : item.uniqueTotal > 0
                        ? `${VERDICT_LABEL[item.verdict]}（${item.uniqueMatched} / ${item.uniqueTotal} ファイル${item.loose ? "、名前とサイズで照合" : ""}）`
                        : VERDICT_LABEL[item.verdict]}
                    {item.closest && <span className="badge project-closest">使用中と推定</span>}
                  </li>
                ))}
              </ul>
              {version.note && <p className="note-strong project-version">{version.note}</p>}
              {version.adjusted && <p className="meta project-version">{version.adjusted}</p>}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
