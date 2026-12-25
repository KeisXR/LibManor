import { ownString } from "../../lookup";
import {
  NOTICE_KIND_LABEL,
  formatLocalTime,
  noticeRowPath,
  projectSyncRowHref,
  type ProjectSyncLiveStatus,
  type ProjectSyncNotice,
  type ProjectSyncRow,
} from "../../projectSyncProjects";

/**
 * 同期の知らせ（競合・ロック・オフライン・エラー）。新しいものが上。OS の通知は競合とエラーだけ Rust が出す。
 * 行が分かる知らせには、その行への行き先（`#/project-sync/item/<パス>`）を付ける。競合で止まっている行は、
 * 開いたときに競合の画面も開く（一覧の側）。
 */
export function ProjectSyncNotices({
  notices,
  rows,
  statuses,
  onDismiss,
}: {
  notices: ProjectSyncNotice[];
  rows: ProjectSyncRow[];
  statuses: ProjectSyncLiveStatus[];
  onDismiss: (id: number | null) => void;
}) {
  return (
    <section className="settings-section" aria-labelledby="project-sync-notices-title">
      <header>
        <h2 id="project-sync-notices-title">通知</h2>
        <p>競合・ロック・オフライン・エラーが発生したときの通知です。アプリを閉じると消えます。</p>
      </header>
      <ul className="project-sync-list" id="project-sync-notices" aria-live="polite">
        {notices.length === 0 && <li className="meta">通知はありません。</li>}
        {[...notices].reverse().map((notice) => {
          const path = noticeRowPath(notice, rows, statuses);
          return (
            <li key={notice.id} className="project-sync-notice" data-kind={notice.kind}>
              <div className="project-sync-row-title">
                <strong>{`${notice.project}：${notice.title}`}</strong>
                <span className={notice.kind === "offline" || notice.kind === "peer-conflict" ? "badge" : "badge attention"}>{ownString(NOTICE_KIND_LABEL, notice.kind) ?? notice.kind}</span>
              </div>
              <p className="note-strong">{notice.message}</p>
              <p className="meta">{formatLocalTime(notice.at)}</p>
              <div className="row-actions">
                {path && (
                  <a className="button secondary" href={projectSyncRowHref(path)}>
                    {notice.kind === "conflict" ? "この行を表示（競合の解決）" : "この行を表示"}
                  </a>
                )}
                <button className="button secondary" type="button" onClick={() => onDismiss(notice.id)}>消す</button>
              </div>
            </li>
          );
        })}
      </ul>
      {notices.length > 0 && (
        <div className="row-actions project-sync-section-actions">
          <button className="button secondary" type="button" id="project-sync-notices-clear" onClick={() => onDismiss(null)}>通知をすべて消す</button>
        </div>
      )}
    </section>
  );
}
