import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import {
  NAME_REPAIR_NOTES,
  NAME_REPAIRING,
  candidateLabel,
  kindLabel,
  metaLabel,
  nameChoices,
  nameRepairConfirmText,
  nameRepairReady,
  nameRepairResultText,
  type ProjectSyncNameRepairPlan,
} from "../../projectSyncNames";
import { ProgressTrack, errorText } from "../../ui";
import type { ProjectSyncResolveDeps } from "./ProjectSyncConflict";
import { ProjectSyncDialog } from "./ProjectSyncDialog";

/**
 * 同じ名前に見えるファイル（濁点などの文字コード・大文字小文字だけが違う名前）をまとめる。
 * 確認（`name_repair_view`）を出し、中身が違うものは残す方を選ばせ、確認のダイアログのあと 1 回だけ
 * `name_repair_apply` に送る。確認のあとにフォルダが変わっていたら、エンジンが断る（確認を読み直す）。
 */
export function ProjectSyncNameRepair({
  path,
  name,
  busy,
  deps,
  onClose,
}: {
  path: string;
  name: string;
  busy: boolean;
  deps: ProjectSyncResolveDeps;
  onClose: () => void;
}) {
  const [plan, setPlan] = useState<ProjectSyncNameRepairPlan | null>(null);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [progress, setProgress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const runningRef = useRef(false);
  const { say } = deps;

  useEffect(() => {
    let alive = true;
    setPlan(null);
    api.projectSyncNameRepairView(path).then(
      (next) => {
        if (!alive) return;
        setPlan(next);
        setChoices({});
      },
      (err: unknown) => {
        if (!alive) return;
        say(errorText(err), false);
        onClose();
      },
    );
    return () => { alive = false; };
  }, [path, say, onClose, reloadKey]);

  async function apply() {
    if (runningRef.current || !plan || deps.isBusy() || !nameRepairReady(plan, choices)) return;
    if (!await deps.confirm(nameRepairConfirmText(name, plan))) return;
    if (runningRef.current || !deps.begin(path, NAME_REPAIRING)) return;
    runningRef.current = true;
    setRunning(true);
    setError(null);
    setProgress(NAME_REPAIRING);
    try {
      const report = await api.projectSyncNameRepairApply(path, plan.fingerprint, nameChoices(plan, choices));
      const result = nameRepairResultText(report);
      if (report.outcome === "refused") {
        // 確認が古くなった（またはエンジンが断った）。理由を出し、確認を読み直す。
        setError(result.text);
        setReloadKey((key) => key + 1);
      } else if (result.ok) {
        say(result.text, true);
        onClose();
      } else {
        setError(result.text);
        setReloadKey((key) => key + 1);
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

  const ready = nameRepairReady(plan, choices);
  const undecided = plan ? plan.groups.filter((group) => group.needs_choice && !choices[group.id]).length : 0;
  const locked = busy || running || !plan;
  const empty = plan && plan.groups.length === 0 && plan.renames.length === 0;

  return (
    <ProjectSyncDialog
      id="project-sync-names"
      titleId="project-sync-names-title"
      title={`名前の重複を直す：${name}`}
      size="wide"
      busy={running || !plan}
      canClose={!running}
      onClose={onClose}
      footer={(
        <div className="project-sync-dialog-foot-stack">
          <div className="project-sync-dialog-progress">
            <p className="note-strong" id="project-sync-names-progress" role="status" aria-live="polite">{progress}</p>
            {progress && <ProgressTrack current={0} total={0} label={progress} />}
          </div>
          <div className="row-actions">
            <button className="button primary" type="button" id="project-sync-names-apply" disabled={locked || !ready} onClick={() => void apply()}>
              この内容でまとめる
            </button>
            <button className="button secondary" type="button" id="project-sync-names-close" disabled={running} onClick={onClose}>
              閉じる
            </button>
          </div>
        </div>
      )}
    >
      <ul className="project-sync-lines">
        {NAME_REPAIR_NOTES.map((line) => <li key={line}>{line}</li>)}
      </ul>
      <div className="project-sync-plan" id="project-sync-names-body">
        {!plan && (
          <div className="project-sync-dialog-progress">
            <p className="meta" role="status">確認しています…</p>
            <ProgressTrack current={0} total={0} label="確認しています" />
          </div>
        )}
        {empty && <p className="note-strong">同じ名前に見えるファイルはありません。閉じてください。</p>}
        {plan && plan.blocking.length > 0 && (
          <div id="project-sync-names-blocking">
            <h4>まとめられない理由</h4>
            <ul className="project-sync-lines">{plan.blocking.map((line) => <li key={line} className="error-text">{line}</li>)}</ul>
          </div>
        )}
        {plan && plan.groups.length > 0 && (
          <>
            <h4>1 つにまとめるもの <span className="label-detail">{plan.groups.length} 件</span></h4>
            <ul className="project-sync-conflict-files" aria-label="1 つにまとめるもの">
              {plan.groups.map((group, index) => (
                <li key={group.id} className="project-sync-conflict-file" data-path={group.path} data-needs-choice={group.needs_choice ? "true" : "false"}>
                  <strong className="project-sync-path">{group.path}</strong>
                  <p className="meta">{`${kindLabel(group.kind)}名前です。${group.same_content ? "中身は同じなので、1 つだけ残します。" : "中身が違います。残す方を選んでください。"}`}</p>
                  {group.needs_choice ? (
                    <fieldset className="project-sync-take" disabled={locked} aria-label={`${group.path} で残す方`}>
                      <legend>残す方</legend>
                      {group.candidates.filter((candidate) => candidate.on_disk && !candidate.alias_of).map((candidate) => (
                        <label key={candidate.path} className="check">
                          <input
                            type="radio"
                            name={`project-sync-names-take-${index}`}
                            value={candidate.path}
                            data-path={candidate.path}
                            checked={choices[group.id] === candidate.path}
                            disabled={locked}
                            onChange={() => setChoices((prev) => ({ ...prev, [group.id]: candidate.path }))}
                          />
                          {candidateLabel(candidate)}
                        </label>
                      ))}
                    </fieldset>
                  ) : (
                    <ul className="project-sync-lines">
                      {group.candidates.map((candidate) => <li key={candidate.path}>{candidateLabel(candidate)}</li>)}
                    </ul>
                  )}
                  {group.meta && <p className="meta">{metaLabel(group.meta)}</p>}
                  {group.meta?.note && <p className="note-strong">{group.meta.note}</p>}
                </li>
              ))}
            </ul>
          </>
        )}
        {plan && plan.renames.length > 0 && (
          <details>
            <summary>名前をそろえるもの <span className="label-detail">{plan.renames.length} 件</span></summary>
            <ul className="project-sync-lines">
              {plan.renames.map((item) => <li key={item.from}>{`${item.to}（macOS 形式などから通常の形式へ）`}</li>)}
            </ul>
          </details>
        )}
        {plan && plan.notes.length > 0 && (
          <ul className="project-sync-lines">{plan.notes.map((line) => <li key={line} className="meta">{line}</li>)}</ul>
        )}
      </div>
      {plan && undecided > 0 && (
        <p className="meta" id="project-sync-names-undecided">{`まだ選んでいないものが ${undecided} 件あります。すべて選ぶとまとめられます。`}</p>
      )}
      {error && (
        <div className="project-sync-dialog-alert" id="project-sync-names-error" role="alert">
          {error.split("\n").map((line, index) => (
            <p key={`${index}-${line}`} className="note-strong error-text">{line}</p>
          ))}
        </div>
      )}
    </ProjectSyncDialog>
  );
}
