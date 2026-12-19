import { useEffect, useRef, useState } from "react";
import {
  appUpdater,
  libmanorMigration,
  openExternal,
  type LibmanorBridgePlatform,
} from "../api";
import { formatBytes } from "../media";
import { useAppUpdater } from "../useAppUpdater";
import { errorText } from "../ui";
import { confirmAction } from "../confirm";
import { useBridgePlatform } from "../useBridgePlatform";
import { repositoryUrl } from "../desktopProduct";
import "../libraryMigration.css";

function bridgeConfirmMessage(platform: Exclude<LibmanorBridgePlatform, null>): string {
  if (platform === "windows") {
    return "新しいアプリ（LibManor）のインストーラを署名確認のうえダウンロードして新しく導入し、現在のアプリを終了します。作業を終えてから実行してください。既存のデータは残したまま引き継げます。";
  }
  return "新しいアプリ（LibManor）の公式配布ページを開きます。未保存の設定を保存してから開くため、配布ページから手動で導入してください。";
}

export function AppUpdater({
  beforeInstall,
  workInProgress,
}: {
  beforeInstall: () => Promise<unknown>;
  workInProgress: boolean;
}) {
  const { status, pending, error, setError, run, check } = useAppUpdater();
  const bridgePlatform = useBridgePlatform();
  const [migrationPending, setMigrationPending] = useState(false);
  const [migrationError, setMigrationError] = useState("");
  const [migrationNotice, setMigrationNotice] = useState("");
  const aliveRef = useRef(true);
  const migrationPendingRef = useRef(false);
  const migrationBlockedRef = useRef(false);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const phase = status?.phase;
  const updating =
    pending ||
    phase === "checking" ||
    phase === "downloading" ||
    phase === "installing";
  const busy = updating || !status || migrationPending;
  const migrationBlocked = workInProgress || updating;
  migrationBlockedRef.current = migrationBlocked;

  async function install() {
    if (
      !await confirmAction(
        `v${status?.version} に更新して再起動します。作業を終えてから実行してください。ライブラリと設定は引き継がれます。`,
      )
    )
      return;
    await run(async () => {
      await beforeInstall();
      return appUpdater.install();
    });
  }

  async function startBridgeMigration() {
    if (!bridgePlatform || migrationPendingRef.current || migrationBlockedRef.current) return;
    const confirmed = await confirmAction(bridgeConfirmMessage(bridgePlatform));
    if (!confirmed || !aliveRef.current || migrationPendingRef.current) return;
    if (migrationBlockedRef.current) {
      setMigrationError("作業中またはアプリの更新中は移行できません。完了してからもう一度お試しください。");
      return;
    }
    migrationPendingRef.current = true;
    setMigrationPending(true);
    setMigrationError("");
    setMigrationNotice("");
    try {
      await beforeInstall();
      await libmanorMigration.start();
      if (aliveRef.current) {
        setMigrationNotice(
          bridgePlatform === "macos"
            ? "公式配布ページを開きました。ダウンロードして手動で導入してください。"
            : "移行を開始しました。",
        );
      }
    } catch (err) {
      if (aliveRef.current) {
        setMigrationError(errorText(err));
      }
    } finally {
      migrationPendingRef.current = false;
      if (aliveRef.current) {
        setMigrationPending(false);
      }
    }
  }
  const total = status?.total;
  const percent =
    total && status
      ? Math.min(100, Math.floor((status.downloaded / total) * 100))
      : null;
  const message =
    phase === "unavailable"
      ? status?.message
      : phase === "checking"
        ? "更新を確認中…"
        : phase === "current"
          ? "最新バージョンです"
          : phase === "available"
            ? `v${status?.version} に更新できます`
            : phase === "downloading"
              ? `ダウンロード中 ${status ? formatBytes(status.downloaded) : ""}${total ? ` / ${formatBytes(total)}` : ""}`
              : phase === "ready"
                ? `v${status?.version} の準備ができました`
                : phase === "installing"
                  ? "更新を適用中…"
                  : "更新未確認";

  return (
    <div className="app-updater" id="settings-app-update">
      <p role="status" aria-live="polite">
        {message}
      </p>
      {phase === "downloading" && (
        <progress aria-label="更新のダウンロード" max={100} value={percent ?? undefined} />
      )}
      <div className="inline-control">
        {phase !== "ready" && (
          <button
            type="button"
            className="button secondary"
            disabled={busy || phase === "unavailable" || workInProgress}
            onClick={() => void check(true)}
          >
            更新を確認
          </button>
        )}
        {phase === "available" && (
          <button
            type="button"
            className="button primary"
            disabled={busy || workInProgress}
            onClick={() => void run(() => appUpdater.download())}
          >
            更新をダウンロード
          </button>
        )}
        {phase === "ready" && (
          <button
            type="button"
            className="button primary"
            disabled={busy || workInProgress}
            onClick={() => void install()}
          >
            再起動して更新
          </button>
        )}
        <button
          type="button"
          className="button secondary"
          onClick={() =>
            void openExternal(`${repositoryUrl()}/releases`).catch((err) =>
              setError(errorText(err)),
            )
          }
        >
          リリース一覧
        </button>
      </div>
      {phase === "ready" && workInProgress && (
        <p className="meta">実行中の作業が終わると更新できます。</p>
      )}
      {(error || status?.error) && (
        <p className="error-text" role="alert">
          {error || status?.error}
        </p>
      )}
      {status?.notes && (
        <details className="settings-details">
          <summary>更新内容</summary>
          <div className="update-notes">{status.notes}</div>
        </details>
      )}
      <p className="meta">アプリのフォルダから読み込んだ拡張機能は、アプリの更新に合わせて新しくなります。</p>
      {bridgePlatform && (
        <section
          className="libmanor-bridge-card"
          aria-labelledby="libmanor-bridge-heading"
          aria-busy={migrationPending}
        >
          <p className="libmanor-bridge-title" id="libmanor-bridge-heading">
            新しいアプリ（LibManor）への移行
          </p>
          <p className="libmanor-bridge-body">
            {bridgePlatform === "windows"
              ? "署名を確認して新しいアプリ（LibManor）のインストーラをダウンロードし、新しく導入したあと現在のアプリを終了します。既存のライブラリと設定は残したまま、初回起動時に引き継げます。"
              : "Mac では新しいアプリ（LibManor）の公式配布ページから手動で導入してください。既存のライブラリと設定は残したまま、初回起動時に引き継げます。"}
          </p>
          <div className="libmanor-bridge-actions">
            <button
              type="button"
              className="button primary"
              disabled={migrationPending || migrationBlocked}
              onClick={() => void startBridgeMigration()}
            >
              {migrationPending
                ? bridgePlatform === "macos"
                  ? "公式配布ページを開いています…"
                  : "移行を準備しています…"
                : bridgePlatform === "macos"
                  ? "公式配布ページを開く"
                  : "新しいアプリへ移行する"}
            </button>
          </div>
          {migrationBlocked && !migrationPending && (
            <p className="libmanor-bridge-status" role="status" aria-live="polite">
              {workInProgress && updating
                ? "実行中の作業とアプリの更新が終わると移行できます。"
                : workInProgress
                  ? "実行中の作業が終わると移行できます。"
                  : "アプリの更新が終わると移行できます。"}
            </p>
          )}
          {migrationNotice && !migrationError && (
            <p className="libmanor-bridge-status" role="status" aria-live="polite">
              {migrationNotice}
            </p>
          )}
          {migrationError && (
            <p className="error-text libmanor-bridge-error" role="alert">
              {migrationError}
            </p>
          )}
        </section>
      )}
    </div>
  );
}
