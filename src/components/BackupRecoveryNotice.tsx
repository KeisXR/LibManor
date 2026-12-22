import { useEffect, useState } from "react";
import { api, listenLocalHistoryChanged } from "../api";
import { formatHistoryDate, type LocalHistoryPointView, type TrackedProjectRecord } from "../localHistory";
import { errorText } from "../ui";

interface Candidate {
  trackingId: string;
  backupRecoveryId: string;
  name: string;
  point: LocalHistoryPointView;
  fallback: boolean;
}

function recoveryLabel(reason: string) {
  switch (reason) {
    case "working_backup": return "自動バックアップ";
    case "saved_backup":
    case "manual": return "手動で残した履歴";
    case "unsaved_material": return "未保存のマテリアルの記録";
    default: return null;
  }
}

// Only consider editor captures from the crashed session, in capture order.
// A later disk snapshot or promotion does not make an edit more recent.
async function resolveRecovery(
  project: TrackedProjectRecord,
  current: () => boolean,
  points?: LocalHistoryPointView[],
): Promise<Candidate | null> {
  const { trackingId, storePath, state, backupRecoveryPending, backupRecoveryId } = project;
  if (!backupRecoveryPending || !backupRecoveryId || state !== "active" || !storePath) return null;
  for (const id of new Set([backupRecoveryId, ...(project.backupRecoveryIds ?? [])])) {
    if (!current()) return null;
    const existing = points?.find((pt) => pt.pointId === id);
    if (points && (!existing || existing.status === "missing" || !recoveryLabel(existing.reason))) continue;
    const point = existing?.status === "verified" ? existing
      : await api.localHistoryDescribe(storePath, id).catch(() => null);
    if (!current()) return null;
    if (point?.pointId === id && point.status === "verified" && point.available && recoveryLabel(point.reason)) {
      // Dismissal must still identify the original recovery request when we offer an older point.
      return {
        trackingId, backupRecoveryId, name: project.displayName, point,
        fallback: id !== backupRecoveryId || !!project.backupRecoveryIncomplete,
      };
    }
  }
  return null;
}

async function findBackup(current: () => boolean): Promise<Candidate | null> {
  const { projects } = await api.localHistoryTrackedProjects();
  for (const project of projects) {
    if (!current()) return null;
    const candidate = await resolveRecovery(project, current);
    if (candidate) return candidate;
  }
  return null;
}

export function useTimelineRecovery(project: TrackedProjectRecord | null, points: LocalHistoryPointView[]) {
  const [checked, setChecked] = useState<{
    project: TrackedProjectRecord; points: LocalHistoryPointView[]; candidate: Candidate;
  } | null>(null);
  useEffect(() => {
    let current = true;
    if (project?.backupRecoveryPending && points.length) {
      void resolveRecovery(project, () => current, points).then((candidate) => {
        if (current) setChecked(candidate && { project, points, candidate });
      });
    } else {
      setChecked(null);
    }
    return () => { current = false; };
  }, [project, points]);
  return checked && checked.project === project && checked.points === points ? checked.candidate : null;
}

export function RecoveryDescription({ candidate }: { candidate: Candidate }) {
  const { name, point, fallback } = candidate;
  const when = formatHistoryDate(point.capturedAt);
  const label = recoveryLabel(point.reason);
  return fallback
    ? <>「{name}」の直近の記録を確認できませんでした。以前の{label}（{when}）を復元できます。</>
    : <>「{name}」の{label}（{when}）を復元できます。</>;
}

export function BackupWarning({ project }: { project: TrackedProjectRecord | null }) {
  if (project?.state !== "active" || !project.backupWarning) return null;
  return (
    <div className="note-strong">
      <strong>作業中のバックアップ</strong>
      <p>{project.backupWarning}</p>
      <p className="meta">
        {project.lastBackupAt
          ? "最後に成功したバックアップ　" + formatHistoryDate(project.lastBackupAt)
          : "成功したバックアップの時刻は確認できません。"}
      </p>
    </div>
  );
}

export function BackupRecoveryNotice({ onError }: { onError: (message: string) => void }) {
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let alive = true;
    let request = 0;
    const check = () => {
      if (!alive) return;
      const id = ++request;
      const current = () => alive && request === id;
      void findBackup(current).catch(() => null).then((result) => {
        if (current()) setCandidate(result);
      });
    };
    const stop = listenLocalHistoryChanged(check);
    check();
    return () => {
      alive = false;
      void stop.then((unlisten) => unlisten());
    };
  }, [revision]);

  async function dismiss({ trackingId, backupRecoveryId }: Candidate) {
    if (busy) return;
    setBusy(true);
    try {
      await api.localHistoryDismissBackupRecovery(trackingId, backupRecoveryId);
      setCandidate((row) => row?.trackingId === trackingId && row.backupRecoveryId === backupRecoveryId ? null : row);
      setRevision((value) => value + 1);
    } catch (error) {
      onError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  if (!candidate) return null;
  return (
    <div className="banner notice" role="status">
      <span className="banner-message">
        <RecoveryDescription candidate={candidate} />
      </span>
      <a className="button" href={"#/local-history/item/" + encodeURIComponent(candidate.trackingId)}>
        復元候補を見る
      </a>
      <button className="button" type="button" disabled={busy} onClick={() => void dismiss(candidate)}>
        案内を閉じる
      </button>
    </div>
  );
}
