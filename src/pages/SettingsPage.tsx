import { useEffect, useMemo, useRef, useState } from "react";
import { api, edition, appVersion, chooseFolder, openExternal } from "../api";
import { useShell } from "../App";
import { BOOTH_ACCOUNT_COLORS, BOOTH_ACCOUNT_COLOR_LABEL } from "../types";
import type { BoothAccountColor, BoothAccountInfo, CatalogInfo, IntegrationStatus, Knowledge, RemoteSyncStatus } from "../types";
import { KnowledgeEditor } from "../components/KnowledgeEditor";
import { errorText } from "../ui";
import { AV_SCAN_PRIVACY, CONFIRMATION_LIMITS, ImportConfirmation } from "../components/ImportConfirmation";
import { SettingRow } from "../components/SettingRow";
import { BoothImportSettings } from "../components/BoothImportSettings";
import { BuiltinBrowserAccessSettings } from "../components/BuiltinBrowserControls";
import { useSettingsAutosave } from "../useSettingsAutosave";
import { extensionVersionMessage } from "../versions";
import { ExtensionVersion } from "../components/ExtensionVersion";
import { AppUpdater } from "../components/AppUpdater";
import { ClassificationFeedback } from "../components/ClassificationFeedback";
import { AssetUpdates } from "../components/AssetUpdates";
import { UnitySettings } from "../components/UnitySettings";
import { UnityBridgeSettings } from "../components/UnityBridgeSettings";
import { AgentSettings } from "../components/AgentSettings";
import { ProjectSyncSettings } from "../components/ProjectSyncSettings";
import { LocalHistorySettings, useLocalHistorySettings } from "../components/LocalHistorySettings";
import { SettingsLink } from "../components/SettingsLink";
import { SettingsNav } from "../components/SettingsNav";
import { RemoteSyncReport } from "../components/RemoteSyncReport";
import { AVATAR_HERO_CHOICES, AVATAR_HERO_BASE, normalizeAvatarHero } from "../avatarHero";
import { readWithTimeout } from "../ipcRecovery";
import { howToUseUrl } from "../helpLinks";
import { confirmAction } from "../confirm";
import { setLeaveGuard } from "../leaveGuard";
import { settingsCategoryForTarget } from "../settingsNav";
import { useSettingsNavOrLocal } from "../settingsNavContext";
import {
  APP_SEARCH_ENTRIES,
  WINDOWS_AV_SCAN_LABEL,
  appEntryNote,
  appEntryTargets,
  filterAppEntries,
} from "../appSearchIndex";
import { jumpToAppLocation } from "../appSearchJump";

import { productName, repositoryUrl, unityProductName } from "../desktopProduct";
import { distributionLabel, isStore } from "../distribution";

const SETTINGS_SEARCH_ENTRIES = APP_SEARCH_ENTRIES.filter(
  (entry) => entry.href === "#/settings" || entry.href === "#/settings/agent-permissions",
);

export function SettingsPage() {
  const REPOSITORY_URL = repositoryUrl();
  const { revision, refresh, notify, fail, workInProgress, markAccountLoggedOut } = useShell();
  const history = useLocalHistorySettings(fail, refresh);
  const lastScannedFolder = useRef<string | null>(null);
  const { settings, phase: savePhase, error: saveError, change: changeSettings, hydrate, ticket, flush } = useSettingsAutosave((saved, patch) => {
    refresh();
    if (patch.libraryFolder !== undefined && saved.libraryFolder !== lastScannedFolder.current) {
      lastScannedFolder.current = saved.libraryFolder;
      if (saved.libraryFolder) void api.scanLibrary(saved.libraryFolder).then((report) => {
        notify(`ライブラリのフォルダをスキャンし、${report.indexed} 件中 ${report.linked} 件を紐づけました${report.truncated ? "（上限で中断）" : ""}`, undefined, { persist: report.truncated });
        refresh();
      }, (err: unknown) => fail(`設定は保存しましたが、フォルダをスキャンできませんでした。${errorText(err)}`));
    }
  });
  // 今のカテゴリと検索は、App の 2 本目の列（SettingsRail）と共有する（settingsNavContext.tsx）。
  const nav = useSettingsNavOrLocal();
  const { active: activeCategory, query: searchQuery, setQuery: setSearchQuery } = nav;
  const [knowledge, setKnowledge] = useState<Knowledge | null>(null);
  const [status, setStatus] = useState("");
  const [integration, setIntegration] = useState<IntegrationStatus | null>(null);
  const [version, setVersion] = useState("");
  const [catalog, setCatalog] = useState<CatalogInfo | null>(null);
  const [remoteSync, setRemoteSync] = useState<RemoteSyncStatus | null>(null);
  const [unityBridgeEnabled, setUnityBridgeEnabled] = useState<boolean | null>(null);
  const [mcpEnabled, setMcpEnabled] = useState<boolean | null>(null);
  const [sessionStored, setSessionStored] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadingSettings, setLoadingSettings] = useState(true);
  const [loadErrors, setLoadErrors] = useState<Record<string, string>>({});
  // フォルダの手入力中に途中パスで保存・スキャンが暴発しないよう、確定（blur / Enter / 「確定」）まで下書きを持つ。
  const [libraryFolderDraft, setLibraryFolderDraft] = useState<string | null>(null);
  const [remoteFolderDraft, setRemoteFolderDraft] = useState<string | null>(null);
  const [knowledgeDirty, setKnowledgeDirty] = useState(false);
  const knowledgeDiscardRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (activeCategory !== "settings-knowledge" || !knowledgeDirty) {
      nav.setBeforeLeave(null);
      return;
    }
    nav.setBeforeLeave(async () => {
      const ok = await confirmAction("対応表に保存していない変更があります。破棄して移動しますか？");
      if (ok) {
        knowledgeDiscardRef.current?.();
        setKnowledgeDirty(false);
      }
      return ok;
    });
    return () => { nav.setBeforeLeave(null); };
  }, [nav, activeCategory, knowledgeDirty]);

  // 設定の外へ移る経路（リンク・検索欄への入力・戻る／進む・通知・拡張）は、App の hash 切り替えの層で止める。
  useEffect(() => {
    if (!knowledgeDirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    const removeGuard = setLeaveGuard(async () => {
      if (!await confirmAction("対応表に保存していない変更があります。破棄して移動しますか？")) return false;
      knowledgeDiscardRef.current?.();
      setKnowledgeDirty(false);
      return true;
    });
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      removeGuard();
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [knowledgeDirty]);

  const remoteAutoSync = Boolean(settings?.remoteAutoSync);
  const remoteLibraryFolder = settings?.remoteLibraryFolder ?? "";
  useEffect(() => {
    // 走り直すたび（カテゴリへ戻った、フォルダを変えた）に前の結果を消し、古い同期結果を出さない。
    setRemoteSync(null);
    if (!remoteAutoSync || activeCategory !== "settings-library") return;
    let cancelled = false;
    let timer: number | undefined;
    const update = () => void api.remoteSyncStatus().then(
      (next) => { if (!cancelled) setRemoteSync(next); },
      (err: unknown) => {
        if (!cancelled) {
          setRemoteSync({
            running: false, copied: 0, skipped: 0, missing: 0, missingFiles: [], conflicts: 0, conflictFiles: [],
            sourceMissing: 0, sourceMissingFiles: [], failed: 0, failures: [], lastCompletedAt: null, error: errorText(err),
          });
        }
      },
    );
    const start = () => {
      if (timer !== undefined || document.visibilityState === "hidden") return;
      timer = window.setInterval(() => {
        if (!cancelled && document.visibilityState !== "hidden") update();
      }, 3000);
    };
    const stop = () => {
      if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
      }
    };
    if (document.visibilityState !== "hidden") update();
    start();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        stop();
      } else {
        if (!cancelled) update();
        start();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [remoteAutoSync, remoteLibraryFolder, activeCategory]);

  useEffect(() => {
    let cancelled = false;
    const settingsTicket = ticket();
    setLoadingSettings(true);
    setLoadErrors({});
    function load<T>(label: string, read: () => Promise<T>, apply: (value: T) => void) {
      void readWithTimeout(read, label).then(
        (value) => { if (!cancelled) apply(value); },
        (err: unknown) => { if (!cancelled) setLoadErrors((errors) => ({ ...errors, [label]: errorText(err) })); },
      ).finally(() => { if (!cancelled && label === "一般設定") setLoadingSettings(false); });
    }
    load("一般設定", api.settings, (nextSettings) => {
      hydrate(nextSettings, settingsTicket);
      if (lastScannedFolder.current == null) lastScannedFolder.current = nextSettings.libraryFolder;
    });
    load("対応表", api.knowledge, setKnowledge);
    load("連携状態", api.integrationStatus, setIntegration);
    load("カタログ情報", api.catalogInfo, setCatalog);
    load("アプリの版", appVersion, setVersion);
    void api.unityBridgeStatus().then((value) => { if (!cancelled) setUnityBridgeEnabled(value.enabled); }, () => { if (!cancelled) setUnityBridgeEnabled(null); });
    void api.mcpStatus().then((value) => { if (!cancelled) setMcpEnabled(value.enabled); }, () => { if (!cancelled) setMcpEnabled(null); });
    return () => {
      cancelled = true;
    };
  }, [revision, loadAttempt, hydrate, ticket]);

  // Turning the built-in browser off keeps its login on this device, so the delete button has to
  // stay reachable. Asked again whenever the feature is switched.
  const builtinBrowserOn = settings?.builtinBrowser;
  useEffect(() => {
    if (builtinBrowserOn == null) return;
    let cancelled = false;
    void api.boothSessionStored().then(
      (stored) => { if (!cancelled) setSessionStored(stored); },
      () => { if (!cancelled) setSessionStored(false); },
    );
    return () => { cancelled = true; };
  }, [builtinBrowserOn]);

  function flushSettings() { void flush().catch(() => {}); }

  function commitLibraryFolder(raw: string) {
    setLibraryFolderDraft(null);
    if (!settings || raw === settings.libraryFolder) {
      flushSettings();
      return;
    }
    changeSettings({ libraryFolder: raw, ...(!raw.trim() ? { routeDownloads: false } : {}) });
  }

  function applyRemoteFolder(next: string) {
    setRemoteFolderDraft(null);
    if (!settings || next === settings.remoteLibraryFolder) {
      flushSettings();
      return;
    }
    const turnedOffAutoSync = settings.remoteAutoSync;
    changeSettings({ remoteLibraryFolder: next, remoteAutoSync: false });
    if (turnedOffAutoSync) {
      notify(
        "リモートライブラリの保存先を変更したため、「リモートへ自動同期」をオフにしました",
        undefined,
        { persist: true },
      );
    }
  }

  // 「選ぶ」は手入力の途中の下書きを捨ててからフォルダを選ぶ（途中のパスで確定・スキャンしない）。
  async function chooseLibrary() {
    setLibraryFolderDraft(null);
    try {
      const folder = await chooseFolder();
      if (folder) {
        setLibraryFolderDraft(null);
        changeSettings({ libraryFolder: folder });
      }
    } catch (err) { fail(errorText(err)); }
  }

  async function chooseRemoteLibrary() {
    setRemoteFolderDraft(null);
    try {
      const path = await chooseFolder();
      if (path) applyRemoteFolder(path);
    } catch (err) { fail(errorText(err)); }
  }

  async function changeRouting(enabled: boolean) {
    if (!settings) return;
    if (enabled && !settings.libraryFolder.trim()) {
      try {
        const folder = await chooseFolder();
        if (folder) changeSettings({ libraryFolder: folder, routeDownloads: true });
      } catch (err) { fail(errorText(err)); }
    } else changeSettings({ routeDownloads: enabled });
  }

  async function restore() {
    try {
      const added = await api.restoreSeed();
      notify(`初期データの不足分を ${added} 件追加しました`);
      refresh();
    } catch (err) {
      fail(errorText(err));
    }
  }

  async function refreshCatalog() {
    setStatus("対応表を更新中");
    try {
      const report = await api.refreshAvatarCatalog();
      notify(`対応表を更新しました。新しく ${report.added} 件、合計 ${report.total} 件です`);
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setStatus("");
    }
  }

  async function reopenSetup() {
    try {
      await api.reopenSetup();
      refresh();
    } catch (err) {
      fail(errorText(err));
    }
  }

  async function reresolve() {
    try {
      const changed = await api.reresolve();
      notify(`${changed} 件の紐づけを再計算しました`);
      refresh();
    } catch (err) {
      fail(errorText(err));
    }
  }

  const searching = searchQuery.trim().length > 0;
  const searchContext = useMemo(
    () => ({
      builtinBrowser: Boolean(settings?.builtinBrowser),
      extension: integration ? integration.mode !== "browser" : null,
      unityBridge: unityBridgeEnabled,
      mcpEnabled,
    }),
    [settings?.builtinBrowser, integration, unityBridgeEnabled, mcpEnabled],
  );
  const searchHits = useMemo(
    () => (searching ? filterAppEntries(SETTINGS_SEARCH_ENTRIES, searchQuery) : []),
    [searching, searchQuery],
  );

  const isHidden = (id: string) => searching || activeCategory !== id;
  const heroChoice = settings ? normalizeAvatarHero(settings.avatarHero) : "large";
  const heroHelp = AVATAR_HERO_CHOICES.find((choice) => choice.value === heroChoice)?.help;
  const saveState = (() => {
    if (!settings) return null;
    if (savePhase === "saving") return { text: "保存中…", tone: "meta" };
    if (savePhase === "error") return { text: "保存できなかった設定があります", tone: "error-text" };
    // 対応表の編集中は、項目ごとに「保存で確定」「すぐ保存」の印と「未保存の変更があります」を出すので、
    // ヘッダでは繰り返さない。設定内検索で対応表が隠れている間は、下書きが残っていることをここで知らせる。
    if (knowledgeDirty) return searching ? { text: "対応表に保存していない変更があります", tone: "warn-text" } : null;
    if (!searching && activeCategory === "settings-knowledge") return null;
    return { text: "自動保存済み", tone: "meta" };
  })();
  const saveStateNode = saveState ? (
    <p className={`settings-save-state ${saveState.tone}`} role="status" aria-live="polite">
      {saveState.text}
    </p>
  ) : null;

  return (
    <section className="settings-page">
      <div className="page-head">
        <div>
          <h1>設定</h1>
          <p>ほとんどの設定は自動保存されます。対応表は、項目ごとのバッジ（保存で確定・すぐ保存）のとおりに保存します。</p>
        </div>
        {saveStateNode}
      </div>

      {loadingSettings && !settings && <p className="meta" role="status">設定を読み込んでいます…</p>}
      {Object.keys(loadErrors).length > 0 && (
        <div className="panel" role="alert">
          <p>一部の情報を読み込めませんでした。読み込み済みの設定は引き続き使えます。</p>
          <ul>{Object.entries(loadErrors).map(([label, message]) => <li key={label}>{label}：{message}</li>)}</ul>
          <button className="button secondary" type="button" disabled={loadingSettings} onClick={() => setLoadAttempt((value) => value + 1)}>もう一度読み込む</button>
        </div>
      )}

      {settings && (
        <div className="settings-layout">
          {nav.bar && (
            <SettingsNav
              active={activeCategory}
              onSelect={nav.select}
              query={searchQuery}
              onQueryChange={setSearchQuery}
            />
          )}
          <div className="settings-sections">
            {searching && (
              <section className="settings-section settings-search-results" aria-label="設定の検索結果">
                <header>
                  <h2>「{searchQuery.trim()}」の検索結果</h2>
                  <p>{searchHits.length ? `${searchHits.length} 件の設定が見つかりました` : "一致する設定項目が見つかりませんでした。"}</p>
                </header>
                {searchHits.length > 0 && (
                  <div className="settings-search-list">
                    {searchHits.map((entry) => {
                      const note = appEntryNote(entry, searchContext);
                      const targets = appEntryTargets(entry, searchContext);
                      const location = entry.path.slice(1).join(" › ") || "設定";
                      return (
                        <button
                          key={entry.key}
                          type="button"
                          className="settings-search-hit"
                          onClick={() => {
                            setSearchQuery("");
                            if (entry.href === "#/settings") {
                              const category = settingsCategoryForTarget(targets.target ?? targets.fallback);
                              if (category) nav.select(category);
                            }
                            jumpToAppLocation(entry.href, targets.target, targets.fallback);
                          }}
                        >
                          <span className="settings-search-hit-copy">
                            <strong>{entry.title}</strong>
                            {note && <span className="meta">{note}</span>}
                          </span>
                          <span className="badge">{location}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>
            )}

            <section
              className="settings-section"
              id="settings-general"
              data-settings-category="settings-general"
              hidden={isHidden("settings-general")}
            >
              <header>
                <h2>一般</h2>
                <p>起動と常駐、表示の外観を設定します。</p>
              </header>

              <div className="settings-subsection" id="settings-startup">
                <h3 className="settings-subhead">起動と常駐</h3>
                {!settings.backgroundSupported && (
                  <div className="section-body">
                    <p>この環境ではバックグラウンド動作とログイン時の起動は利用できません。ウィンドウを閉じるとアプリも終了します。</p>
                  </div>
                )}
                <SettingRow id="settings-background" label="バックグラウンドで動作" help="ウィンドウを閉じても、商品情報の受信・自動整理・リモートへの自動同期を続けます。">
                  <label className="switch-label">
                    <input
                      aria-label="バックグラウンドで動作"
                      role="switch"
                      type="checkbox"
                      checked={settings.backgroundSupported && settings.backgroundMode}
                      disabled={!settings.backgroundSupported}
                      onChange={(e) => {
                        const enabled = e.target.checked;
                        changeSettings({ backgroundMode: enabled, launchAtLogin: enabled ? settings.launchAtLogin : false });
                      }}
                    />
                  </label>
                </SettingRow>
                <SettingRow id="settings-launch-at-login" label="ログイン時に起動" help="バックグラウンド動作が有効な場合だけ使用できます。">
                  <label className="switch-label">
                    <input
                      aria-label="ログイン時に起動"
                      role="switch"
                      type="checkbox"
                      checked={settings.backgroundSupported && settings.launchAtLogin}
                      disabled={!settings.backgroundSupported || !settings.backgroundMode}
                      onChange={(e) => changeSettings({ launchAtLogin: e.target.checked })}
                    />
                  </label>
                </SettingRow>
                {settings.backgroundSupported && (
                  <details className="settings-details">
                    <summary>起動と常駐について詳しく</summary>
                    <p>オフにすると、ウィンドウを閉じたときにアプリも終了します。オンにすると、トレイ（Windows・Linux）またはメニューバー（macOS）から再表示・終了できます。</p>
                    <p>「ログイン時に起動」を有効にすると、ウィンドウを表示せずに起動します。バックグラウンド動作をオフにすると、ログイン時の起動もオフになります。</p>
                    <p>Linux はトレイのメニューから「開く」「終了」を選びます。GNOME では AppIndicator 対応の拡張が必要になる場合があります。トレイを利用できないときはウィンドウを表示し、閉じると終了します。</p>
                  </details>
                )}
              </div>

              <div className="settings-subsection" id="settings-design">
                <h3 className="settings-subhead">デザイン</h3>
                <SettingRow
                  id="settings-adult-images"
                  label="年齢制限のある商品の画像を表示する"
                  help="BOOTH で R-18 と判定された商品の画像をライブラリや拡張機能の一覧に表示します。商品名やファイルの操作、BOOTH のページには影響しません。"
                >
                  <label className="switch-label">
                    <input
                      aria-label="年齢制限のある商品の画像を表示する"
                      role="switch"
                      type="checkbox"
                      checked={settings.showAdultImages}
                      onChange={async (event) => {
                        const enabled = event.currentTarget.checked;
                        if (enabled && !await confirmAction("18歳以上ですか？\n\n18歳以上で、年齢制限のある商品の画像を表示する場合のみ「OK」を選んでください。")) return;
                        changeSettings({ showAdultImages: enabled });
                      }}
                    />
                  </label>
                </SettingRow>
                <SettingRow
                  id="settings-avatar-hero"
                  label="アバター詳細の見出し画像"
                  help={heroHelp ?? "大・小は画像の中央を切り抜いて出します。「画像なし」は名前だけの見出しです。"}
                >
                  <fieldset className="segment-control" aria-label="アバター詳細の見出し画像">
                    {AVATAR_HERO_CHOICES.map((choice) => (
                      <label key={choice.value} title={choice.help}>
                        <input
                          type="radio"
                          name="avatar-hero"
                          value={choice.value}
                          checked={heroChoice === choice.value}
                          onChange={() => changeSettings({ avatarHero: choice.value })}
                        />
                        <span>{choice.label}</span>
                      </label>
                    ))}
                  </fieldset>
                </SettingRow>
                <details className="settings-details" id="settings-avatar-hero-about">
                  <summary>見出し画像について</summary>
                  <p>画像はアバター詳細の右上の「⋯」から選べます。推奨サイズは {AVATAR_HERO_BASE.width}×{AVATAR_HERO_BASE.height}（横 2：縦 1）です。横長の画像は中央を切り抜いて広げます。正方形や縦長の画像は、名前の左に四角く出します。横長で幅がおよそ 2000px より小さいときは、粗く見える旨をお知らせします。</p>
                </details>
              </div>
            </section>

            <section
              className="settings-section"
              id="settings-library"
              data-settings-category="settings-library"
              hidden={isHidden("settings-library")}
            >
              <header>
                <h2>ライブラリ</h2>
                <p>ファイルの保存先・自動整理・リモート同期・更新確認を設定します。</p>
              </header>
              <h3 className="settings-subhead">保存先</h3>
              <SettingRow
                id="settings-library-folder"
                label="ライブラリのフォルダ"
                help="ファイルの保存先を選ぶか、入力して Enter を押すかほかへ移ると確定し、自動でスキャンします。"
                note={history.status?.supported && (
                  <SettingsLink section="settings-unity-history-root" className="text-link">改変履歴のバックアップ先を Unity 設定で開く</SettingsLink>
                )}
              >
                <div className="inline-control">
                  <input
                    value={libraryFolderDraft ?? settings.libraryFolder}
                    placeholder="ダウンロードしたファイルの移動先"
                    onChange={(e) => setLibraryFolderDraft(e.target.value)}
                    onBlur={(e) => commitLibraryFolder(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitLibraryFolder(e.currentTarget.value);
                      }
                    }}
                  />
                  {libraryFolderDraft !== null && libraryFolderDraft !== settings.libraryFolder && (
                    <button
                      className="button primary"
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => commitLibraryFolder(libraryFolderDraft)}
                    >
                      確定
                    </button>
                  )}
                  <button
                    className="button secondary"
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void chooseLibrary()}
                  >
                    選ぶ
                  </button>
                </div>
              </SettingRow>
              <SettingRow id="settings-route-downloads" label="ダウンロードを自動整理" help="自分でダウンロードしたファイルだけを商品別にライブラリへ移動します。">
                <label className="switch-label">
                  <input aria-label="ダウンロードを自動整理" role="switch" type="checkbox" checked={settings.routeDownloads} onChange={(e) => void changeRouting(e.target.checked)} />
                </label>
              </SettingRow>
              <details className="settings-details" id="settings-route-about">
                <summary>自動整理について詳しく</summary>
                <p>有効にするには、移動先のライブラリのフォルダが必要です。拡張機能や内蔵ブラウザでダウンロードしたファイルを、ダウンロードフォルダの VRCLibMan 以下から商品別に移動します。</p>
                <p>ほかの場所にあるファイルは移動しません。内蔵ブラウザからのダウンロードも、選んだ1件ずつ行います。</p>
              </details>

              <h3 className="settings-subhead">リモートライブラリ</h3>
              <SettingRow id="settings-remote-library" label="リモートライブラリ" help="ネットワークドライブやマウント済みのフォルダを指定します。入力して Enter を押すかほかへ移ると確定します。">
                <div className="inline-control">
                  <input
                    value={remoteFolderDraft ?? settings.remoteLibraryFolder}
                    placeholder="リモートのフォルダ"
                    onChange={(e) => setRemoteFolderDraft(e.target.value)}
                    onBlur={(e) => applyRemoteFolder(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        applyRemoteFolder(e.currentTarget.value);
                      }
                    }}
                  />
                  {remoteFolderDraft !== null && remoteFolderDraft !== settings.remoteLibraryFolder && (
                    <button
                      className="button primary"
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => applyRemoteFolder(remoteFolderDraft)}
                    >
                      確定
                    </button>
                  )}
                  <button
                    className="button secondary"
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void chooseRemoteLibrary()}
                  >
                    選ぶ
                  </button>
                </div>
              </SettingRow>
              <SettingRow
                id="settings-remote-auto-sync"
                label="リモートへ自動同期"
                badge={<span className="badge">片方向コピー</span>}
                help="アプリ起動中、登録済みのローカルのファイルを約1分ごとにリモートへコピーします。"
              >
                <label className="switch-label">
                  <input aria-label="リモートへ自動同期" role="switch" type="checkbox" checked={settings.remoteAutoSync} disabled={!settings.remoteLibraryFolder.trim()} onChange={(e) => changeSettings({ remoteAutoSync: e.target.checked })} />
                </label>
              </SettingRow>
              {settings.remoteAutoSync && (
                <RemoteSyncReport
                  status={remoteSync}
                  onRetry={() => void api.retryRemoteSync().catch((err: unknown) => fail(errorText(err)))}
                  libraryFolder={settings.libraryFolder}
                  remoteFolder={settings.remoteLibraryFolder}
                  onFail={fail}
                />
              )}
              <details className="settings-details" id="settings-remote-about">
                <summary>リモートライブラリについて</summary>
                <p>自動同期は既定でオフです。オンにすると、登録済みのファイルをリモートの商品IDフォルダへコピーします。保存先を変更すると自動同期はオフになります。除外した商品と未登録のファイルは対象外です。同名ファイルは上書きせず、ローカルとリモートのファイルを削除しません。同じ名前でサイズの違うファイルがリモートにあるときは、競合として一覧に出し、コピーしません。同じ名前で同じサイズなら同じファイルとみなします。</p>
                <p>コピーしたファイルとリモートで見つけたファイルは記録します。その後リモートで名前が変わったり消えたりしても、自動ではコピーし直しません。同期サービスが同じフォルダを作り続けないようにするためです。</p>
                <p>接続できないときは後で再試行します。オフにしても、処理中の1件は完了する場合があります。リモートから取得する場合は「ローカルへコピー」を使ってください。</p>
              </details>

              <AssetUpdates />
            </section>

            <section
              className="settings-section"
              id="settings-booth"
              data-settings-category="settings-booth"
              hidden={isHidden("settings-booth")}
            >
              <header>
                <h2>BOOTH の読み込み方</h2>
                <p>BOOTH の商品情報をアプリへ読み込む方法です。「変更」で、できることを比べて選び直せます。</p>
              </header>
              <div className="section-body">
                <BoothImportSettings active={!isHidden("settings-booth")} onFail={fail} onChange={() => refresh()} pairingId="settings-extension-pairing" />
              </div>
              {settings.builtinBrowser && <h3 className="settings-subhead">内蔵ブラウザ</h3>}
              {settings.builtinBrowser && (
                <SettingRow id="settings-booth-link-target" label="商品ページを開くブラウザ" help="アバター詳細・分類の編集・プレビューの「BOOTH」に使います。内蔵ブラウザを開けないときは既定のブラウザで開きます。">
                  <fieldset className="segment-control" aria-label="商品ページを開くブラウザ">
                    <label>
                      <input
                        type="radio"
                        name="booth-link-target"
                        value="external"
                        checked={settings.boothLinkTarget !== "builtin"}
                        onChange={() => changeSettings({ boothLinkTarget: "external" })}
                      />
                      <span>既定のブラウザ</span>
                    </label>
                    <label>
                      <input
                        type="radio"
                        name="booth-link-target"
                        value="builtin"
                        checked={settings.boothLinkTarget === "builtin"}
                        onChange={() => changeSettings({ boothLinkTarget: "builtin" })}
                      />
                      <span>内蔵ブラウザ</span>
                    </label>
                  </fieldset>
                </SettingRow>
              )}
              {settings.builtinBrowser && (
                <SettingRow id="settings-force-dark" label="強制ダークモード" help="ライトテーマのページの背景を暗くし、文字は明るくします。画像・動画・キャンバスは元の色のままです。右パネルと別ウィンドウの両方に、再起動なしで反映されます。">
                  <label className="switch-label">
                    <input
                      aria-label="強制ダークモード"
                      role="switch"
                      type="checkbox"
                      checked={settings.browserForceDark}
                      onChange={(e) => changeSettings({ browserForceDark: e.target.checked })}
                    />
                  </label>
                </SettingRow>
              )}
              {settings.builtinBrowser && (
                <details className="settings-details" id="settings-force-dark-about">
                  <summary>強制ダークモードについて</summary>
                  <p>開いているページにはすぐに反映されます。設定を変えたあと別のページへ移ると、読み込みが終わるまで元の色が一瞬見えることがあります。そのときはそのページを再読み込みすると、すぐに暗い表示になります。再起動は要りません。</p>
                  <p>ログインや入力は操作できます。ログイン状態は変わりません。画像・動画・キャンバスは元の色のままです。色の付いた文字やボタンは明るさも色相も反転します。画像に白い背景が含まれているとその部分は明るく残ります。CSS で指定した背景画像は色が反転することがあります。</p>
                  <p>Windows・macOS・Linux で同じ仕組みを使っています。環境やサイトの作りによっては色味が異なる場合があります。</p>
                </details>
              )}
              {settings.builtinBrowser && (
                <SettingRow id="settings-auto-register" label="取得したアセットの自動登録" help="購入完了・ダウンロード完了を検知して登録し、初回に分類先を確認します。ファイルの移動は自動整理の設定に従います。">
                  <label className="switch-label">
                    <input aria-label="取得したアセットの自動登録" role="switch" type="checkbox" checked={settings.browserAutoRegister} onChange={(e) => changeSettings({ browserAutoRegister: e.target.checked })} />
                  </label>
                </SettingRow>
              )}
              {settings.builtinBrowser && <BuiltinBrowserAccessSettings />}
              {settings.builtinBrowser && <BoothAccountsSettings />}
              {(settings.builtinBrowser || sessionStored) && (
                <>
                  <h3 className="settings-subhead">閲覧データ</h3>
                  <div className="section-actions" id="settings-clear-browser-data">
                    <button
                      className="button danger"
                      type="button"
                      onClick={() => void (async () => {
                        if (!await confirmAction("ブラウザを閉じ、内蔵ブラウザで開いたすべてのサイトのログイン状態と閲覧データ、開いたサイトの記録を消します。ブックマークは残ります。")) return;
                        try {
                          await api.clearBoothSession(undefined, true);
                          setSessionStored(false);
                          markAccountLoggedOut?.();
                          refresh();
                          notify("閲覧データを削除しました");
                        } catch (err) {
                          fail(errorText(err));
                        }
                      })()}
                    >
                      内蔵ブラウザの閲覧データを削除
                    </button>
                    {!settings.builtinBrowser && <p className="note-strong">内蔵ブラウザを使っていたときのログイン状態と閲覧データが、この端末に残っています。</p>}
                  </div>
                </>
              )}
            </section>

            <section
              className="settings-section"
              id="settings-unity"
              data-settings-category="settings-unity"
              hidden={isHidden("settings-unity")}
            >
              <header>
                <h2>Unity</h2>
                <p>unitypackage を開くときに使う Unity と、Unity の中の {unityProductName()} ウィンドウを設定します。</p>
              </header>
              <h3 className="settings-subhead">エディタ</h3>
              <UnitySettings onNotify={notify} onFail={fail} />
              <h3 className="settings-subhead">Unity の中から使う</h3>
              <UnityBridgeSettings onNotify={notify} onFail={fail} />
              <h3 className="settings-subhead">プロジェクト同期</h3>
              <ProjectSyncSettings onFail={fail} onChanged={refresh} />
              <h3 className="settings-subhead">改変履歴</h3>
              <LocalHistorySettings history={history} />
            </section>

            <section
              className="settings-section"
              id="settings-security"
              data-settings-category="settings-security"
              hidden={isHidden("settings-security")}
            >
              <header>
                <h2>セキュリティ</h2>
                <p>{productName} から Unity に渡す前に、選んだパッケージを検査します。</p>
              </header>
              <SettingRow
                id="settings-security-inspection"
                label="アセットの事前検査"
                help="パッケージの構造や配置先を確認します。C# のコードを実行せずに調べる「静的解析」で、外部通信やアプリの起動に使う処理などを探します。"
              >
                <span className="badge">常時有効</span>
              </SettingRow>
              <SettingRow id="settings-security-confirmation" label="インポート時の確認レベル"
                help={CONFIRMATION_LIMITS} stacked>
                <ImportConfirmation windows={settings.windowsAvScanSupported} value={settings.importConfirmation}
                  onChange={(importConfirmation) => changeSettings({ importConfirmation })} />
              </SettingRow>
              {settings.windowsAvScanSupported && (
                <SettingRow
                  id="settings-unity-av-scan"
                  label={WINDOWS_AV_SCAN_LABEL}
                  badge={<span className="badge">推奨</span>}
                  help={
                    <span id="settings-unity-av-help">
                      AMSI は、Microsoft Defender などに検査を依頼する Windows の仕組みです。<br />
                      オンにすると、パッケージからスクリプトや DLL などを取り出して中身を検査します。マルウェアを検出すると Unity への受け渡しを止めます。既定はオフです。
                    </span>
                  }
                  note={<span id="settings-unity-av-privacy">{AV_SCAN_PRIVACY} 購入した素材の利用規約や製品の設定を確認してください。</span>}
                >
                  <label className="switch-label">
                    <input
                      aria-label={WINDOWS_AV_SCAN_LABEL}
                      aria-describedby="settings-unity-av-help settings-unity-av-privacy"
                      role="switch"
                      type="checkbox"
                      checked={settings.windowsAvScan}
                      onChange={(e) => changeSettings({ windowsAvScan: e.target.checked })}
                    />
                  </label>
                </SettingRow>
              )}
              <SettingRow
                id="settings-security-prefetch"
                label="バックグラウンドでの先読み"
                help="登録した商品のパッケージを端末内で順番に静的検査します。商品の「ファイル」タブで検査結果の確認、再検査、以前のバージョンとの比較ができます。"
              >
                <span className="badge">自動</span>
              </SettingRow>
              <details className="settings-details">
                <summary>検査の範囲と保存する情報</summary>
                <p>確認レベルはアプリと Unity 拡張で共通です。AI エージェント連携（MCP）では、要確認の項目が 1 件でもあれば全件の受け渡しを中止します。</p>
                <p>DLL などの内部処理は C# の静的解析の対象外です。検査で問題が見つからなくても、安全性は保証できません。</p>
                <p>静的検査の記録はファイルごとに今回と前回の分を端末に保存します。記録にコードの本文や確認画面での選択は含めません。</p>
                {settings.windowsAvScanSupported && (
                  <p>Windows の追加検査は Unity に渡すときだけ行い、結果は保存しません。検査用のファイル名は匿名にしますが、ファイルの中身はそのままセキュリティ製品に渡します。</p>
                )}
              </details>
            </section>

            <section
              className="settings-section"
              id="settings-ai-agent"
              data-settings-category="settings-ai-agent"
              hidden={isHidden("settings-ai-agent")}
            >
              <header>
                <h2>AI エージェント</h2>
                <p>Unity を操作中の AI エージェントとの連携と権限を設定します。</p>
              </header>
              <AgentSettings onNotify={notify} onFail={fail} />
            </section>

            <section
              className="settings-section knowledge-section settings-section-wide"
              id="settings-knowledge"
              data-settings-category="settings-knowledge"
              hidden={isHidden("settings-knowledge")}
            >
              <header>
                <h2>対応表</h2>
                <p>アバターの別名と共通素体を編集・更新します。名前やメモは「保存」で確定し、素体にアバターを入れる・外すのはその場で保存します。</p>
                <div className="row-actions knowledge-crosslinks">
                  <button
                    className="button secondary"
                    type="button"
                    onClick={() => jumpToAppLocation("#/settings", "settings-maintenance", "settings-debug")}
                  >
                    「メンテナンス」へ
                  </button>
                </div>
              </header>
              {catalog && (
                <>
                  <h3 className="settings-subhead">同梱の対応表</h3>
                  <SettingRow id="settings-catalog" label="同梱の対応表" help={`${catalog.credit}（${catalog.author}）・${catalog.count} 件`}>
                    <div className="inline-control">
                      <button className="button primary" type="button" onClick={() => void refreshCatalog()}>対応表を更新</button>
                      <button className="button secondary" type="button" onClick={() => void openExternal(catalog.sourceUrl)}>出典</button>
                      <button className="button secondary" type="button" onClick={() => void openExternal(catalog.termsUrl)}>利用規約</button>
                    </div>
                  </SettingRow>
                  <details className="settings-details">
                    <summary>対応表について詳しく</summary>
                    <p>取得日：{catalog.fetchedOn || "未記録"}{catalog.upstreamUpdated ? `・元データの更新日：${catalog.upstreamUpdated}` : ""}</p>
                    <p>「対応表を更新」を押すと GitHub から取得します。規約ではコピー、保存、二次利用、商用利用が許されています。正確性の保証はなく、アバターの著作権は各作者にあります。</p>
                  </details>
                </>
              )}
              <h3 className="settings-subhead">対応表を編集</h3>
              {knowledge ? (
                <KnowledgeEditor
                  knowledge={knowledge}
                  onChanged={refresh}
                  notify={notify}
                  fail={fail}
                  onDirtyChange={setKnowledgeDirty}
                  discardRef={knowledgeDiscardRef}
                />
              ) : <p className="section-body meta">対応表を読み込んでから編集できます。</p>}
            </section>

            <section
              className="settings-section"
              id="settings-data"
              data-settings-category="settings-data"
              hidden={isHidden("settings-data")}
            >
              <header>
                <h2>アプリ情報</h2>
                <p>アップデート、使い方、バージョン、ライセンス、プライバシーを確認します。</p>
              </header>

              <h3 className="settings-subhead">アップデート</h3>
              {!isStore() && <SettingRow id="settings-check-update-on-startup" label="起動時にアップデートを確認" help="配布版の起動時に、GitHub へ1回だけ更新を確認します。オフのときは手動の「更新を確認」だけです。">
                <label className="switch-label">
                  <input
                    aria-label="起動時にアップデートを確認"
                    role="switch"
                    type="checkbox"
                    checked={settings.checkUpdateOnStartup}
                    onChange={(e) => changeSettings({ checkUpdateOnStartup: e.target.checked })}
                  />
                </label>
              </SettingRow>}
              <SettingRow label="アプリの更新" help={isStore() ? "このアプリは Microsoft Store から更新できます。ライブラリと設定は引き継ぎます。" : "公開済みの配布版を確認して、アプリ内で更新します。ライブラリと設定は引き継ぎます。"}>
                <AppUpdater
                  beforeInstall={async () => {
                    if (knowledgeDirty) throw new Error("対応表の変更を保存してから更新してください。");
                    await flush();
                  }}
                  workInProgress={workInProgress}
                />
              </SettingRow>

              {edition.supported() && <SettingRow label="配布版の引き継ぎ" help="登録内容と購入履歴を、復元を確認した ZIP に保存します。アプリを再起動して作業します。素材やプロジェクト本体、改変履歴、ログイン状態は含みません。">
                <button type="button" disabled={!!workInProgress || knowledgeDirty} onClick={async () => {
                  if (!await confirmAction("作業を保存し、引き継ぎ専用の画面に再起動しますか？")) return;
                  try {
                    await flush();
                    await edition.act("prepare");
                  } catch (error) { fail(errorText(error)); }
                }}>引き継ぎ用 ZIP を作る</button>
              </SettingRow>}

              <h3 className="settings-subhead">使い方・情報</h3>
              <SettingRow id="settings-help" label="使い方" help="画面付きの使い方ガイドを開くか、初回セットアップをもう一度進めます。セットアップをやり直しても、ライブラリと設定は消えません。">
                <div className="inline-control">
                  <button className="button secondary" type="button" onClick={() => void openExternal(howToUseUrl()).catch((err: unknown) => fail(errorText(err)))}>使い方ガイドを開く</button>
                  <button className="button secondary" type="button" onClick={() => void reopenSetup()}>セットアップを再表示</button>
                </div>
              </SettingRow>
              <SettingRow id="settings-version" label="バージョン">
                <div className="version-info">
                  <p>アプリ v{version || "確認中"}{productName === "LibManor" && ` · ${distributionLabel()}`}</p>
                  {integration && integration.mode !== "browser" && (
                    <>
                      <details className="settings-details" onToggle={(event) => {
                        if (event.currentTarget.open) void api.integrationStatus().then(setIntegration, () => undefined);
                      }}>
                        <summary>拡張機能のバージョン</summary>
                        <p>アプリに入っている拡張 v{integration.expectedExtensionVersion}</p>
                        <p>最後に通信した拡張　{integration.extensionLastSeenAt ? <ExtensionVersion state={integration} /> : "未確認"}</p>
                        {integration.extensionSource !== "chromeWebStore" && integration.extensionVersion && integration.extensionVersion !== integration.expectedExtensionVersion && (
                          <p className="meta">{extensionVersionMessage(integration.expectedExtensionVersion, integration.extensionVersion, integration.extensionSource)}</p>
                        )}
                      </details>
                    </>
                  )}
                </div>
              </SettingRow>
              <SettingRow id="settings-license" label="ライセンス" help={`${productName} は Mozilla Public License 2.0（MPL-2.0）で公開しています。ソースコードは GitHub で入手できます。`}>
                <div className="inline-control">
                  <button className="button secondary" type="button" onClick={() => void openExternal(REPOSITORY_URL)}>ソースコード</button>
                  <button className="button secondary" type="button" onClick={() => void openExternal(`${REPOSITORY_URL}/blob/main/LICENSE`)}>ライセンス全文</button>
                  <button className="button secondary" type="button" onClick={() => void openExternal(`${REPOSITORY_URL}/blob/main/THIRD_PARTY_NOTICES.md`)}>第三者のライセンス</button>
                </div>
              </SettingRow>
              <details className="settings-details privacy-notice" id="settings-privacy">
                <summary>プライバシー</summary>
                <p>本アプリには、利用者の情報を開発者へ送信する機能はありません。</p>
                <p>アカウント情報・購入情報・設定は端末内で扱います。分類は端末内の規則だけで行い、商品情報を外部へ送りません。</p>
                {settings.windowsAvScanSupported && (
                  <p>「セキュリティ」で追加検査をオンにすると、スクリプトや DLL などの内容を Windows のセキュリティ製品に渡します。{AV_SCAN_PRIVACY}</p>
                )}
                <p>内蔵ブラウザでの閲覧やログインには、開いたサイトとの通信を行います。ログイン状態とブックマークは端末内に保存し、選択したファイルのダウンロード時には BOOTH の Cookie を利用します。</p>
                <p>各サイトのログイン状態と閲覧データは「内蔵ブラウザの閲覧データを削除」で削除できます。ライブラリ情報・設定・ブックマークは残ります。</p>
                {!isStore() && <p>更新を確認・ダウンロードするときは GitHub と通信します。ライブラリや購入情報は送信しません。</p>}
              </details>

              <details className="debug-section" id="settings-debug">
                <summary>
                  <span className="debug-summary-title">デバッグ・メンテナンス</span>
                  <span className="debug-summary-help">分類ルールの改善データの書き出しや、初期データ・対応表の再適用を行います。普段は閉じておきます。</span>
                </summary>
                <ClassificationFeedback />
                <SettingRow id="settings-maintenance" label="メンテナンス" help="不足している初期データの追加や、商品の対応アバターの見直しを行います。通常は更新・編集時に自動で見直します。">
                  <div className="inline-control">
                    <button className="button secondary" type="button" onClick={() => void restore()}>初期データを追加</button>
                    <button className="button secondary" type="button" onClick={() => void reresolve()}>対応表を再適用</button>
                  </div>
                </SettingRow>
              </details>
            </section>
          </div>
        </div>
      )}
      {saveError && <p className="settings-status error-text" role="alert">設定を保存できませんでした。{saveError}</p>}
      {status && <p className="settings-status">{status}</p>}
    </section>
  );
}

function BoothAccountsSettings() {
  const { boothAccounts, markAccountLoggedOut, refreshAccount, refresh, notify, fail } = useShell();
  const [localState, setLocalState] = useState(boothAccounts ?? null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const state = boothAccounts ?? localState;

  useEffect(() => {
    if (boothAccounts) {
      setLocalState(boothAccounts);
      return;
    }
    let alive = true;
    void api.boothAccounts().then(
      (loaded) => {
        if (alive) setLocalState(loaded);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [boothAccounts]);

  const accounts = state?.accounts ?? [];
  const multi = accounts.length > 1;

  async function saveLabel(slot: BoothAccountInfo, nextRaw: string) {
    const trimmed = nextRaw.trim();
    if (trimmed === slot.label.trim()) return;
    setBusyId(slot.id);
    try {
      const next = await api.updateBoothAccount(slot.id, trimmed);
      setLocalState(next);
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusyId(null);
    }
  }

  async function saveColor(slot: BoothAccountInfo, color: BoothAccountColor) {
    if (slot.color === color) return;
    setBusyId(slot.id);
    try {
      const next = await api.updateBoothAccount(slot.id, undefined, color);
      setLocalState(next);
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusyId(null);
    }
  }

  async function makeDefault(slot: BoothAccountInfo) {
    if (slot.isDefault) return;
    setBusyId(slot.id);
    try {
      const next = await api.setDefaultBoothAccount(slot.id);
      setLocalState(next);
      refresh();
      notify(`既定のアカウントを「${slot.name}」にしました`);
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusyId(null);
    }
  }

  async function logoutSlot(slot: BoothAccountInfo) {
    const ok = await confirmAction(
      `「${slot.name}」のログイン情報と閲覧データを削除しますか？登録済みの商品・ローカルのファイル・ほかのアカウントのセッションは残ります。`,
    );
    if (!ok) return;
    setBusyId(slot.id);
    try {
      await api.clearBoothSession(slot.id);
      markAccountLoggedOut?.(slot.id);
      refresh();
      notify(`「${slot.name}」からログアウトしました`);
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusyId(null);
    }
  }

  async function removeSlot(slot: BoothAccountInfo) {
    const ok = await confirmAction(
      `BOOTH アカウント「${slot.name}」を削除しますか？このアカウントのタブとセッションは消えますが、ライブラリに取り込んだ商品やローカルのファイル・購入履歴は残ります。`,
    );
    if (!ok) return;
    setBusyId(slot.id);
    try {
      const next = await api.deleteBoothAccount(slot.id);
      setLocalState(next);
      refreshAccount();
      refresh();
      notify(`「${slot.name}」を削除しました`);
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusyId(null);
    }
  }

  async function addAccount() {
    setBusyId("__add__");
    try {
      const next = await api.createBoothAccount();
      setLocalState(next);
      await api.openBoothBrowser(next.defaultAccountId);
      refresh();
      notify("新しい BOOTH アカウントを追加しました。開いたタブからログインしてください");
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="booth-accounts-section" id="settings-booth-accounts">
      <h3 className="settings-subhead">BOOTH アカウント</h3>
      <p className="meta">
        複数の BOOTH アカウントを同時にログインしたまま管理できます。タブやダウンロード元の色分けは、2 つ以上のアカウントがあるときに表示されます（最大 5 件）。
      </p>
      {accounts.length > 0 && (
        <ul className="booth-accounts-list">
          {accounts.map((slot) => {
            const disabled = busyId !== null;
            return (
              <li key={slot.id} className="booth-account-row">
                <div className="booth-account-main">
                  <span className="account-color-dot" data-account-color={slot.color} aria-hidden="true" />
                  <input
                    key={`${slot.id}-${slot.label}`}
                    className="booth-account-label-input"
                    defaultValue={slot.label}
                    maxLength={40}
                    placeholder={slot.displayName || slot.name}
                    aria-label={`${slot.name}の表示名`}
                    disabled={disabled}
                    onBlur={(event) => void saveLabel(slot, event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") event.currentTarget.blur();
                    }}
                  />
                  {slot.displayName && slot.label.trim() && (
                    <span className="meta">BOOTH: {slot.displayName}</span>
                  )}
                  {slot.isDefault && multi && <span className="badge">既定</span>}
                </div>
                <div className="booth-account-controls">
                  <div className="booth-account-colors" role="group" aria-label={`${slot.name}のアクセント色`}>
                    {BOOTH_ACCOUNT_COLORS.map((color) => (
                      <button
                        key={color}
                        type="button"
                        className={slot.color === color ? "booth-color-swatch active" : "booth-color-swatch"}
                        data-account-color={color}
                        aria-pressed={slot.color === color}
                        aria-label={BOOTH_ACCOUNT_COLOR_LABEL[color]}
                        title={BOOTH_ACCOUNT_COLOR_LABEL[color]}
                        disabled={disabled}
                        onClick={() => void saveColor(slot, color)}
                      />
                    ))}
                  </div>
                  <div className="row-actions">
                    {!slot.isDefault && (
                      <button
                        type="button"
                        className="button secondary"
                        disabled={disabled}
                        onClick={() => void makeDefault(slot)}
                      >
                        既定にする
                      </button>
                    )}
                    <button
                      type="button"
                      className="button secondary"
                      disabled={disabled}
                      onClick={() => void api.openBoothBrowser(slot.id).catch((err) => fail(errorText(err)))}
                    >
                      開く
                    </button>
                    <button
                      type="button"
                      className="button secondary"
                      disabled={disabled}
                      onClick={() => void logoutSlot(slot)}
                    >
                      ログアウト
                    </button>
                    {multi && (
                      <button
                        type="button"
                        className="button danger"
                        disabled={disabled}
                        onClick={() => void removeSlot(slot)}
                      >
                        削除
                      </button>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div className="section-actions">
        <button
          type="button"
          className="button secondary"
          disabled={busyId !== null || accounts.length >= 5}
          onClick={() => void addAccount()}
        >
          アカウントを追加
        </button>
      </div>
    </div>
  );
}
