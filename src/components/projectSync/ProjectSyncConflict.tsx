import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import {
  CONFLICT_APPLYING,
  CONFLICT_LOADING,
  CONFLICT_MISSING,
  CONFLICT_NOTE,
  conflictConfirmText,
  conflictResultText,
  defaultTakeText,
  isProjectSyncTake as isTake,
  sideLines,
  type ProjectSyncChoice,
  type ProjectSyncConflictView,
  type ProjectSyncTake,
} from "../../projectSyncResolve";
import { progressTrackProps, type ProjectSyncProgressEvent } from "../../projectSyncProgress";
import { ProgressTrack, errorText } from "../../ui";
import { ProjectSyncDialog } from "./ProjectSyncDialog";

/** 解決・復帰・履歴の欄が、一覧の側から借りるもの。 */
export interface ProjectSyncResolveDeps {
  /** 行の操作を始める（ほかの操作が動いていれば false）。終わるまでどの行も押せない。 */
  begin: (path: string, text: string) => boolean;
  end: () => void;
  say: (text: string, ok?: boolean) => void;
  refreshSync: () => void;
  /** ほかの操作（取り込みとその確認のダイアログ・clone・設定の保存を含む）が動いているか。描画を待たずに分かる。 */
  isBusy: () => boolean;
  /** 確認のダイアログ。出している間はほかの操作を始めさせない（ほかの操作が動いていれば false）。 */
  confirm: (text: string) => Promise<boolean>;
}

/**
 * 競合の解決（同期エンジンの画面の競合の画面と同じ流れ）。ファイルごとに両方の側で何が起きたかを出し、
 * 片方だけの変更はエンジンが決めた側（`default_take`）で反映する。両方が変えたファイルは、すべて選ぶまで
 * 確定できない。確定（`conflict_apply`）は確認のあと 1 回だけ送り、結果の文を出す。
 */
export function ProjectSyncConflict({
  path,
  name,
  busy,
  deps,
  liveProgress = null,
  onClose,
}: {
  path: string;
  name: string;
  /** ほかの操作が動いている。 */
  busy: boolean;
  deps: ProjectSyncResolveDeps;
  liveProgress?: ProjectSyncProgressEvent | null;
  onClose: () => void;
}) {
  const [view, setView] = useState<ProjectSyncConflictView | null>(null);
  // ファイルのパスは同期相手から届くので、普通のオブジェクトのキーにしない（`constructor` などの
  // 名前で継承した値が「選んだ」扱いにならないように Map で持つ）。
  const [choices, setChoices] = useState<ReadonlyMap<string, ProjectSyncTake>>(() => new Map());
  const [progress, setProgress] = useState(CONFLICT_LOADING);
  const [error, setError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const live = useRef({ applying: false, choices: new Map() as ReadonlyMap<string, ProjectSyncTake> });
  live.current.choices = choices;
  const { say } = deps;

  useEffect(() => {
    let alive = true;
    setView(null);
    setChoices(new Map());
    setError(null);
    setProgress(CONFLICT_LOADING);
    api.projectSyncConflictView(path).then(
      (next) => {
        if (!alive) return;
        setView(next);
        setProgress("");
      },
      (err: unknown) => {
        if (!alive) return;
        say(errorText(err), false);
        onClose();
      },
    );
    return () => { alive = false; };
  }, [path, say, onClose]);

  const conflicts = view?.files.filter((file) => file.conflict) ?? [];
  const locked = busy || applying || !view;

  function choose(file: string, take: ProjectSyncTake) {
    if (live.current.applying) return;
    if (!isTake(take)) return;
    setChoices((current) => new Map(current).set(file, take));
  }

  function chooseAll(take: ProjectSyncTake) {
    if (live.current.applying) return;
    if (!isTake(take)) return;
    setChoices(new Map(conflicts.map((file) => [file.path, take])));
  }

  async function apply() {
    if (live.current.applying || !view || deps.isBusy()) return;
    const picked: ProjectSyncChoice[] = conflicts.flatMap((file) => {
      const take = live.current.choices.get(file.path);
      return isTake(take) ? [{ path: file.path, take }] : [];
    });
    if (picked.length < conflicts.length) {
      setError(CONFLICT_MISSING);
      return;
    }
    if (!await deps.confirm(conflictConfirmText(name, view, picked))) return;
    if (live.current.applying || !deps.begin(path, CONFLICT_APPLYING)) return;
    live.current.applying = true;
    setApplying(true);
    setError(null);
    setProgress(CONFLICT_APPLYING);
    try {
      const report = await api.projectSyncConflictApply(path, picked);
      const result = conflictResultText(report);
      if (result.done) {
        say(result.text, result.ok);
        onClose();
      } else {
        setError(result.text);
      }
    } catch (err) {
      // 選んだ内容は残し、もう一度押せるようにする。
      setError(errorText(err));
    } finally {
      live.current.applying = false;
      setApplying(false);
      setProgress("");
      deps.end();
      deps.refreshSync();
    }
  }

  const resolvable = view?.phase === "paused-conflict";
  const undecided = conflicts.filter((file) => !isTake(choices.get(file.path))).length;

  return (
    <ProjectSyncDialog
      id="project-sync-conflict"
      titleId="project-sync-conflict-title"
      title={`競合の解決：${name}`}
      size="wide"
      busy={applying || !view}
      canClose={!applying}
      onClose={onClose}
      footer={(
        <div className="project-sync-dialog-foot-stack">
          <div className="project-sync-dialog-progress">
            <p className="note-strong" id="project-sync-conflict-progress" role="status" aria-live="polite">{progress}</p>
            {progress && <ProgressTrack {...progressTrackProps(applying ? liveProgress : null, progress)} />}
            {applying && liveProgress?.detail && (
              <p className="meta project-sync-progress-detail">{liveProgress.detail}</p>
            )}
          </div>
          <div className="row-actions">
            <button className="button secondary" type="button" id="project-sync-conflict-all-local" disabled={locked || !conflicts.length} onClick={() => chooseAll("local")}>
              すべてこの PC を採用
            </button>
            <button className="button secondary" type="button" id="project-sync-conflict-all-remote" disabled={locked || !conflicts.length} onClick={() => chooseAll("remote")}>
              すべて相手を採用
            </button>
            <button className="button primary" type="button" id="project-sync-conflict-apply" disabled={locked || !resolvable || undecided > 0} onClick={() => void apply()}>
              この内容で確定
            </button>
            <button className="button secondary" type="button" id="project-sync-conflict-close" disabled={applying} onClick={onClose}>
              閉じる
            </button>
          </div>
        </div>
      )}
    >
      <p className="meta">{CONFLICT_NOTE}</p>
      {view && !resolvable && <p className="note-strong">{view.message || "いま解決できる競合はありません"}</p>}
      {view?.branch && <p className="meta">{`バックアップ用ブランチ：${view.branch}`}</p>}
      <ul className="project-sync-conflict-files" id="project-sync-conflict-body" aria-label="競合しているファイル">
        {view?.files.map((file, index) => (
          <li key={file.path} className="project-sync-conflict-file" data-path={file.path} data-conflict={file.conflict ? "true" : "false"}>
            <strong className="project-sync-path">{file.path}</strong>
            <div className="project-sync-sides">
              <div className="project-sync-side">{sideLines(file.local, "この PC").map((line) => <p key={line}>{line}</p>)}</div>
              <div className="project-sync-side">{sideLines(file.remote, "相手").map((line) => <p key={line}>{line}</p>)}</div>
            </div>
            {file.conflict ? (
              <fieldset className="project-sync-take" disabled={locked} aria-label={`${file.path} の採用`}>
                <legend>採用</legend>
                {(["local", "remote"] as const).map((take) => (
                  <label key={take} className="check">
                    <input
                      type="radio"
                      name={`project-sync-take-${index}`}
                      value={take}
                      data-path={file.path}
                      checked={choices.get(file.path) === take}
                      disabled={locked}
                      onChange={() => choose(file.path, take)}
                    />
                    {take === "local" ? "この PC" : "相手"}
                  </label>
                ))}
              </fieldset>
            ) : (
              <p className="meta project-sync-default-take">{`採用：${defaultTakeText(file.default_take)}`}</p>
            )}
          </li>
        ))}
      </ul>
      {resolvable && undecided > 0 && (
        <p className="meta" id="project-sync-conflict-undecided">{`まだ選んでいないファイルが ${undecided} 件あります。すべて選ぶと確定できます。`}</p>
      )}
      {error && (
        <div className="project-sync-dialog-alert" id="project-sync-conflict-error" role="alert">
          {error.split("\n").map((line, index) => (
            <p key={`${index}-${line}`} className="note-strong error-text">{line}</p>
          ))}
        </div>
      )}
    </ProjectSyncDialog>
  );
}
