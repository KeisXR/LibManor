import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useOptionalShell } from "../App";
import { useModalFocus } from "../keyboard";
import { pickVanishedBatch, vanishedKey } from "../downloads";
import { useDownloads } from "../useDownloads";
import type { BoothAccountColor } from "../types";

/**
 * BOOTH に無かったファイル（作者の差し替えで古いダウンロード番号が無くなった）を、
 * 「このアセットを更新しますか？」で尋ねる。更新はライブラリを読み直して、新しいファイルを受け取る。
 * 振る舞いは docs/asset-update-log.md の「ダウンロードしたいファイルが BOOTH に無いとき」。
 */
export function AssetUpdatePrompt() {
  const shell = useOptionalShell();
  const { vanished, updateVanished, dismissVanished } = useDownloads();
  const current = vanished[0];
  if (!current || typeof document === "undefined") return null;
  const itemKey = vanishedKey(current);
  const batch = pickVanishedBatch(vanished, true);
  const boothAccounts = shell?.boothAccounts ?? null;
  const accountSlot =
    boothAccounts && boothAccounts.accounts.length > 1 && current.accountId
      ? boothAccounts.accounts.find((slot) => slot.id === current.accountId) ?? null
      : null;
  return (
    <PromptBox
      itemKey={itemKey}
      title={current.title}
      filename={current.filename}
      variation={current.variation}
      accountColor={accountSlot?.color ?? null}
      accountName={accountSlot?.name ?? null}
      others={vanished.length - 1}
      batchCount={batch.chosen.length}
      hasOtherAccounts={batch.remaining.length > 0}
      onUpdate={() => updateVanished(false)}
      onUpdateAll={() => updateVanished(true)}
      onClose={() => dismissVanished(false)}
      onCloseAll={() => dismissVanished(true)}
    />
  );
}

function PromptBox({
  itemKey,
  title,
  filename,
  variation,
  accountColor,
  accountName,
  others,
  batchCount,
  hasOtherAccounts,
  onUpdate,
  onUpdateAll,
  onClose,
  onCloseAll,
}: {
  itemKey: string;
  title?: string;
  filename: string;
  variation: string;
  accountColor: BoothAccountColor | null;
  accountName: string | null;
  others: number;
  batchCount: number;
  hasOtherAccounts: boolean;
  onUpdate: () => void;
  onUpdateAll: () => void;
  onClose: () => void;
  onCloseAll: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  // Tab で背後の画面へ出ない。閉じたら押したボタンへフォーカスを戻す。
  useModalFocus(panel);
  // 裏のダウンロード結果から突然開いたときに Space/Enter で「更新する」が誤発火しないよう、ダイアログ枠へフォーカスする。
  useEffect(() => {
    panel.current?.focus();
  }, [itemKey]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return createPortal(
    <div
      className="preview-overlay unity-open-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        ref={panel}
        className="panel unity-open-dialog asset-update-prompt"
        role="dialog"
        aria-modal="true"
        aria-labelledby="asset-update-prompt-title"
        tabIndex={-1}
      >
        <h2 id="asset-update-prompt-title">このアセットを更新しますか？</h2>
        <p className="asset-update-prompt-file">
          {title && <strong>{title}</strong>}
          <span className="download-name">{filename}</span>
          {variation && <span className="meta">{variation}</span>}
          {accountColor && accountName && (
            <span className="account-tag" title={`アカウント: ${accountName}`}>
              <span className="account-color-dot" data-account-color={accountColor} aria-hidden="true" />
              <span>{accountName}</span>
            </span>
          )}
        </p>
        <p className="meta">
          このファイルは BOOTH にありません。商品が更新されて、ファイルが差し替えられた可能性があります。
          更新すると BOOTH のライブラリを再読み込みし、新しいファイルが見つかればダウンロードします。
        </p>
        {others > 0 && <p className="meta">ほかに {others} 件のアセットも、ファイルが BOOTH にありませんでした。</p>}
        <div className="row-actions">
          <button className="button primary" type="button" onClick={onUpdate}>
            更新する
          </button>
          {batchCount > 1 && (
            <button className="button secondary" type="button" onClick={onUpdateAll}>
              {hasOtherAccounts ? "同じアカウントをすべて更新" : "すべて更新する"} <span className="label-detail">{batchCount} 件</span>
            </button>
          )}
          <button className="button secondary" type="button" onClick={onClose}>
            {others > 0 ? "この件は更新しない" : "閉じる"}
          </button>
          {others > 0 && (
            <button className="button" type="button" onClick={onCloseAll}>
              すべて更新しない
            </button>
          )}
        </div>
      </section>
    </div>,
    document.body,
  );
}
