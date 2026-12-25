import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import {
  RECOVER_GONE,
  RECOVER_NOTE,
  RECOVER_RECORD_NOTE,
  RECOVER_RETRY_NOTE,
  RECOVER_UNITY_OPEN,
  recoverConfirmText,
  recoverProgress,
  recoverResultText,
  type ProjectSyncRecoverView,
} from "../../projectSyncResolve";
import { progressTrackProps, type ProjectSyncProgressEvent } from "../../projectSyncProgress";
import { ProgressTrack, errorText } from "../../ui";
import type { ProjectSyncResolveDeps } from "./ProjectSyncConflict";
import { ProjectSyncDialog } from "./ProjectSyncDialog";

/**
 * 同期の途中で Unity が開かれたときの復帰（同期エンジンの画面の復帰の画面と同じ流れ）。
 * 「同期をやり直す」か「この状態を記録する」を選ぶ。やり直しは確認なしで、記録は確認のあとで行う。
 * Unity が開いている間は、どちらもエンジンが断る
 * （ボタンは押せるままにして、断った理由をそのまま出す）。終わらなかったときは画面を閉じない。
 */
export function ProjectSyncRecover({
  path,
  name,
  busy,
  deps,
  liveProgress = null,
  onClose,
}: {
  path: string;
  name: string;
  busy: boolean;
  deps: ProjectSyncResolveDeps;
  liveProgress?: ProjectSyncProgressEvent | null;
  onClose: () => void;
}) {
  const [view, setView] = useState<ProjectSyncRecoverView | null>(null);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const { say } = deps;

  useEffect(() => {
    let alive = true;
    setView(null);
    setError(null);
    api.projectSyncRecoverView(path).then(
      (next) => { if (alive) setView(next); },
      (err: unknown) => {
        if (!alive) return;
        say(errorText(err), false);
        onClose();
      },
    );
    return () => { alive = false; };
  }, [path, say, onClose]);

  async function run(choice: "retry" | "record") {
    if (runningRef.current || !view || deps.isBusy()) return;
    // 「同期をやり直す」は何度行っても同じ結果になるので、確認を出さずに始める。ここから `begin` までに
    // await を挟まないので、押したその場で操作中の印（`runningRef` と共有の busy）が立ち、続けて押されても
    // 2 回目は止まる。ほかの操作（確認のダイアログを含む）が動いている間は、上の検査と `begin` が断る。
    // 「この状態を記録する」は、いまの内容をこのPCの変更として記録して送るので、確認のあとだけ行う。
    if (choice === "record") {
      const count = view.changes.length + (view.more_changes || 0);
      if (!await deps.confirm(recoverConfirmText(name, count))) return;
    }
    const text = recoverProgress(choice);
    if (runningRef.current || !deps.begin(path, text)) return;
    runningRef.current = true;
    setRunning(true);
    setError(null);
    setProgress(text);
    try {
      const report = await api.projectSyncRecoverOpen(path, choice);
      const result = recoverResultText(choice, report);
      if (result.ok) {
        say(result.text, true);
        onClose();
      } else {
        setError(result.text);
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      runningRef.current = false;
      setRunning(false);
      setProgress("");
      deps.end();
      deps.refreshSync();
    }
  }

  const changes = [...(view?.changes ?? [])];
  if (view?.more_changes) changes.push(`ほか ${view.more_changes} 件`);
  const locked = busy || running || !view || !view.open_unsynced;

  return (
    <ProjectSyncDialog
      id="project-sync-recover"
      titleId="project-sync-recover-title"
      title={`同期の途中で Unity が開かれました：${name}`}
      size="compact"
      busy={running || !view}
      canClose={!running}
      onClose={onClose}
      footer={(
        <div className="project-sync-dialog-foot-stack">
          <div className="project-sync-dialog-progress">
            <p className="note-strong" id="project-sync-recover-progress" role="status" aria-live="polite">{progress}</p>
            {progress && <ProgressTrack {...progressTrackProps(running ? liveProgress : null, progress)} />}
            {running && liveProgress?.detail && (
              <p className="meta project-sync-progress-detail">{liveProgress.detail}</p>
            )}
          </div>
          <div className="row-actions">
            <button className="button primary" type="button" id="project-sync-recover-retry" disabled={locked} onClick={() => void run("retry")}>
              同期をやり直す
            </button>
            <button className="button secondary" type="button" id="project-sync-recover-record" disabled={locked} onClick={() => void run("record")}>
              この状態を記録する
            </button>
            <button className="button secondary" type="button" id="project-sync-recover-close" disabled={running} onClick={onClose}>
              閉じる
            </button>
          </div>
        </div>
      )}
    >
      <p className="meta">{RECOVER_NOTE}</p>
      <ul className="project-sync-lines">
        <li>{RECOVER_RETRY_NOTE}</li>
        <li>{RECOVER_RECORD_NOTE}</li>
      </ul>
      <div className="project-sync-plan" id="project-sync-recover-body">
        {!view && (
          <div className="project-sync-dialog-progress">
            <p className="meta" role="status">読み込んでいます…</p>
            <ProgressTrack current={0} total={0} label="読み込んでいます" />
          </div>
        )}
        {view && !view.open_unsynced && <p className="note-strong">{RECOVER_GONE}</p>}
        {view?.unity_open && <p className="note-strong error-text" id="project-sync-recover-unity-open">{RECOVER_UNITY_OPEN}</p>}
        {view && changes.length > 0 && (
          <>
            <h4>この PC の変更</h4>
            <p className="meta">「この状態を記録する」で以下の変更が記録されます。</p>
            <ul className="project-sync-lines">{changes.map((line, index) => <li key={`${index}-${line}`}>{line}</li>)}</ul>
          </>
        )}
        {view && changes.length === 0 && <p className="meta">この PC に未記録の変更はありません。</p>}
      </div>
      {error && (
        <div className="project-sync-dialog-alert" id="project-sync-recover-error" role="alert">
          {error.split("\n").map((line, index) => (
            <p key={`${index}-${line}`} className="note-strong error-text">{line}</p>
          ))}
        </div>
      )}
    </ProjectSyncDialog>
  );
}
