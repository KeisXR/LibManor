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
  movingStore?: boolean;
  onSaveSettings?: (next: VisualSettings) => void | Promise<void>;
  onClearCache?: () => void | Promise<void>;
  onResetFraming?: (avatarId: string) => void | Promise<void>;
  onSetPrimaryAvatar?: (avatarId: string, isPrimary: boolean) => void | Promise<void>;
  onRequestRecapture?: (avatarId: string, evalMode?: "saved_assets" | "post_build") => void | Promise<void>;
  onMoveStore?: () => void | Promise<void>;
  onClose?: () => void;
}

const MIB = 1024 * 1024;

export const DEFAULT_VISUAL_SETTINGS: VisualSettings = {
  enabled: true,
  captureInactiveAvatars: false,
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
  { value: "saved_assets", label: "保存済み素材（標準・高速）" },
  { value: "post_build", label: "隔離ビルド後（MA/NDMF 反映）" },
];

interface DraftSettings {
  enabled: boolean;
  captureInactiveAvatars: boolean;
  debounceSeconds: number;
  minIntervalSeconds: number;
  evalMode: SelectableVisualEvalMode;
  warnLimitMib: number;
  hardLimitMib: number;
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
    debounceSeconds: Number.isFinite(src.debounceSeconds) && src.debounceSeconds > 0
      ? Math.round(src.debounceSeconds)
      : DEFAULT_VISUAL_SETTINGS.debounceSeconds,
    minIntervalSeconds: Number.isFinite(src.minIntervalSeconds) && src.minIntervalSeconds > 0
      ? Math.round(src.minIntervalSeconds)
      : DEFAULT_VISUAL_SETTINGS.minIntervalSeconds,
    evalMode: src.evalMode === "post_build" ? "post_build" : "saved_assets",
    warnLimitMib: Math.max(1, Math.round(warnBytes / MIB)),
    hardLimitMib: Math.max(1, Math.round(maxBytes / MIB)),
    maxFreezeMs: Number.isFinite(freezeMs) && freezeMs > 0 ? Math.round(freezeMs) : 500,
    keepProtectedAndStarred: src.keepProtectedAndStarred ?? true,
  };
}

function fromDraft(draft: DraftSettings): VisualSettings {
  return {
    enabled: draft.enabled,
    captureInactiveAvatars: draft.captureInactiveAvatars,
    debounceSeconds: draft.debounceSeconds,
    minIntervalSeconds: draft.minIntervalSeconds,
    evalMode: draft.evalMode,
    warnBytes: draft.warnLimitMib * MIB,
    maxBytes: draft.hardLimitMib * MIB,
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
 * プロジェクト単位のビジュアル改変履歴設定・4 分離容量内訳パネル。
 * `HistoryCapacity`（LocalHistoryTimeline.tsx）と同じカード・凡例スタイルに従い、
 * 撮影頻度・NDMF 評価モード・容量警告/上限・Unity 停止時間上限（maxFreezeMs）・
 * キャッシュ削除・アバターごとの基準構図再調整を提供する。
 */
export function VisualSettingsPanel({
  settings,
  storage = null,
  avatars = [],
  busy = false,
  error = null,
  defaultOpen = true,
  movingStore = false,
  onSaveSettings,
  onClearCache,
  onResetFraming,
  onSetPrimaryAvatar,
  onRequestRecapture,
  onMoveStore,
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
          label: "改変履歴本体（復元点）",
          bytes: Math.max(0, storage.historyBodyBytes),
          colorVar: "var(--account-blue)",
        },
        {
          key: "auto",
          label: "自動撮影画像（比較用）",
          bytes: Math.max(0, storage.autoCaptureBytes),
          colorVar: "var(--account-teal)",
        },
        {
          key: "manual",
          label: "手動追加写真（アルバム）",
          bytes: Math.max(0, storage.manualPhotoBytes),
          colorVar: "var(--account-purple)",
        },
        {
          key: "cache",
          label: "サムネイルキャッシュ（再生成可）",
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
  const hardLimitBytes = draft.hardLimitMib * MIB;
  const isOverHardLimit = Boolean(
    storage && (storage.overMaxLimit || (hardLimitBytes > 0 && visualMediaBytes >= hardLimitBytes)),
  );
  const isOverWarnLimit = Boolean(
    !isOverHardLimit &&
      storage &&
      (storage.overWarnLimit || (warnThresholdBytes > 0 && visualMediaBytes >= warnThresholdBytes)),
  );
  const thresholdInverted = draft.warnLimitMib > draft.hardLimitMib;

  async function handleSave() {
    if (!onSaveSettings || busy || saving || thresholdInverted) return;
    setSaving(true);
    setLocalError(null);
    setSavedNotice(null);
    try {
      await onSaveSettings(fromDraft(draft));
      setSavedNotice("ビジュアル履歴の設定を保存しました。");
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

  async function handleMoveStore() {
    if (!onMoveStore || busy || movingStore) return;
    setLocalError(null);
    setSavedNotice(null);
    try {
      await onMoveStore();
    } catch (err) {
      setLocalError(errorText(err));
    }
  }

  const displayedError = localError || error;
  const disabled = busy || saving;

  return (
    <section
      className="project-sync-card history-capacity visual-settings-panel"
      aria-label="ビジュアル履歴の設定と使用容量"
    >
      <div className="project-sync-row-head">
        <div className="project-sync-row-title">
          <h3>ビジュアル履歴の設定と使用容量</h3>
          {isOverHardLimit && <span className="badge attention">画像容量上限を超過</span>}
          {isOverWarnLimit && <span className="badge attention">画像容量警告</span>}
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

      {open && (
        <div className="visual-settings-body" style={{ display: "grid", gap: "var(--space-4)", marginTop: "var(--space-3)" }}>
          {/* 4-way capacity breakdown */}
          <div className="visual-storage-section" aria-label="使用容量の4分離内訳">
            <div className="project-sync-row-head" style={{ marginBottom: "var(--space-2)" }}>
              <h4>使用容量の内訳（4 分離）</h4>
              {storage && (
                <span className="meta">
                  合計 {formatHistoryBytes(totalBytes)}（画像合計 {formatHistoryBytes(visualMediaBytes)}）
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

                <dl className="history-capacity-legend" aria-live="polite" style={{ marginTop: "var(--space-3)" }}>
                  {storageSegments.map((part) => (
                    <div key={part.key} data-storage-category={part.key} style={segmentStyle(part.colorVar)}>
                      <dt>{part.label}</dt>
                      <dd>{formatHistoryBytes(part.bytes)}</dd>
                    </div>
                  ))}
                </dl>

                {isOverHardLimit && (
                  <div
                    className="history-capacity-note"
                    role="alert"
                    data-capacity-state="over-limit"
                    style={{ marginTop: "var(--space-3)", borderLeft: "3px solid var(--warn)" }}
                  >
                    <p style={{ margin: 0 }}>
                      <strong>画像容量が上限（{draft.hardLimitMib} MiB）を超過しています</strong>
                      （現在 {formatHistoryBytes(visualMediaBytes)}）。自動物理削除は行いません。上限を変更するか、不要な「見た目のみ」記録を整理してください。復元点の保存は継続します。
                    </p>
                    {(storage.reclaimableVisualOnlyBytes ?? 0) > 0 && (
                      <p className="meta" style={{ margin: "var(--space-1) 0 0" }}>
                        整理試算: 保護・お気に入り以外の「見た目のみ」記録
                        {typeof storage.reclaimableVisualOnlyCount === "number"
                          ? `（${storage.reclaimableVisualOnlyCount} 件）`
                          : ""}
                        で約 {formatHistoryBytes(storage.reclaimableVisualOnlyBytes ?? 0)} を整理候補にできます。
                      </p>
                    )}
                  </div>
                )}

                {isOverWarnLimit && (
                  <div
                    className="history-capacity-note"
                    role="status"
                    data-capacity-state="over-warn"
                    style={{ marginTop: "var(--space-3)", borderLeft: "3px solid var(--warn)" }}
                  >
                    <p style={{ margin: 0 }}>
                      画像容量が警告値（{draft.warnLimitMib} MiB）に達しています（現在 {formatHistoryBytes(visualMediaBytes)}）。自動物理削除は行いません。
                    </p>
                  </div>
                )}

                <div className="row-actions" style={{ marginTop: "var(--space-3)" }}>
                  <button
                    type="button"
                    className="button secondary"
                    disabled={busy || clearingCache || !onClearCache || storage.cacheBytes <= 0}
                    onClick={() => void handleClearCache()}
                  >
                    {clearingCache ? "キャッシュを削除中…" : "キャッシュのみクリア"}
                  </button>
                  {onMoveStore && (
                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy || movingStore}
                      onClick={() => void handleMoveStore()}
                    >
                      {movingStore ? "保存先フォルダを移動中…" : "保存先フォルダを移動…（L07）"}
                    </button>
                  )}
                  <span className="meta">
                    サムネイルと表示用ミラーキャッシュのみ削除します（復元点と元画像は消えません）。
                  </span>
                </div>
              </>
            ) : (
              <div style={{ display: "grid", gap: "var(--space-2)" }}>
                <p className="meta" style={{ margin: 0 }}>
                  容量内訳を取得中、またはまだ視覚記録がありません。
                </p>
                {onMoveStore && (
                  <div className="row-actions">
                    <button
                      type="button"
                      className="button secondary"
                      disabled={busy || movingStore}
                      onClick={() => void handleMoveStore()}
                    >
                      {movingStore ? "保存先フォルダを移動中…" : "保存先フォルダを移動…（L07）"}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Capture & retention settings */}
          <div
            className="visual-capture-settings"
            style={{
              display: "grid",
              gap: "var(--space-3)",
              borderTop: "1px solid var(--divider)",
              paddingTop: "var(--space-3)",
            }}
          >
            <div className="project-sync-row-head">
              <div>
                <strong>自動撮影</strong>
                <p className="meta" style={{ margin: "2px 0 0" }}>
                  保存や復元点作成時にアバターの正面全身・顔アップを隔離撮影します。ワールド専用プロジェクトでは自動的にスキップされます。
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
                <strong>非表示（Inactive）のアバターも撮影する</strong>
                <p className="meta" style={{ margin: "2px 0 0" }}>
                  オフのときはシーン上で表示中（Active）のアバターだけを自動撮影します。衣装違いなどの非表示 Prefab もまとめて記録したいときにオンにします。
                </p>
              </div>
              <label className="switch-label">
                <input
                  type="checkbox"
                  role="switch"
                  aria-label="非表示（Inactive）のアバターも撮影する"
                  disabled={disabled || !draft.enabled}
                  checked={draft.captureInactiveAvatars}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, captureInactiveAvatars: e.target.checked }))
                  }
                />
                <span>非表示アバターも含める</span>
              </label>
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
                gap: "var(--space-3)",
              }}
            >
              <label className="field" style={{ display: "grid", gap: "var(--space-1)" }}>
                <span>保存後の待機時間（デバウンス）</span>
                <select
                  className="select-control"
                  aria-label="保存後の待機時間（デバウンス）"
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
              </label>

              <label className="field" style={{ display: "grid", gap: "var(--space-1)" }}>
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

              <label className="field" style={{ display: "grid", gap: "var(--space-1)" }}>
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

              <label className="field" style={{ display: "grid", gap: "var(--space-1)" }}>
                <span>Unity 停止時間の上限目安（maxFreezeMs / ms）</span>
                <input
                  type="number"
                  aria-label="Unity 停止時間の上限目安（ms）"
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
              </label>

              <label className="field" style={{ display: "grid", gap: "var(--space-1)" }}>
                <span>画像容量の警告値（MiB）</span>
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
              </label>

              <label className="field" style={{ display: "grid", gap: "var(--space-1)" }}>
                <span>画像容量の上限値（MiB）</span>
                <input
                  type="number"
                  aria-label="画像容量の上限値（MiB）"
                  min={100}
                  step={64}
                  disabled={disabled}
                  value={draft.hardLimitMib}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      hardLimitMib: parsePositiveInt(e.target.value, prev.hardLimitMib),
                    }))
                  }
                />
              </label>
            </div>

            {thresholdInverted && (
              <p className="meta error-text" role="alert">
                警告値（{draft.warnLimitMib} MiB）は上限値（{draft.hardLimitMib} MiB）以下にしてください。
              </p>
            )}

            <p className="history-capacity-note" style={{ margin: 0 }}>
              自動物理削除は行いません。上限超過時は警告と整理試算を表示します。Unity メインスレッド停止時間が {draft.maxFreezeMs} ms を超過した場合は撮影頻度を自動調整します。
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

          {/* Framing anchor reset per avatar */}
          <div
            className="visual-framing-anchors"
            style={{
              display: "grid",
              gap: "var(--space-2)",
              borderTop: "1px solid var(--divider)",
              paddingTop: "var(--space-3)",
            }}
          >
            <h4 style={{ margin: 0 }}>アバターごとの基準構図</h4>
            <p className="meta" style={{ margin: 0 }}>
              初回撮影時の基準構図を固定して比較のズレを防ぎます。衣装やアクセサリーが大きく変わった場合は、次回撮影で再調整できます。
            </p>
            {avatars.length === 0 ? (
              <p className="meta" style={{ margin: 0 }}>検出されたアバターはまだありません。</p>
            ) : (
              <ul className="project-sync-list" style={{ marginTop: 0 }}>
                {avatars.map((avatar) => (
                  <li key={avatar.avatarId} className="project-sync-row-head">
                    <div className="project-sync-row-title">
                      <strong>{avatar.displayName}</strong>
                      {avatar.isPrimary && <span className="badge new-file">代表</span>}
                      {avatar.lastActiveInScene === false && <span className="badge">非表示</span>}
                      <span className="badge">構図 Rev.{avatar.framingRevision}</span>
                      {avatar.hasOverflow && (
                        <span className="badge attention">画角はみ出し検出</span>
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

          {displayedError && (
            <p className="meta error-text" role="alert" style={{ margin: 0 }}>
              {displayedError}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
