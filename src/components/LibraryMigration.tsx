import { useCallback, useEffect, useRef, useState } from "react";
import { libraryMigration, listenProgress, type LibraryMigrationStatus, type LibrarySource } from "../api";
import { syncDocumentIcon } from "../desktopProduct";
import { formatBytes } from "../media";
import type { JobProgress } from "../types";
import { ProgressTrack, errorText } from "../ui";
import "../libraryMigration.css";

const MIGRATION_JOB = "library-migration";
const sourceNames = { legacy: "旧 VRCLibMan", preview: "LibManor Preview" };

type ViewPhase = "loading" | "load-error" | LibraryMigrationStatus["kind"];

function formatFileCount(count: number): string {
  return `${Math.max(0, count).toLocaleString("ja-JP")} 件`;
}

function formatProgressCount(progress: JobProgress | null): string {
  if (!progress) return "";
  if (progress.total > 0) {
    return `${Math.max(0, progress.current).toLocaleString("ja-JP")} / ${progress.total.toLocaleString("ja-JP")} 件`;
  }
  if (progress.current > 0) {
    return `${progress.current.toLocaleString("ja-JP")} 件`;
  }
  return "";
}

export function LibraryMigration() {
  const [phase, setPhase] = useState<ViewPhase>("loading");
  const [status, setStatus] = useState<LibraryMigrationStatus | null>(null);
  const [source, setSource] = useState<LibrarySource | null>(null);
  const selected = status?.choices?.find((choice) => choice.source === source);
  const [progress, setProgress] = useState<JobProgress | null>(null);
  const [migrating, setMigrating] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [closing, setClosing] = useState(false);
  const [hasFailed, setHasFailed] = useState(false);
  const [error, setError] = useState("");

  const aliveRef = useRef(true);
  const actionRef = useRef(false);

  const loadStatus = useCallback(async () => {
    setPhase("loading");
    setError("");
    try {
      const next = await libraryMigration.status();
      if (!aliveRef.current) return;
      setStatus(next);
      setSource(next.kind === "ready" && next.choices.length === 1 ? next.choices[0].source : null);
      setPhase(next.kind);
    } catch (err) {
      if (!aliveRef.current) return;
      setStatus(null);
      setError(errorText(err));
      setPhase("load-error");
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    syncDocumentIcon("/libmanor.svg");
    void loadStatus();
    return () => {
      aliveRef.current = false;
    };
  }, [loadStatus]);

  useEffect(() => {
    let alive = true;
    let stop: (() => void) | null = null;
    void listenProgress((next) => {
      if (!alive || next.job !== MIGRATION_JOB) return;
      setProgress(next);
    })
      .then((unlisten) => {
        if (!alive) unlisten();
        else stop = unlisten;
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      stop?.();
    };
  }, []);

  async function startMigration() {
    if (actionRef.current || phase !== "ready" || !selected || selected.error) return;
    actionRef.current = true;
    setMigrating(true);
    setError("");
    setProgress(null);
    try {
      await libraryMigration.migrate(selected.source);
      if (!aliveRef.current) return;
      setHasFailed(false);
      setPhase("complete");
    } catch (err) {
      if (!aliveRef.current) return;
      setHasFailed(true);
      setError(errorText(err));
    } finally {
      actionRef.current = false;
      if (aliveRef.current) {
        setMigrating(false);
      }
    }
  }

  async function restartApp() {
    if (actionRef.current || (phase !== "complete" && phase !== "diverged")) return;
    actionRef.current = true;
    setRestarting(true);
    setError("");
    try {
      if (phase === "diverged") {
        await libraryMigration.acknowledgeLegacyChanges();
        if (!aliveRef.current) return;
        setPhase("complete");
      }
      await libraryMigration.restart();
    } catch (err) {
      if (!aliveRef.current) return;
      setError(errorText(err));
    } finally {
      actionRef.current = false;
      if (aliveRef.current) {
        setRestarting(false);
      }
    }
  }

  async function closeWindow() {
    if (actionRef.current || migrating) return;
    actionRef.current = true;
    setClosing(true);
    setError("");
    try {
      await libraryMigration.closeWindow();
    } catch (err) {
      if (!aliveRef.current) return;
      setError(errorText(err));
    } finally {
      actionRef.current = false;
      if (aliveRef.current) {
        setClosing(false);
      }
    }
  }

  const busy = migrating || restarting || closing;
  const progressCount = formatProgressCount(progress);

  return (
    <div className="library-migration-page">
      <main className="library-migration-card" aria-busy={phase === "loading" || busy}>
        {phase === "loading" && (
          <>
            <header className="library-migration-head">
              <h1>データの引き継ぎを確認しています</h1>
            </header>
            <p className="library-migration-lead" role="status" aria-live="polite">
              引き継げるライブラリを確認しています…
            </p>
          </>
        )}

        {phase === "load-error" && (
          <>
            <header className="library-migration-head">
              <h1>データの引き継ぎを確認できませんでした</h1>
            </header>
            <p className="error-text library-migration-error" role="alert">
              {error}
            </p>
            <div className="library-migration-actions">
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => void closeWindow()}
              >
                終了
              </button>
              <button
                type="button"
                className="button primary"
                disabled={busy}
                onClick={() => void loadStatus()}
              >
                もう一度確認
              </button>
            </div>
          </>
        )}

        {phase === "ready" && status && (
          <>
            <header className="library-migration-head">
              <h1>{status.choices.length > 1 ? "引き継ぐデータを選ぶ" : `${sourceNames[status.choices[0].source]} からデータを引き継ぐ`}</h1>
              {status.message && <p className="library-migration-lead">{status.message}</p>}
            </header>

            {status.choices.length > 1 ? (
              <div role="group" aria-label="引き継ぎ元" className="library-migration-choices">
                {status.choices.map((choice) => (
                  <button
                    key={choice.source}
                    type="button"
                    className="library-migration-choice"
                    aria-pressed={source === choice.source}
                    disabled={busy || !!choice.error}
                    onClick={() => {
                      setSource(choice.source);
                      setHasFailed(false);
                      setError("");
                    }}
                  >
                    <strong>{source === choice.source && "✓ "}{sourceNames[choice.source]}</strong>
                    <span>{choice.error || `${formatFileCount(choice.files)}・必要な空き容量 約 ${formatBytes(choice.bytes)}`}</span>
                  </button>
                ))}
              </div>
            ) : selected && (
              <dl className="library-migration-summary">
                <div className="library-migration-stat">
                  <dt>対象ファイル数</dt>
                  <dd>{formatFileCount(selected.files)}</dd>
                </div>
                <div className="library-migration-stat">
                  <dt>必要な空き容量</dt>
                  <dd>約 {formatBytes(Math.max(0, selected.bytes))}</dd>
                </div>
              </dl>
            )}

            <ul className="library-migration-notes">
              <li>元のデータはそのまま残した状態でコピーします。引き継ぎ後の変更は同期されません。</li>
              {source === "preview" && <li>Preview での編集と設定を引き継ぎます。VRCLibMan だけで有効な連携は、正式版で設定し直してください。</li>}
              <li>コピー先に上記の空き容量が必要です。ファイル数が多い場合は完了まで数分かかることがあります。</li>
              <li>内蔵ブラウザの BOOTH ログイン状態は引き継がれない場合があり、移行後に再ログインが必要になることがあります。</li>
            </ul>

            {migrating && (
              <div className="library-migration-progress" role="status" aria-live="polite">
                <div className="library-migration-progress-row">
                  <p className="library-migration-progress-message">
                    {progress?.message || "データを引き継いでいます…"}
                  </p>
                  {progressCount && (
                    <span className="library-migration-progress-count">{progressCount}</span>
                  )}
                </div>
                <ProgressTrack
                  current={progress?.current ?? 0}
                  total={progress?.total ?? 0}
                  label="データの引き継ぎ"
                  state={progress?.state ?? "running"}
                />
              </div>
            )}

            {error && (
              <p className="error-text library-migration-error" role="alert">
                {error}
              </p>
            )}

            <div className="library-migration-actions">
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => void closeWindow()}
              >
                終了
              </button>
              <button
                type="button"
                className="button primary"
                disabled={busy || !selected || !!selected.error}
                onClick={() => void startMigration()}
              >
                {migrating ? "引き継ぎ中…" : hasFailed ? "もう一度引き継ぐ" : "データを引き継ぐ"}
              </button>
            </div>
          </>
        )}

        {(phase === "blocked" || phase === "diverged") && (
          <>
            <header className="library-migration-head">
              <h1>{phase === "diverged" ? "引き継ぎ元のデータをご確認ください" : "データの引き継ぎを開始できません"}</h1>
            </header>
            <p className="library-migration-lead" role="status" aria-live="polite">
              {status?.message || "現在、データの引き継ぎを行えない状態です。"}
            </p>
            {phase === "diverged" && (
              <ul className="library-migration-notes">
                <li>続けると現在の LibManor のデータを開きます。引き継ぎ元での変更は取り込まれません。</li>
                <li>両方のデータはそのまま残ります。引き継ぎ元の内容を確認するには、ここで終了してください。</li>
              </ul>
            )}
            {error && (
              <p className="error-text library-migration-error" role="alert">
                {error}
              </p>
            )}
            <div className="library-migration-actions">
              <button
                type="button"
                className={phase === "diverged" ? "button secondary" : "button primary"}
                disabled={busy}
                onClick={() => void closeWindow()}
              >
                {closing ? "終了中…" : "終了"}
              </button>
              {phase === "diverged" && (
                <button type="button" className="button primary" disabled={busy} onClick={() => void restartApp()}>
                  {restarting ? "確認中…" : "LibManor のデータで再起動"}
                </button>
              )}
            </div>
          </>
        )}

        {phase === "complete" && (
          <>
            <header className="library-migration-head">
              <h1>{status?.kind === "diverged" ? "LibManor のデータで続けます" : "データの引き継ぎが完了しました"}</h1>
            </header>
            <p className="library-migration-lead" role="status" aria-live="polite">
              {status?.kind === "diverged"
                ? "引き継ぎ元の変更は取り込んでいません。下のボタンから再起動してください。"
                : status?.kind === "complete" && status.message
                ? status.message
                : "ライブラリと設定の引き継ぎが終わりました。元のデータはそのまま残っています。下のボタンから再起動してください。"}
            </p>
            {error && (
              <p className="error-text library-migration-error" role="alert">
                {error}
              </p>
            )}
            <div className="library-migration-actions">
              <button
                type="button"
                className="button primary"
                disabled={busy}
                onClick={() => void restartApp()}
              >
                {restarting ? "再起動中…" : "再起動する"}
              </button>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
