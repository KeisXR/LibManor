import { useState } from "react";
import { api } from "../../api";
import {
  defaultCloneDest,
  formatLocalTime,
  formatSize,
  type ProjectSyncCloneOutcome,
  type ProjectSyncServerView,
} from "../../projectSyncProjects";
import { progressTrackProps, type ProjectSyncProgressEvent } from "../../projectSyncProgress";
import { ProgressTrack, errorText } from "../../ui";

/**
 * サーバーにあって、この PC に無いプロジェクト（同期エンジンの画面の「一覧②」）と、その clone。
 * サーバーへの問い合わせは、利用者が「サーバーの一覧を読み込む」を押したときだけ行う。
 */
export function ProjectSyncServer({
  view,
  loadError,
  loading,
  cloneBusy,
  cloneResult,
  disabled = false,
  liveProgress = null,
  onLoad,
  onClone,
  onOpenFolder,
  onError,
}: {
  view: ProjectSyncServerView | null;
  loadError: string | null;
  loading: boolean;
  /** clone の途中なら、その説明。 */
  cloneBusy: string;
  cloneResult: ProjectSyncCloneOutcome | null;
  /** ほかの操作（行の操作・取り込み・設定の保存）が動いている間は、読み込みも clone も押せない。 */
  disabled?: boolean;
  liveProgress?: ProjectSyncProgressEvent | null;
  onLoad: () => void;
  onClone: (repoName: string, dest: string) => void;
  onOpenFolder: (path: string) => void;
  onError: (text: string) => void;
}) {
  // リポジトリ名はサーバーから届くので、普通のオブジェクトのキーにしない（継承した値を拾わないように Map で持つ）。
  const [dests, setDests] = useState<ReadonlyMap<string, string>>(() => new Map());
  const busy = Boolean(cloneBusy) || disabled;
  const destFor = (name: string) => dests.get(name) ?? (view ? defaultCloneDest(view.clone_root, name) : "");

  async function choose(name: string) {
    try {
      const folder = await api.projectSyncChooseFolder("クローン先の新規フォルダまたは空のフォルダを選択");
      if (folder) setDests((current) => new Map(current).set(name, folder));
    } catch (err) {
      onError(errorText(err));
    }
  }

  return (
    <section className="settings-section" aria-labelledby="project-sync-server-title" aria-busy={Boolean(cloneBusy) || loading || undefined}>
      <header>
        <h2 id="project-sync-server-title">サーバーにあるプロジェクト</h2>
        <p>
          ほかの PC で取り込まれ、この PC にまだ無いプロジェクトです。クローン先は存在しないか空のフォルダだけを使います。LFS と VPM の復元が終わるまで「同期完了」にはしません。
        </p>
      </header>
      <div className="row-actions project-sync-section-actions">
        <button className="button secondary" type="button" id="project-sync-server-load" disabled={busy || loading} onClick={onLoad}>
          {loading ? "読み込んでいます…" : "サーバーの一覧を読み込む"}
        </button>
      </div>
      {loadError && <p className="note-strong error-text" role="alert">{loadError}</p>}
      {cloneBusy && (
        <div className="project-sync-row-busy" role="status" aria-live="polite">
          <p className="note-strong">{cloneBusy}</p>
          <ProgressTrack {...progressTrackProps(liveProgress, cloneBusy)} />
          {liveProgress?.detail && (
            <p className="meta project-sync-progress-detail">{liveProgress.detail}</p>
          )}
        </div>
      )}
      {view && (
        <ul className="project-sync-list" id="project-sync-server-list">
          {view.projects.length === 0 && <li className="meta">この PC に無いプロジェクトはサーバーにありません。</li>}
          {view.projects.map((entry) => {
            const name = entry.repo.name;
            const inputId = `project-sync-clone-dest-${name}`;
            return (
              <li key={name} className="project-sync-row project-sync-server-row" data-repo={name}>
                <div className="project-sync-row-title"><strong>{name}</strong></div>
                <p className="meta">
                  {`作成：${entry.created_by}・${formatLocalTime(entry.created_at)}　更新：${formatLocalTime(entry.repo.updated_at)}　約 ${formatSize((entry.repo.size_kb || 0) * 1024)}`}
                </p>
                <label className="field" htmlFor={inputId}>
                  <span>クローン先</span>
                  <small className="meta">新規フォルダか空のフォルダを指定してください。</small>
                </label>
                <div className="row-actions project-sync-inline">
                  <input
                    id={inputId}
                    className="project-sync-clone-dest"
                    type="text"
                    spellCheck={false}
                    value={destFor(name)}
                    disabled={busy}
                    onChange={(event) => { const value = event.target.value; setDests((current) => new Map(current).set(name, value)); }}
                  />
                  <button className="button secondary" type="button" disabled={busy} onClick={() => void choose(name)}>選ぶ…</button>
                  <button className="button primary project-sync-clone" type="button" disabled={busy || !destFor(name).trim()} onClick={() => onClone(name, destFor(name).trim())}>
                    クローンして同期を始める
                  </button>
                </div>
              </li>
            );
          })}
          {view.warnings.map((warning) => <li key={warning} className="meta">{`注意：${warning}`}</li>)}
        </ul>
      )}
      {cloneResult && (
        <div className="project-sync-card" id="project-sync-clone-result">
          <p className="note-strong">{cloneResult.enabled ? "同期をオンにしました。" : "スイッチはオフのままです。"}</p>
          <p className="meta project-sync-path">{cloneResult.path}</p>
          {cloneResult.alcom_hint && <p className="meta">{cloneResult.alcom_hint}</p>}
          <div className="row-actions">
            <button className="button secondary" type="button" onClick={() => onOpenFolder(cloneResult.path)}>フォルダを開く</button>
          </div>
        </div>
      )}
    </section>
  );
}
