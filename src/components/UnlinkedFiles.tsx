import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from "react";
import { api, revealInFolder } from "../api";
import { useShell } from "../App";
import { copyWithFeedback } from "../clipboard";
import { formatBytes } from "../media";
import { matchesSearch } from "../searchUtils";
import type { ProductOption, UnlinkedFile } from "../types";
import { Pager, errorText } from "../ui";
import { boothIdFromPath } from "../unityOpen";
import { contextMenuProps, useContextMenu, type ContextMenuEntry } from "./ContextMenu";
import { useOpenLocalFile } from "./UnityOpenDialog";

type OptionHit = ProductOption & { haystack: string };

const PAGE = 50;

const FileEditor = memo(function FileEditor({
  file,
  options,
  onDone,
  onNotify,
  onError,
  onOpenFile,
}: {
  file: UnlinkedFile;
  options: readonly OptionHit[];
  onDone: (message: string) => void;
  onNotify: (message: string) => void;
  onError: (message: string) => void;
  onOpenFile: (file: UnlinkedFile) => void;
}) {
  const contextMenu = useContextMenu();
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query);
  const [productId, setProductId] = useState(file.candidateProductId ?? "");
  const [picking, setPicking] = useState(false);
  const visible = useMemo(() => {
    const trimmed = deferred.trim();
    if (!trimmed) return options.slice(0, 30);
    const matched: OptionHit[] = [];
    for (const option of options) {
      if (!matchesSearch(option.haystack, trimmed)) continue;
      matched.push(option);
      if (matched.length >= 30) break;
    }
    return matched;
  }, [deferred, options]);

  const link = useCallback(
    async (id: string | null) => {
      try {
        await api.linkFile(file.path, id);
        onDone(id ? "ファイルを商品に結び付けました" : "結びつきを外しました");
      } catch (err) {
        onError(errorText(err));
      }
    },
    [file.path, onDone, onError],
  );

  const candidateTitle = file.candidateTitle ?? file.candidateProductId ?? "";
  const buildMenu = (): ContextMenuEntry[] => [
    Boolean(file.candidateProductId) && {
      label: `「${candidateTitle}」に結び付ける`,
      onSelect: () => void link(file.candidateProductId),
    },
    {
      label: file.candidateProductId ? "別の商品を選ぶ" : "商品を選ぶ",
      onSelect: () => setPicking((open) => !open),
    },
    {
      label: "開く",
      restoreFocus: false,
      onSelect: () => onOpenFile(file),
    },
    {
      label: "保存先フォルダを開く",
      onSelect: () => void revealInFolder(file.path).catch((err: unknown) => onError(errorText(err))),
    },
    { kind: "separator" },
    {
      label: "ファイル名をコピー",
      onSelect: () => copyWithFeedback(file.filename, "ファイル名をコピーしました", onNotify, onError),
    },
    {
      label: "フルパスをコピー",
      onSelect: () => copyWithFeedback(file.path, "フルパスをコピーしました", onNotify, onError),
    },
  ];
  return (
    <li className="unlinked-row" {...contextMenuProps(contextMenu, buildMenu, { label: file.filename })}>
      <div className="unlinked-row-head">
        <span className="unlinked-row-main" title={file.path}>
          <strong>{file.filename}</strong>
          <span className="meta">
            {file.isDir ? "フォルダ" : "ファイル"} ・ {formatBytes(file.size)}
          </span>
        </span>
        <div className="row-actions">
          {file.candidateProductId && (
            <button
              className="button primary unlinked-candidate"
              type="button"
              title={`候補「${candidateTitle}」に結び付ける`}
              onClick={() => void link(file.candidateProductId)}
            >
              「{candidateTitle}」に結び付ける
            </button>
          )}
          <button
            className="button secondary"
            type="button"
            aria-expanded={picking}
            onClick={() => setPicking((open) => !open)}
          >
            {file.candidateProductId ? "別の商品を選ぶ" : "商品を選ぶ"}
          </button>
          <button
            className="button import-text-action"
            type="button"
            onClick={() => onOpenFile(file)}
          >
            開く
          </button>
        </div>
      </div>
      {picking && (
        <div className="unlinked-picker">
          <input className="search" type="search" value={query} placeholder="商品を検索" onChange={(event) => setQuery(event.target.value)} />
          <select className="select-control" aria-label={`${file.filename} を結び付ける商品`} value={productId} onChange={(event) => setProductId(event.target.value)}>
            <option value="">商品を選ぶ</option>
            {visible.map((option) => (
              <option key={option.boothId} value={option.boothId}>
                {option.title}
              </option>
            ))}
          </select>
          <button className="button primary" type="button" disabled={!productId} onClick={() => void link(productId)}>
            選択した商品に結び付ける
          </button>
        </div>
      )}
    </li>
  );
});

/** スキャンで商品に結び付かなかったファイル。やることの一覧ではないので、件数は折りたたみの中だけに出す。 */
export function UnlinkedFiles() {
  const { revision, refresh, notify, fail, openInUnity } = useShell();
  const localOpener = useOpenLocalFile({ notify, fail, openInUnity });
  const onOpenFile = useCallback(
    (file: UnlinkedFile) => localOpener.openFile(file, boothIdFromPath(file.path)),
    [localOpener],
  );
  const [files, setFiles] = useState<UnlinkedFile[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [options, setOptions] = useState<OptionHit[]>([]);
  const [open, setOpen] = useState(false);

  const onDone = useCallback(
    (message: string) => {
      notify(message);
      refresh();
    },
    [notify, refresh],
  );

  useEffect(() => {
    let alive = true;
    void api.unlinkedFiles(offset, PAGE).then(
      (page) => {
        if (!alive) return;
        setFiles(page.files);
        setTotal(page.total);
        // 結び付けて減り、今のページが空になったら 1 ページ戻る。
        if (page.files.length === 0 && offset > 0) setOffset(Math.max(0, offset - PAGE));
      },
      (err: unknown) => {
        if (alive) fail(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [offset, revision, fail]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    void api.productOptions().then(
      (next) => {
        if (!alive) return;
        setOptions(next.map((option) => ({ ...option, haystack: `${option.title} ${option.shop} ${option.boothId}`.toLowerCase() })));
      },
      (err: unknown) => {
        if (alive) fail(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [open, revision, fail]);

  if (total === 0) return null;
  return (
    <details id="import-unlinked-files" className="settings-details" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>商品未設定のファイル {total} 件</summary>
      {open && (
        <div className="stack">
          <ul className="unlinked-rows">
            {files.map((file) => (
              <FileEditor key={file.path} file={file} options={options} onDone={onDone} onNotify={notify} onError={fail} onOpenFile={onOpenFile} />
            ))}
          </ul>
          <Pager offset={offset} pageSize={PAGE} total={total} onChange={setOffset} />
        </div>
      )}
      {localOpener.dialog}
    </details>
  );
}
