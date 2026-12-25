import { useEffect, useRef, useState } from "react";
import { api, chooseFolder } from "../../api";
import { setLeaveGuard } from "../../leaveGuard";
import { normalizeHistoryPathKey, type TrackedProjectRecord } from "../../localHistory";
import { errorText, ProgressTrack } from "../../ui";
import type { HistorySettings } from "../LocalHistorySettings";
import { SetDialogFrame } from "../SetDialogFrame";
import { SettingRow } from "../SettingRow";

type Plan = {
  destination: string;
  // null は現在の既定先への移動のみ。空文字は標準に戻す設定値。
  patch: string | null;
  candidates: (TrackedProjectRecord & { storePath: string })[];
  unavailable: number;
  loadError?: string;
};

async function preparePlan(destination: string, patch: string | null): Promise<Plan> {
  const plan: Plan = { destination, patch, candidates: [], unavailable: 0 };
  try {
    const { projects } = await api.localHistoryTrackedProjects();
    const target = normalizeHistoryPathKey(destination);
    for (const project of projects) {
      const { storePath, state } = project;
      if (!storePath || (state !== "active" && state !== "paused")) {
        plan.unavailable++;
        continue;
      }
      const key = normalizeHistoryPathKey(storePath);
      if (key.slice(0, key.lastIndexOf("\\")) !== target) {
        plan.candidates.push({ ...project, storePath });
      }
    }
  } catch (err) {
    plan.loadError = errorText(err);
  }
  return plan;
}

export function HistoryStorageSettings({ history }: { history: HistorySettings }) {
  const { status, busy, setBusy, saveRoot, onFail } = history;
  const [plan, setPlan] = useState<Plan | null>(null);
  if (!status?.supported || !status.standardHistoryRoot) return null;
  const { historyRoot, standardHistoryRoot, enabled } = status;

  async function choose(action: "choose" | "reset" | "move") {
    if (busy || plan) return;
    setBusy(true);
    try {
      let patch: string | null = null;
      if (action === "choose") {
        patch = await chooseFolder("改変履歴の既定のバックアップ先を選択");
        if (!patch || normalizeHistoryPathKey(patch) === normalizeHistoryPathKey(historyRoot)) return;
        if (normalizeHistoryPathKey(patch) === normalizeHistoryPathKey(standardHistoryRoot)) patch = "";
      } else if (action === "reset") {
        patch = "";
      }
      if (!enabled) {
        if (patch !== null) await saveRoot(patch);
        return;
      }
      const destination = patch === null ? historyRoot : patch || standardHistoryRoot;
      setPlan(await preparePlan(destination, patch));
    } catch (err) {
      onFail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingRow id="settings-unity-history-root" label="既定のバックアップ先" stacked
      help="新しく記録を始めるプロジェクトの既定の保存先です。開始時に個別の場所も選べます。"
      note={<span className="project-sync-path" aria-live="polite">{historyRoot}</span>}>
      <div className="lhv-settings-stack">
        <div className="row-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={() => void choose("choose")}>
            既定の保存先を変更…
          </button>
          {historyRoot !== standardHistoryRoot && (
            <button type="button" className="button secondary" disabled={busy}
              title={standardHistoryRoot} onClick={() => void choose("reset")}>標準に戻す</button>
          )}
          {enabled && (
            <button type="button" className="text-link" disabled={busy} onClick={() => void choose("move")}>
              既存の履歴をまとめて移動…
            </button>
          )}
        </div>
        {!enabled && <p className="meta">既存の履歴を移動するには、上の「改変履歴を使う」をオンにしてください。</p>}
        {plan && <MoveDialog plan={plan} onSave={saveRoot} onClose={() => setPlan(null)} />}
      </div>
    </SettingRow>
  );
}

function MoveDialog({ plan, onSave, onClose }: {
  plan: Plan;
  onSave: HistorySettings["saveRoot"];
  onClose: () => void;
}) {
  const { candidates, destination, patch, unavailable, loadError } = plan;
  const [selected, setSelected] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [current, setCurrent] = useState(0);
  const [report, setReport] = useState<{ moved: number; notes: string[] } | null>(null);
  const stop = useRef(false);
  const [stopping, setStopping] = useState(false);
  const targets = candidates.filter((project) => selected.includes(project.trackingId));
  const all = targets.length === candidates.length;
  const changing = patch !== null;

  useEffect(() => {
    if (saving) return setLeaveGuard(() => false);
  }, [saving]);

  async function apply() {
    if (saving || report || (!changing && !targets.length)) return;
    setSaving(true);
    setError("");
    try {
      // 設定が保存できなかった場合は、履歴の移動を始めない。
      if (patch !== null) await onSave(patch);
      if (!targets.length) {
        onClose();
        return;
      }
      let moved = 0;
      const notes: string[] = [];
      // 各ストアのロック・コピー検証・参照切替・元データの削除は個別移動と同じ Rust 処理。
      for (const [index, project] of targets.entries()) {
        if (stop.current) break;
        setCurrent(index + 1);
        try {
          const result = await api.localHistoryMoveStore(project.storePath, destination);
          moved++;
          if (result.warning) notes.push(`${project.displayName}　${result.warning}`);
        } catch (err) {
          notes.push(`${project.displayName} を移動できませんでした。${errorText(err)}`);
        }
      }
      setReport({ moved, notes });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <SetDialogFrame className="lhv-move-dialog" closeDisabled={saving} onClose={onClose}
      title={report ? "履歴の移動結果" : changing ? "既定のバックアップ先を変更" : "既存の履歴をまとめて移動"}>
      <div className="lhv-settings-stack">
        <p className="project-sync-path">{destination}</p>
        {report ? (
          <>
            <p role="status">{changing && "既定の保存先を変更しました。"}{targets.length} 件中 {report.moved} 件を移動しました。</p>
            {current < targets.length && <p>残り {targets.length - current} 件は移動を開始していません。</p>}
            {report.notes.map((note, index) => <p key={index} role="alert" className="error-text">{note}</p>)}
          </>
        ) : saving ? (
          <>
            <p role="status">{current ? `${current} / ${targets.length} 件　${targets[current - 1].displayName} を移動中…` : "保存先を設定中…"}</p>
            <ProgressTrack current={Math.max(0, current - 1)} total={targets.length} label="履歴の移動" />
          </>
        ) : (
          <>
            {loadError ? <p role="alert" className="error-text">移動対象を確認できませんでした。{loadError}</p>
              : candidates.length === 0 ? <p>この場所に移動できる履歴はありません。</p>
              : <>
                <div className="project-sync-row-head">
                  <strong>{changing ? "既存の履歴も移動しますか？" : "移動するプロジェクト"}　{targets.length} / {candidates.length} 件</strong>
                  <button type="button" className="text-link"
                    onClick={() => setSelected(all ? [] : candidates.map((p) => p.trackingId))}>
                    {all ? "選択を解除" : "すべて選択"}
                  </button>
                </div>
                <div className="set-options">
                  {candidates.map(({ trackingId, displayName, storePath, state }) => (
                    <label key={trackingId}>
                      <input type="checkbox" checked={selected.includes(trackingId)}
                        onChange={(event) => setSelected(event.target.checked
                          ? [...selected, trackingId] : selected.filter((id) => id !== trackingId))} />
                      <span>{displayName}{state === "paused" && "　一時停止中"}<small>{storePath}</small></span>
                    </label>
                  ))}
                </div>
                {targets.length ? (
                  <p>Unity を閉じてください。選んだ履歴・作業中のバックアップ・画像を順番にコピーし、検証後に元の履歴フォルダを削除します。プロジェクト本体は移動しません。</p>
                ) : changing && <p className="meta">選択しなければ、既存の履歴は今の場所に残ります。</p>}
              </>}
            {unavailable > 0 && <p className="meta">初回保存や再紐付けなどの確認が必要な {unavailable} 件は対象外です。</p>}
            {error && <p role="alert" className="error-text">{error}</p>}
          </>
        )}
      </div>
      <footer>
        {report ? <button type="button" className="button primary" onClick={onClose}>閉じる</button>
          : saving ? current < targets.length && (
            <button type="button" className="button secondary" disabled={stopping}
              onClick={() => { stop.current = true; setStopping(true); }}>
              {stopping ? "停止しています…" : "この項目の後で停止"}
            </button>
          ) : <>
            <button type="button" className="button secondary" onClick={onClose}>キャンセル</button>
            {(changing || candidates.length > 0) && (
              <button type="button" className="button primary" disabled={!changing && !targets.length} onClick={() => void apply()}>
                {targets.length ? `${changing ? "変更して " : ""}${targets.length} 件を移動` : changing ? "既定のみ変更" : "移動する"}
              </button>
            )}
          </>}
      </footer>
    </SetDialogFrame>
  );
}
