import { useEffect, useState } from "react";
import { api, listenLocalHistoryChanged } from "../api";
import { formatHistoryDate } from "../localHistory";
import { errorText } from "../ui";

interface Candidate {
  trackingId: string;
  backupRecoveryId: string;
  name: string;
  capturedAt: string;
}

// Only check projects flagged by the desktop watcher. Opening the app should
// never trigger a full verification of the user's history.
async function findBackup(current: () => boolean): Promise<Candidate | null> {
  const { projects } = await api.localHistoryTrackedProjects();
  for (const project of projects) {
    if (!current()) return null;
    const { trackingId, storePath, state, backupRecoveryPending, backupRecoveryId } = project;
    if (!backupRecoveryPending || !backupRecoveryId || state !== "active" || !storePath) continue;
    const checked = await api.localHistoryDescribe(storePath, backupRecoveryId).catch(() => null);
    if (checked?.pointId === backupRecoveryId && checked.reason === "working_backup" &&
        checked.status === "verified" && checked.available) {
      return { trackingId, backupRecoveryId, name: project.displayName, capturedAt: checked.capturedAt };
    }
  }
  return null;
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
        「{candidate.name}」の前回の作業を復元できます（{formatHistoryDate(candidate.capturedAt)}）。
      </span>
      <a className="button" href={"#/local-history/item/" + encodeURIComponent(candidate.trackingId)}>
        バックアップを見る
      </a>
      <button className="button" type="button" disabled={busy} onClick={() => void dismiss(candidate)}>
        案内を閉じる
      </button>
    </div>
  );
}
