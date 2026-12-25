import { useEffect, useState, type CSSProperties } from "react";
import { formatHistoryBytes } from "../../localHistory";
import type {
  VisualAvatarSummary,
  VisualEvalMode,
  VisualSettings,
  VisualStorageBreakdown,
} from "../../localHistoryVisuals";
import { errorText } from "../../ui";

export type { VisualEvalMode, VisualSettings, VisualStorageBreakdown };

export type VisualAvatarFramingItem = Pick<
  VisualAvatarSummary,
  "avatarId" | "displayName" | "framingRevision" | "hasOverflow" | "needsFramingReset" | "isPrimary" | "lastActiveInScene"
>;

export interface VisualSettingsPanelProps {
  settings?: VisualSettings | null;
  storage?: VisualStorageBreakdown | null;
  avatars?: VisualAvatarFramingItem[];
  busy?: boolean;
  error?: string | null;
  defaultOpen?: boolean;
  embeddedSection?: "all" | "storage" | "settings";
  cameraUnavailableNotice?: string | null;
  onSaveSettings?: (next: VisualSettings) => void | Promise<void>;
  onClearCache?: () => void | Promise<void>;
  onResetFraming?: (avatarId: string) => void | Promise<void>;
  onSetPrimaryAvatar?: (avatarId: string, isPrimary: boolean) => void | Promise<void>;
  onRequestRecapture?: (avatarId: string, evalMode?: "saved_assets" | "post_build") => void | Promise<void>;
  onClose?: () => void;
}

const MIB = 1024 * 1024;

export const DEFAULT_VISUAL_SETTINGS: VisualSettings = {
  enabled: true,
  captureInactiveAvatars: false,
  workingBackupLimit: 100,
  debounceSeconds: 3,
  minIntervalSeconds: 30,
  evalMode: "saved_assets",
  warnBytes: 500 * MIB,
  maxBytes: 1024 * MIB,
  maxCaptureDurationMs: 500,
  keepProtectedAndStarred: true,
};

type SelectableVisualEvalMode = "saved_assets" | "post_build";

const DEBOUNCE_OPTIONS = [3, 5, 10] as const;
const MIN_INTERVAL_OPTIONS = [30, 60, 180, 300] as const;
const EVAL_MODE_OPTIONS: ReadonlyArray<{ value: SelectableVisualEvalMode; label: string }> = [
  { value: "saved_assets", label: "保存済み素材 · 標準・高速" },
  { value: "post_build", label: "隔離ビルド後 · MA/NDMF 反映" },
];

interface DraftSettings {
  enabled: boolean;
  captureInactiveAvatars: boolean;
  workingBackupLimit: number;
  debounceSeconds: number;
  minIntervalSeconds: number;
  evalMode: SelectableVisualEvalMode;
  warnLimitMib: number;
  cleanupMib: number;
  maxFreezeMs: number;
  keepProtectedAndStarred: boolean;
}

function toDraft(input?: VisualSettings | null): DraftSettings {
  const src = input ?? DEFAULT_VISUAL_SETTINGS;
  const warnBytes = Number.isFinite(src.warnBytes) && src.warnBytes > 0 ? src.warnBytes : DEFAULT_VISUAL_SETTINGS.warnBytes;
  const maxBytes = Number.isFinite(src.maxBytes) && src.maxBytes > 0 ? src.maxBytes : DEFAULT_VISUAL_SETTINGS.maxBytes;
  const freezeMs = src.maxCaptureDurationMs ?? DEFAULT_VISUAL_SETTINGS.maxCaptureDurationMs ?? 500;
  return {
    enabled: Boolean(src.enabled),
    captureInactiveAvatars: Boolean(src.captureInactiveAvatars),
    workingBackupLimit: src.workingBackupLimit ?? 100,
    debounceSeconds: Number.isFinite(src.debounceSeconds) && src.debounceSeconds > 0
      ? Math.round(src.debounceSeconds)
      : DEFAULT_VISUAL_SETTINGS.debounceSeconds,
    minIntervalSeconds: Number.isFinite(src.minIntervalSeconds) && src.minIntervalSeconds > 0
      ? Math.round(src.minIntervalSeconds)
      : DEFAULT_VISUAL_SETTINGS.minIntervalSeconds,
    evalMode: src.evalMode === "post_build" ? "post_build" : "saved_assets",
    warnLimitMib: Math.max(1, Math.round(warnBytes / MIB)),
    cleanupMib: Math.max(1, Math.round(maxBytes / MIB)),
    maxFreezeMs: Number.isFinite(freezeMs) && freezeMs > 0 ? Math.round(freezeMs) : 500,
    keepProtectedAndStarred: src.keepProtectedAndStarred ?? true,
  };
}

function fromDraft(draft: DraftSettings): VisualSettings {
  return {
    enabled: draft.enabled,
    captureInactiveAvatars: draft.captureInactiveAvatars,
    workingBackupLimit: draft.workingBackupLimit,
    debounceSeconds: draft.debounceSeconds,
    minIntervalSeconds: draft.minIntervalSeconds,
    evalMode: draft.evalMode,
    warnBytes: draft.warnLimitMib * MIB,
    maxBytes: draft.cleanupMib * MIB,
    maxCaptureDurationMs: draft.maxFreezeMs,
    keepProtectedAndStarred: draft.keepProtectedAndStarred,
  };
}

function segmentStyle(colorVar: string, grow?: number): CSSProperties {
  const style: Record<string, string | number> = { "--segment": colorVar };
  if (typeof grow === "number") style.flexGrow = grow;
  return style as CSSProperties;
}

function parsePositiveInt(raw: string, fallback: number): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

/**
 * プロジェクト単位の自動撮影設定と使用容量内訳パネル。
 * 単体表示（embeddedSection="all"）と、統合ドロワー内のタブ表示（"storage" / "settings"）の両方に対応する。
 */
export function VisualSettingsPanel({
  settings,
  storage = null,
  avatars = [],
  busy = false,
  error = null,
  defaultOpen = true,
  embeddedSection = "all",
  cameraUnavailableNotice = null,
  onSaveSettings,
  onClearCache,
  onResetFraming,
  onSetPrimaryAvatar,
  onRequestRecapture,
  onClose,
}: VisualSettingsPanelProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [draft, setDraft] = useState<DraftSettings>(() => toDraft(settings));
  const [saving, setSaving] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [resettingAvatarId, setResettingAvatarId] = useState<string | null>(null);
  const [pinningAvatarId, setPinningAvatarId] = useState<string | null>(null);
  const [recapturingKey, setRecapturingKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  useEffect(() => {
    setDraft(toDraft(settings));
  }, [settings]);

  const backupChoices = [...new Set([5, 10, 30, 50, 100, 300, 500, 1000, draft.workingBackupLimit])]
    .filter((n) => n > 0).sort((a, b) => a - b);
  const debounceChoices = DEBOUNCE_OPTIONS.includes(draft.debounceSeconds as 3 | 5 | 10)
    ? [...DEBOUNCE_OPTIONS]
    : [...DEBOUNCE_OPTIONS, draft.debounceSeconds].sort((a, b) => a - b);

  const intervalChoices = MIN_INTERVAL_OPTIONS.includes(draft.minIntervalSeconds as 30 | 60 | 180 | 300)
    ? [...MIN_INTERVAL_OPTIONS]
    : [...MIN_INTERVAL_OPTIONS, draft.minIntervalSeconds].sort((a, b) => a - b);

  const storageSegments = storage
    ? [
        {
          key: "history",
          label: "改変履歴本体",
          bytes: Math.max(0, storage.historyBodyBytes),
          colorVar: "var(--account-blue)",
        },
        {
          key: "auto",
          label: "自動撮影画像",
          bytes: Math.max(0, storage.autoCaptureBytes),
          colorVar: "var(--account-teal)",
        },
        {
          key: "manual",
          label: "手動追加写真",
          bytes: Math.max(0, storage.manualPhotoBytes),
          colorVar: "var(--account-purple)",
        },
        {
          key: "cache",
          label: "サムネイルキャッシュ",
          bytes: Math.max(0, storage.cacheBytes),
          colorVar: "var(--faint)",
        },
      ]
    : [];

  const totalBytes = storageSegments.reduce((sum, part) => sum + part.bytes, 0);
  const visualMediaBytes = storage
    ? Math.max(0, storage.autoCaptureBytes) + Math.max(0, storage.manualPhotoBytes)
    : 0;
  const warnThresholdBytes = draft.warnLimitMib * MIB;
  const cleanupBytes = draft.cleanupMib * MIB;
  const showCleanupEstimate = Boolean(
    storage && (storage.overMaxLimit || (cleanupBytes > 0 && visualMediaBytes >= cleanupBytes)),
  );
  const isOverWarnLimit = Boolean(
    !showCleanupEstimate &&
      storage &&
      (storage.overWarnLimit || (warnThresholdBytes > 0 && visualMediaBytes >= warnThresholdBytes)),
  );
  const thresholdInverted = draft.warnLimitMib > draft.cleanupMib;

  async function handleSave() {
    if (!onSaveSettings || busy || saving || thresholdInverted) return;
    setSaving(true);
    setLocalError(null);
    setSavedNotice(null);
    try {
      await onSaveSettings(fromDraft(draft));
      setSavedNotice("バックアップと自動撮影の設定を保存しました。");
    } catch (err) {
      setLocalError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleClearCache() {
    if (!onClearCache || busy || clearingCache) return;
    setClearingCache(true);
    setLocalError(null);
    setSavedNotice(null);
    try {
      await onClearCache();
      setSavedNotice("サムネイルキャッシュをクリアしました。復元点と元画像は保持されています。");
    } catch (err) {
      setLocalError(errorText(err));
    } finally {
      setClearingCache(false);
    }
  }

  async function handleResetFraming(avatarId: string) {
    if (!onResetFraming || busy || resettingAvatarId != null) return;
    setResettingAvatarId(avatarId);
    setLocalError(null);
    setSavedNotice(null);
    try {
      await onResetFraming(avatarId);
      setSavedNotice("次回の自動撮影で基準構図を再調整するよう予約しました。");
    } catch (err) {
      setLocalError(errorText(err));
    } finally {
      setResettingAvatarId(null);
    }
  }

  async function handleSetPrimaryAvatar(avatarId: string, isPrimary: boolean) {
    if (!onSetPrimaryAvatar || busy || pinningAvatarId != null) return;
    setPinningAvatarId(avatarId);
    setLocalError(null);
    setSavedNotice(null);
    try {
      await onSetPrimaryAvatar(avatarId, isPrimary);
      setSavedNotice(
        isPrimary ? "代表アバターに設定しました。" : "代表アバターの固定を解除しました。",
      );
    } catch (err) {
      setLocalError(errorText(err));
    } finally {
      setPinningAvatarId(null);
    }
  }

  async function handleRequestRecapture(avatarId: string, evalMode: SelectableVisualEvalMode) {
    if (!onRequestRecapture || busy || recapturingKey != null) return;
    const key = `${avatarId}:${evalMode}`;
    setRecapturingKey(key);
    setLocalError(null);
    setSavedNotice(null);
    try {
      await onRequestRecapture(avatarId, evalMode);
      setSavedNotice(
        evalMode === "post_build"
          ? "隔離ビルド後の再撮影をリクエストしました。"
          : "今すぐ再撮影をリクエストしました。",
      );
    } catch (err) {
      setLocalError(errorText(err));
    } finally {
      setRecapturingKey(null);
    }
  }

  const displayedError = localError || error;
  const disabled = busy || saving;
  const showStorage = embeddedSection === "all" || embeddedSection === "storage";
  const showSettings = embeddedSection === "all" || embeddedSection === "settings";
  const isStandalone = embeddedSection === "all";

  const body = (
    <div className="lhv-settings-body">
      {showStorage && (
        <div className="visual-storage-section" aria-label="使用容量の内訳">
          <div className="project-sync-row-head lhv-settings-subhead">
            <h4>使用容量の内訳</h4>
            {storage && (
              <span className="meta">
                合計 {formatHistoryBytes(totalBytes)} · 画像 {formatHistoryBytes(visualMediaBytes)}
              </span>
            )}
          </div>

          {storage ? (
            <>
              {totalBytes > 0 && (
                <div
                  className="history-capacity-bar"
                  role="img"
                  aria-label="改変履歴本体・自動撮影画像・手動追加写真・サムネイルキャッシュの容量比率"
                >
                  {storageSegments.map((part) =>
                    part.bytes > 0 ? (
                      <span
                        key={part.key}
                        data-segment={part.key}
                        style={segmentStyle(part.colorVar, part.bytes)}
                        title={`${part.label}: ${formatHistoryBytes(part.bytes)}`}
                      />
                    ) : null,
                  )}
                </div>
              )}

              <dl className="history-capacity-legend lhv-settings-legend" aria-live="polite">
                {storageSegments.map((part) => (
                  <div key={part.key} data-storage-category={part.key} style={segmentStyle(part.colorVar)}>
                    <dt>{part.label}</dt>
                    <dd>{formatHistoryBytes(part.bytes)}</dd>
                  </div>
                ))}
              </dl>

              {showCleanupEstimate && (
                <div
                  className="history-capacity-note lhv-capacity-alert"
                  role="alert"
                  data-capacity-state="over-limit"
                >
                  <p>
                    <strong className="warn-text">画像容量が整理の目安 {draft.cleanupMib} MiB に達しました</strong>
                    {" "}· 現在 {formatHistoryBytes(visualMediaBytes)}。撮影や復元点の保存は続きます。画像は自動で削除されません。
                  </p>
                  {(storage.reclaimableVisualOnlyBytes ?? 0) > 0 && (
                    <p className="meta">
                      整理試算: 保護・お気に入り以外の見た目のみ記録
                      {typeof storage.reclaimableVisualOnlyCount === "number"
                        ? ` ${storage.reclaimableVisualOnlyCount} 件`
                        : ""}
                      で約 {formatHistoryBytes(storage.reclaimableVisualOnlyBytes ?? 0)} を整理候補にできます。
                    </p>
                  )}
                </div>
              )}

              {isOverWarnLimit && (
                <div
                  className="history-capacity-note lhv-capacity-alert"
                  role="status"
                  data-capacity-state="over-warn"
                >
                  <p>
                    <span className="warn-text">画像容量が警告値 {draft.warnLimitMib} MiB に達しています</span>
                    {" "}· 現在 {formatHistoryBytes(visualMediaBytes)}。画像は自動で削除されません。
                  </p>
                </div>
              )}

              <div className="row-actions lhv-settings-actions">
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy || clearingCache || !onClearCache || storage.cacheBytes <= 0}
                  onClick={() => void handleClearCache()}
                >
                  {clearingCache ? "キャッシュを削除中…" : "キャッシュのみクリア"}
                </button>
              </div>
              <p className="meta lhv-settings-footnote">
                キャッシュクリアは再生成できるサムネイルと表示用ミラーだけを削除します。復元点と元画像は消えません。
              </p>
            </>
          ) : (
            <div className="lhv-settings-stack">
              <p className="meta">容量内訳を取得中、またはまだ視覚記録がありません。</p>
            </div>
          )}
        </div>
      )}

      {showSettings && (
        <>
          <div className={`visual-capture-settings${showStorage ? " lhv-settings-divided" : ""}`}>
            {cameraUnavailableNotice && (
              <p className="history-capacity-note" role="status">
                {cameraUnavailableNotice}
              </p>
            )}

            <div className="project-sync-row-head">
              <div>
                <strong>作業中のバックアップの保持世代数</strong>
                <p className="meta lhv-settings-desc">
                  定期記録と自動撮影で共通です。次に新しい世代を作るとき、上限を超えた古い時点から整理します。
                  「履歴に残す」で保存した時点は対象外です。
                </p>
              </div>
              <select
                className="select-control"
                aria-label="作業中のバックアップの保持世代数"
                disabled={disabled}
                value={draft.workingBackupLimit}
                onChange={(e) => {
                  const workingBackupLimit = Number(e.currentTarget.value);
                  setDraft((prev) => ({ ...prev, workingBackupLimit }));
                }}
              >
                {backupChoices.map((n) => (
                  <option key={n} value={n}>{n.toLocaleString("ja-JP")}世代{n === 100 ? "（既定）" : ""}</option>
                ))}
                <option value={0}>無制限</option>
              </select>
            </div>

            <div className="project-sync-row-head">
              <div>
                <strong>自動撮影</strong>
                <p className="meta lhv-settings-desc">
                  保存後に全身と顔を撮影し、作業中のバックアップも作ります。
                </p>
              </div>
              <label className="switch-label">
                <input
                  type="checkbox"
                  role="switch"
                  aria-label="自動撮影を有効にする"
                  disabled={disabled}
                  checked={draft.enabled}
                  onChange={(e) => setDraft((prev) => ({ ...prev, enabled: e.target.checked }))}
                />
                <span>自動撮影を有効にする</span>
              </label>
            </div>

            <div className="project-sync-row-head">
              <div>
                <strong>非表示のアバターも撮影する</strong>
                <p className="meta lhv-settings-desc">
                  オフのときはシーン上で表示中のアバターだけを自動撮影します。衣装違いなどの非表示 Prefab もまとめて記録したいときにオンにします。
                </p>
              </div>
              <label className="switch-label">
                <input
                  type="checkbox"
                  role="switch"
                  aria-label="非表示のアバターも撮影する"
                  disabled={disabled || !draft.enabled}
                  checked={draft.captureInactiveAvatars}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, captureInactiveAvatars: e.target.checked }))
                  }
                />
                <span>非表示アバターも含める</span>
              </label>
            </div>

            <div className="lhv-settings-grid">
              <label className="field lhv-settings-field">
                <span>保存後の待機時間</span>
                <select
                  className="select-control"
                  aria-label="保存後の待機時間"
                  disabled={disabled || !draft.enabled}
                  value={draft.debounceSeconds}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      debounceSeconds: parsePositiveInt(e.target.value, prev.debounceSeconds),
                    }))
                  }
                >
                  {debounceChoices.map((sec) => (
                    <option key={sec} value={sec}>
                      {sec}秒
                    </option>
                  ))}
                </select>
                <span className="meta">編集が落ち着いてから撮影するまでの待ち時間</span>
              </label>

              <label className="field lhv-settings-field">
                <span>最小撮影間隔</span>
                <select
                  className="select-control"
                  aria-label="最小撮影間隔"
                  disabled={disabled || !draft.enabled}
                  value={draft.minIntervalSeconds}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      minIntervalSeconds: parsePositiveInt(e.target.value, prev.minIntervalSeconds),
                    }))
                  }
                >
                  {intervalChoices.map((sec) => (
                    <option key={sec} value={sec}>
                      {sec}秒
                    </option>
                  ))}
                </select>
              </label>

              <label className="field lhv-settings-field">
                <span>NDMF 評価モード</span>
                <select
                  className="select-control"
                  aria-label="NDMF 評価モード"
                  disabled={disabled || !draft.enabled}
                  value={draft.evalMode}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      evalMode: e.target.value as SelectableVisualEvalMode,
                    }))
                  }
                >
                  {EVAL_MODE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <span className="meta">隔離ビルド後は明示撮影・節目でのみ実行</span>
              </label>

              <label className="field lhv-settings-field">
                <span>撮影時の停止時間の上限目安</span>
                <span className="lhv-unit-input">
                  <input
                    type="number"
                    aria-label="撮影時の停止時間の上限目安（ms）"
                    min={100}
                    max={5000}
                    step={50}
                    disabled={disabled}
                    value={draft.maxFreezeMs}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        maxFreezeMs: parsePositiveInt(e.target.value, prev.maxFreezeMs),
                      }))
                    }
                  />
                  <span className="meta">ms</span>
                </span>
              </label>

              <label className="field lhv-settings-field">
                <span>画像容量の警告値</span>
                <span className="lhv-unit-input">
                  <input
                    type="number"
                    aria-label="画像容量の警告値（MiB）"
                    min={50}
                    step={50}
                    disabled={disabled}
                    value={draft.warnLimitMib}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        warnLimitMib: parsePositiveInt(e.target.value, prev.warnLimitMib),
                      }))
                    }
                  />
                  <span className="meta">MiB</span>
                </span>
              </label>

              <label className="field lhv-settings-field">
                <span>画像を整理する目安</span>
                <span className="lhv-unit-input">
                  <input
                    type="number"
                    aria-label="画像を整理する目安（MiB）"
                    min={100}
                    step={64}
                    disabled={disabled}
                    value={draft.cleanupMib}
                    onChange={(e) =>
                      setDraft((prev) => ({
                        ...prev,
                        cleanupMib: parsePositiveInt(e.target.value, prev.cleanupMib),
                      }))
                    }
                  />
                  <span className="meta">MiB</span>
                </span>
              </label>
            </div>

            {thresholdInverted && (
              <p className="meta error-text" role="alert">
                警告値 {draft.warnLimitMib} MiB は整理の目安 {draft.cleanupMib} MiB 以下にしてください。
              </p>
            )}

            <p className="history-capacity-note">
              整理の目安は警告と整理試算に使います。この容量を超えても撮影は続き、画像は自動で削除されません。Unity の停止時間が {draft.maxFreezeMs} ms を超過した場合は撮影頻度を自動調整します。
            </p>

            <div className="row-actions">
              <button
                type="button"
                className="button primary"
                disabled={disabled || thresholdInverted || !onSaveSettings}
                onClick={() => void handleSave()}
              >
                {saving ? "保存中…" : "設定を保存"}
              </button>
              {savedNotice && <span className="meta" role="status">{savedNotice}</span>}
            </div>
          </div>

          <div className="visual-framing-anchors lhv-settings-divided">
            <h4>アバターごとの基準構図</h4>
            <p className="meta">
              初回撮影時の基準構図を固定して比較のズレを防ぎます。衣装やアクセサリーが大きく変わった場合は、次回撮影で再調整できます。
            </p>
            {avatars.length === 0 ? (
              <p className="meta">検出されたアバターはまだありません。</p>
            ) : (
              <ul className="project-sync-list lhv-framing-list">
                {avatars.map((avatar) => (
                  <li key={avatar.avatarId} className="project-sync-row-head">
                    <div className="project-sync-row-title">
                      <strong>{avatar.displayName}</strong>
                      {avatar.isPrimary && <span className="badge new-file">代表</span>}
                      {avatar.lastActiveInScene === false && <span className="badge">非表示</span>}
                      <span className="badge">構図 Rev.{avatar.framingRevision}</span>
                      {avatar.hasOverflow && (
                        <span className="badge lhv-warn-label">画角はみ出し検出</span>
                      )}
                      {avatar.needsFramingReset && (
                        <span className="badge">次回撮影で再調整予定</span>
                      )}
                    </div>
                    <div className="row-actions">
                      {avatars.length > 1 && onSetPrimaryAvatar && (
                        <button
                          type="button"
                          className="button secondary"
                          disabled={busy || pinningAvatarId != null}
                          onClick={() => void handleSetPrimaryAvatar(avatar.avatarId, !avatar.isPrimary)}
                        >
                          {pinningAvatarId === avatar.avatarId
                            ? "更新中…"
                            : avatar.isPrimary
                              ? "代表固定を解除"
                              : "代表に設定"}
                        </button>
                      )}
                      {onRequestRecapture && (
                        <>
                          <button
                            type="button"
                            className="button secondary"
                            disabled={busy || recapturingKey != null}
                            onClick={() => void handleRequestRecapture(avatar.avatarId, "saved_assets")}
                          >
                            {recapturingKey === `${avatar.avatarId}:saved_assets`
                              ? "再撮影中…"
                              : "今すぐ再撮影"}
                          </button>
                          <button
                            type="button"
                            className="button secondary"
                            disabled={busy || recapturingKey != null}
                            onClick={() => void handleRequestRecapture(avatar.avatarId, "post_build")}
                          >
                            {recapturingKey === `${avatar.avatarId}:post_build`
                              ? "ビルド後撮影中…"
                              : "ビルド後を撮影"}
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="button secondary"
                        disabled={busy || resettingAvatarId === avatar.avatarId || !onResetFraming}
                        onClick={() => void handleResetFraming(avatar.avatarId)}
                      >
                        {resettingAvatarId === avatar.avatarId
                          ? "予約中…"
                          : "基準構図を次回撮影で再調整"}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}

      {displayedError && (
        <p className="meta error-text" role="alert">
          {displayedError}
        </p>
      )}
    </div>
  );

  if (!isStandalone) {
    return (
      <div className="visual-settings-panel is-embedded" aria-label={showSettings ? "自動撮影の設定" : "使用容量の内訳"}>
        {body}
      </div>
    );
  }

  return (
    <section
      className="project-sync-card history-capacity visual-settings-panel"
      aria-label="ビジュアル履歴の設定と使用容量"
    >
      <div className="project-sync-row-head">
        <div className="project-sync-row-title">
          <h3>自動撮影の設定と使用容量</h3>
          {showCleanupEstimate && <span className="badge lhv-warn-label">画像の整理目安に到達</span>}
          {isOverWarnLimit && <span className="badge lhv-warn-label">画像容量警告</span>}
        </div>
        <div className="row-actions">
          <button
            type="button"
            className="button secondary"
            aria-expanded={open}
            onClick={() => setOpen((prev) => !prev)}
          >
            {open ? "折りたたむ" : "設定と容量を開く"}
          </button>
          {onClose && (
            <button type="button" className="button secondary" onClick={onClose}>
              閉じる
            </button>
          )}
        </div>
      </div>

      {open && body}
    </section>
  );
}
