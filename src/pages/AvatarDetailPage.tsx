import { ownString } from "../lookup";
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, chooseHeroImage, onUnityIndexChanged, openBoothLink, revealInFolder } from "../api";
import { useShell } from "../App";
import { downloadDetail, downloadKey, isDownloadActive, type DownloadEntry } from "../downloads";
import { useDownloads } from "../useDownloads";
import { filePresence, formatBytes } from "../media";
import { GENRE_LABEL } from "../types";
import type { AvatarDetail, BoothFileStatus, DownloadView, GenreKind, ItemView, Knowledge, ProductOption } from "../types";
import { avatarGenreSections, countAvatarGenres } from "../avatarGenre";
import { useAvatarGenre } from "../avatarGenreContext";
import { useReplayRise } from "../useReplayRise";
import { AvatarGenreChipBar } from "../components/GenreChipBar";
import { GenreIcon } from "../components/genreIcons";
import { genreSectionId } from "../genreSections";
import { FileMark, Thumb, errorText } from "../ui";
import { AvatarHero } from "../components/AvatarHero";
import { AvatarHeroMenu } from "../components/AvatarHeroMenu";
import {
  avatarHeroSource,
  normalizeAvatarHero,
  readAssetsOpenPref,
  writeAssetsOpenPref,
  type AvatarHeroSize,
} from "../avatarHero";
import { ExcludeProductButton } from "../components/ProductExclusions";
import { ProductSetQuickAction, useProductSetDrag } from "../components/AssetSetActions";
import { RIGHT_PANEL_OPEN_EVENT, type RightPanelOpenDetail, useRightPanelPreviewOptional } from "../components/RightPanel";
import { contextMenuProps, useContextMenu } from "../components/ContextMenu";
import { useProductContextMenu } from "../components/ProductContextMenu";
import { copyWithFeedback } from "../clipboard";
import { UnityOpenButton, useOpenLocalFile } from "../components/UnityOpenDialog";
import { AvatarUnityProjects } from "../components/UnityProjects";
import { AvatarSetStrip } from "./AssetSetsPage";
import { isZipPath } from "../fileBrowser";
import { openKnowledgeEditor } from "../knowledgeJump";
import { matchesSearch } from "../searchUtils";
import { readViewState, writeViewState } from "../viewState";
import { isUnityOpenableName } from "../unityOpen";
import { installMarks } from "../unityProjects";
import { copyWithConfirm } from "../remoteCopy";
import { type FileCheckKind, fileCheckKind, fileCheckLabel, freeFilesResultMessage, purchasedFilesResultMessage } from "../freeFiles";
import {
  type RemoteProbeStatus,
  placeLabelForFile,
  useRemoteProductProbe,
} from "../remoteProductProbe";
import { confirmAction } from "../confirm";
import { chunked, chunksFor, useProgressiveCount } from "../progressiveList";
import { popoverOpensUp } from "../popoverPlacement";

/** 統合の確認。統合元は消え、元に戻す操作は無い。 */
export function mergeConfirmText(from: string, into: string): string {
  return `「${from}」を「${into}」へ統合します。商品の対応先と別名を「${into}」へまとめ、「${from}」は削除します。元に戻せません。続けますか？`;
}

/** 「対応版未設定」の印と欄の説明。どの対応版を買ったか判定できず、どこで直すか。 */
export const EDITION_UNSET_HINT =
  "対応版ごとに売られている商品で、どのアバター向けを買ったか判定できていません。「⋯ → 分類を編集」の「購入した対応版」で設定できます";

function showAvatarItems() {
  document.getElementById("avatar-items")?.scrollIntoView?.({ block: "start", behavior: "instant" });
}

function totalDownloadBytes(files: ReadonlyArray<{ sizeBytes?: number | null; size?: number | null }>): number {
  return files.reduce((sum, file) => {
    const n = file.sizeBytes ?? file.size ?? 0;
    return sum + (n > 0 ? n : 0);
  }, 0);
}

function formatAssetSummary(count: number, bytes: number): string {
  if (bytes > 0) return `${count} ファイル・${formatBytes(bytes)}`;
  return `${count} ファイル`;
}

export function AvatarDetailPage({ id, fileBoothId }: { id: string; fileBoothId?: string }) {
  const { revision, refresh, notify, fail } = useShell();
  const [detail, setDetail] = useState<AvatarDetail | null>(null);
  // The route id the detail was loaded for. The previous avatar stays on screen while the next loads.
  const [detailFor, setDetailFor] = useState<string | null>(null);
  const [knowledge, setKnowledge] = useState<Knowledge | null>(null);
  const [heroSize, setHeroSize] = useState<AvatarHeroSize>("small");
  const [intoId, setIntoId] = useState("");
  const [itemFilter, setItemFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<ItemStatusFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const deferredItemFilter = useDeferredValue(itemFilter);
  const rightPanel = useRightPanelPreviewOptional();
  const previewOpen = rightPanel?.previewActive ?? false;
  const publishPreview = rightPanel?.publishPreview;
  const contextMenu = useContextMenu();
  const downloads = useDownloads();

  useEffect(() => {
    setItemFilter("");
    setStatusFilter("all");
    setSelectedId(null);
  }, [id]);

  useEffect(() => {
    let cancelled = false;
    api.avatar(id).then(
      (value) => {
        if (cancelled) return;
        setDetail(value);
        setDetailFor(id);
      },
      (err: unknown) => {
        if (!cancelled) fail(errorText(err));
      },
    );
    api.knowledge().then(
      (value) => {
        if (!cancelled) setKnowledge(value);
      },
      () => undefined,
    );
    api.settings().then(
      (value) => {
        if (!cancelled) setHeroSize(normalizeAvatarHero(value.avatarHero));
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [id, revision, fail]);

  // The rail and chip bar share a local filter. A new avatar or file link opens the full list.
  const avatarGenre = useAvatarGenre();
  const publishGenres = avatarGenre?.publish;
  const genreSelection = avatarGenre?.selection;
  const setGenreSelection = avatarGenre?.setSelection;
  const selectedGenre = genreSelection?.genre ?? null;
  const genreListRef = useRef<HTMLDivElement>(null);
  useReplayRise(genreListRef, detailFor === id ? selectedGenre ?? "" : null);
  useLayoutEffect(() => setGenreSelection?.(null), [id, fileBoothId, setGenreSelection]);
  useLayoutEffect(() => {
    if (genreSelection) showAvatarItems();
  }, [genreSelection]);
  const rawGenreSections = useMemo(() => (detail ? avatarGenreSections(detail) : []), [detail]);
  const catalogItems = useMemo(() => {
    if (!detail) return [];
    return [
      ...detail.ownedProducts,
      ...detail.sections.flatMap((section) => section.items),
      ...detail.genericItems,
      ...(detail.unsetEditionItems ?? []),
      ...detail.unsupportedOutfits,
    ];
  }, [detail]);
  const { items: probedCatalog, statusFor, retryProbe } = useRemoteProductProbe(catalogItems);
  const probedMap = useMemo(
    () => new Map(probedCatalog.map((item) => [item.boothId, item])),
    [probedCatalog],
  );
  // 商品カードの「導入済み」の印。結び付けたプロジェクトのうち選んだ 1 つについて、前に調べた結果から出す。
  const [markId, setMarkId] = useState<string | null>(() => readViewState(`avatar.mark.${id}`, null));
  useEffect(() => {
    setMarkId(readViewState(`avatar.mark.${id}`, null));
  }, [id]);
  const selectMarkId = useCallback(
    (next: string | null) => {
      setMarkId(next);
      writeViewState(`avatar.mark.${id}`, next);
    },
    [id],
  );
  const [marks, setMarks] = useState<{ project: string; verdicts: Map<string, "installed" | "partial"> } | null>(null);
  // 「プロジェクトに未導入」の選択肢が消えたら（対象プロジェクトを外したら）、絞り込みも戻す。
  useEffect(() => {
    if (!marks) setStatusFilter((current) => (current === "notInstalled" ? "all" : current));
  }, [marks]);
  useEffect(() => {
    setMarks(null);
    if (!markId) return;
    let cancelled = false;
    const load = () =>
      Promise.all([api.unityProjectContents(markId), api.unityProjects()]).then(
        ([contents, list]) => {
          if (cancelled) return;
          if (contents.scannedAt == null || contents.stale) {
            setMarks(null);
            return;
          }
          const name = list.projects.find((project) => project.id === markId)?.name ?? "";
          setMarks({ project: name, verdicts: installMarks(contents) });
        },
        () => undefined,
      );
    void load();
    const stop = onUnityIndexChanged(() => void load());
    return () => {
      cancelled = true;
      stop();
    };
  }, [markId]);

  const matchesItemFilters = useCallback(
    (raw: ItemView) => {
      const item = probedMap.get(raw.boothId) ?? raw;
      if (deferredItemFilter.trim()) {
        const haystack = [
          item.title,
          item.shop,
          item.boothId,
          item.genre ? (ownString(GENRE_LABEL, item.genre) ?? item.genre) : "",
          ...item.variations.map((variation) => variation.name),
        ].join("\n");
        if (!matchesSearch(haystack, deferredItemFilter)) return false;
      }
      return matchesItemStatus(
        item,
        statusFilter,
        (file) => Boolean(finishedPathIn(downloads.board.entries, item.boothId, file)),
        marks?.verdicts ?? null,
      );
    },
    [probedMap, deferredItemFilter, statusFilter, downloads.board.entries, marks],
  );

  // 絞り込んだあとの並び。`start` は絞り込んだ一覧の中での位置に振り直す（段階表示の件数と合わせるため）。
  const matchingSections = useMemo(() => {
    let start = 0;
    return rawGenreSections
      .map((section) => ({ ...section, items: section.items.filter(matchesItemFilters) }))
      .filter((section) => section.items.length > 0)
      .map((section) => {
        const placed = { ...section, start };
        start += section.items.length;
        return placed;
      });
  }, [rawGenreSections, matchesItemFilters]);
  const matchingGenericItems = useMemo(
    () => (detail ? detail.genericItems.filter(matchesItemFilters) : []),
    [detail, matchesItemFilters],
  );
  // Count every choice before narrowing the list. A selected section starts at card zero.
  useEffect(() => {
    if (!publishGenres || !detail || detailFor !== id) return;
    const counts = countAvatarGenres(id, matchingSections);
    publishGenres({ ...counts, total: counts.total + matchingGenericItems.length });
  }, [publishGenres, detail, detailFor, id, matchingSections, matchingGenericItems.length]);
  const genreSections = useMemo(() => {
    if (!selectedGenre) return matchingSections;
    const section = matchingSections.find((item) => item.key === selectedGenre);
    return section ? [{ ...section, start: 0 }] : [];
  }, [matchingSections, selectedGenre]);
  const filteredGenericItems = selectedGenre ? [] : matchingGenericItems;
  const genreTotal = genreSections.reduce((sum, section) => sum + section.items.length, 0);
  const { count: drawnGenreItems, reveal: revealGenreItem } = useProgressiveCount(
    `avatar-genres:${detail?.id ?? id}:${selectedGenre ?? ""}`,
    genreTotal,
  );
  const { count: drawnGenericItems } = useProgressiveCount(
    `avatar-generic:${detail?.id ?? id}`,
    filteredGenericItems.length,
  );
  useEffect(() => {
    if (!detail || detailFor !== id || !fileBoothId || genreSelection) return;
    for (const section of genreSections) {
      const found = section.items.findIndex((item) => item.boothId === fileBoothId);
      if (found >= 0) {
        revealGenreItem(section.start + found);
        break;
      }
    }
    const frame = window.requestAnimationFrame(() => {
      document.getElementById(`files-${fileBoothId}`)?.scrollIntoView({ block: "start" });
    });
    return () => window.cancelAnimationFrame(frame);
    // 絞り込みを変えるたびに送り直さないよう、開いたときと対象が変わったときだけにする。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail, detailFor, id, fileBoothId, revealGenreItem, genreSelection]);

  const selectedItem = selectedId ? probedMap.get(selectedId) ?? catalogItems.find((item) => item.boothId === selectedId) ?? null : null;
  const clearSelection = useCallback(() => setSelectedId(null), []);
  const publishedItem = previewOpen ? selectedItem : null;
  useEffect(() => {
    publishPreview?.({ item: publishedItem, clear: clearSelection });
  }, [publishPreview, publishedItem, clearSelection]);
  useEffect(() => () => publishPreview?.(null), [publishPreview]);

  const handlePreviewItem = useCallback((boothId: string) => {
    setSelectedId(boothId);
    window.dispatchEvent(new CustomEvent<RightPanelOpenDetail>(RIGHT_PANEL_OPEN_EVENT, { detail: { kind: "preview" } }));
  }, []);

  const itemCardProps = useCallback(
    (item: ItemView) => {
      const verdict = marks?.verdicts.get(item.boothId);
      return {
        item: probedMap.get(item.boothId) ?? item,
        remoteProbeStatus: statusFor(item.boothId),
        onRetryRemoteProbe: () => retryProbe([item.boothId]),
        unityInstall: verdict && marks ? { verdict, project: marks.project } : undefined,
        selectable: previewOpen,
        selected: previewOpen && item.boothId === selectedId,
        onSelect: previewOpen ? () => setSelectedId(item.boothId) : undefined,
        onPreviewItem: () => handlePreviewItem(item.boothId),
        setAvatarId: detail?.id ?? id,
      };
    },
    [probedMap, statusFor, retryProbe, marks, previewOpen, selectedId, handlePreviewItem, detail?.id, id],
  );

  async function merge() {
    if (!detail || !intoId) return;
    const into = knowledge?.avatars.find((avatar) => avatar.id === intoId)?.displayName ?? intoId;
    if (!await confirmAction(mergeConfirmText(detail.displayName, into))) return;
    try {
      await api.mergeAvatars(detail.id, intoId);
      notify("アバターを統合し、対応づけをやり直しました");
      window.location.hash = `#/avatar/${encodeURIComponent(intoId)}`;
      refresh();
    } catch (err) {
      fail(errorText(err));
    }
  }

  const linkedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const section of detail?.sections ?? []) {
      for (const item of section.items) {
        if (!item.viaBaseBody) ids.add(item.boothId);
      }
    }
    return ids;
  }, [detail]);

  if (!detail) return <p className="meta">読み込み中</p>;
  const targets = (knowledge?.avatars ?? []).filter((avatar) => avatar.id !== detail.id);
  const totalAvatarItems = rawGenreSections.reduce((sum, section) => sum + section.items.length, 0) + detail.genericItems.length;
  const filteredItemCount = genreTotal + filteredGenericItems.length;
  const filterActive = itemFilter.trim().length > 0 || statusFilter !== "all" || selectedGenre !== null;
  const hasItems = totalAvatarItems > 0;

  const subtitle = `${detail.owned ? "所持アバター" : "所持未登録"}${detail.baseBodyName ? ` ・ ${detail.baseBodyName}` : ""}`;
  const addAction = <AddAvatarItem avatarId={detail.id} linkedIds={linkedIds} />;
  const primaryOwned = detail.ownedProducts[0] ?? null;
  const backLink = <a className="button back-link" href="#/">アバター一覧へ戻る</a>;
  const heroImage = avatarHeroSource(detail);
  const itemCount = totalAvatarItems;
  // ヒーローと本体ファイルの下にある対応アイテムへ、1回で移る。ハッシュは画面の切り替えに使うので、スクロールだけにする。
  const jumpToItems = itemCount > 0 && (
    <button
      className="button secondary avatar-jump"
      type="button"
      onClick={showAvatarItems}
    >
      対応アイテムへ <span className="label-detail">{itemCount} 件</span>
    </button>
  );

  return (
    <section className={heroSize === "off" ? undefined : "avatar-detail"}>
      {heroSize === "off" ? (
        <>
          <p>{backLink}</p>
          <div className="page-head">
            <div>
              <h1>{detail.displayName}</h1>
              <p>{subtitle}</p>
            </div>
            {addAction}
          </div>
        </>
      ) : (
        <>
          <div
            {...contextMenuProps(
              contextMenu,
              () => [
                {
                  id: "hero-change",
                  label: "ヒーロー画像を変更…",
                  restoreFocus: false,
                  onSelect: () => {
                    void (async () => {
                      try {
                        const path = await chooseHeroImage();
                        if (!path) return;
                        await api.setAvatarHeroImage(detail.id, path);
                        notify("ヒーロー画像を変更しました");
                        refresh();
                      } catch (err) {
                        fail(errorText(err));
                      }
                    })();
                  },
                },
                {
                  id: "hero-reset",
                  label: "ヒーロー画像をサムネに戻す",
                  disabled: detail.heroImagePath == null,
                  onSelect: () => {
                    void api
                      .clearAvatarHeroImage(detail.id)
                      .then(
                        () => {
                          notify("ヒーロー画像をサムネイルに戻しました");
                          refresh();
                        },
                        (err: unknown) => fail(errorText(err)),
                      );
                  },
                },
                { kind: "separator", id: "hero-sep-1" },
                {
                  id: "hero-edit-knowledge",
                  label: "対応表でこのアバターを編集",
                  restoreFocus: false,
                  onSelect: () => openKnowledgeEditor({ avatarId: detail.id }),
                },
                { kind: "separator", id: "hero-sep-2" },
                {
                  id: "hero-copy-name",
                  label: "アバター名をコピー",
                  onSelect: () => copyWithFeedback(detail.displayName, "アバター名をコピーしました", notify, fail),
                },
              ],
              { label: `${detail.displayName}の操作` },
            )}
          >
            <AvatarHero
              size={heroSize}
              path={heroImage.path}
              url={heroImage.url}
              version={heroImage.version}
              name={detail.displayName}
              kicker="アバター"
              subtitle={subtitle}
              nav={backLink}
              menu={
                <AvatarHeroMenu
                  avatarId={detail.id}
                  avatarName={detail.displayName}
                  hasCustomImage={detail.heroImagePath != null}
                />
              }
            />
          </div>
          <div className="avatar-hero-toolbar">{jumpToItems}{addAction}</div>
          {primaryOwned ? <AvatarAssetsPanel item={primaryOwned} itemCardProps={itemCardProps} /> : null}
        </>
      )}
      <AvatarUnityProjects avatarId={detail.id} markId={markId} onMark={selectMarkId} />
      <AvatarSetStrip avatarId={detail.id} />
      {detail.siblings.length > 0 && (
        <nav className="avatar-siblings" aria-label="同じ共通素体のアバター">
          <span className="avatar-siblings-label">
            同じ素体{detail.baseBodyName ? `（${detail.baseBodyName}）` : ""}
          </span>
          {detail.siblings.map((sibling) => (
            <a
              key={sibling.id}
              className="chip avatar-sibling-chip"
              href={`#/avatar/${encodeURIComponent(sibling.id)}`}
            >
              {sibling.displayName}
            </a>
          ))}
        </nav>
      )}
      <details className="generic">
        <summary>アバターの情報</summary>
        {detail.aliases.length > 0 && <p className="meta">別名: {detail.aliases.join(" / ")}</p>}
        {detail.baseBodyNote && <p className="meta">{detail.baseBodyNote}</p>}
        {detail.aliases.length === 0 && !detail.baseBodyNote && (
          <p className="meta">別名や共通素体のメモはまだ登録されていません。</p>
        )}
        <div className="row-actions" style={{ marginTop: 8 }}>
          <button
            className="button secondary"
            type="button"
            onClick={() => openKnowledgeEditor({ avatarId: detail.id })}
          >
            対応表でこのアバターを編集
          </button>
        </div>
      </details>
      <div className="split">
        <div>
          {detail.ownedProducts.length > 0 && (
            <div className="stack">
              {detail.ownedProducts.map((item) => (
                <ItemCard
                  key={item.boothId}
                  {...itemCardProps(item)}
                  hideFiles={heroSize !== "off" && primaryOwned?.boothId === item.boothId}
                />
              ))}
            </div>
          )}
          <div className="avatar-genre-items" id="avatar-items" data-genre-selected={genreSelection ? "" : undefined}>
          {avatarGenre?.genreBar && <AvatarGenreChipBar />}
          {hasItems && (
            <div className="toolbar avatar-items-toolbar">
              <input
                className="search"
                type="search"
                aria-label="対応アイテムを絞り込む"
                placeholder="商品名・ショップ名・ジャンルで絞り込み"
                value={itemFilter}
                onChange={(event) => setItemFilter(event.target.value)}
              />
              <select
                className="search avatar-status-filter"
                aria-label="対応アイテムの状態"
                value={statusFilter}
                onChange={(event) => setStatusFilter(event.target.value as typeof statusFilter)}
              >
                <option value="all">すべて</option>
                <option value="local">ローカル</option>
                <option value="remote">リモート</option>
                <option value="missing">未ダウンロード</option>
                {marks && <option value="notInstalled">{marks.project} に未導入</option>}
              </select>
              {filterActive && (
                <button
                  className="button secondary"
                  type="button"
                  onClick={() => {
                    setItemFilter("");
                    setStatusFilter("all");
                    setGenreSelection?.({ genre: null });
                  }}
                >
                  条件を外す
                </button>
              )}
            </div>
          )}
          {filterActive && (
            <p className="meta" role="status">
              {totalAvatarItems} 件中 {filteredItemCount} 件を表示
            </p>
          )}
          <div ref={genreListRef} className="genre-list">
            {genreSections.map((section) => {
              const sectionVisible = Math.max(0, Math.min(section.items.length, drawnGenreItems - section.start));
              return (
                <section className="section genre-section" key={section.key} id={genreSectionId(section.key)} aria-label={ownString(GENRE_LABEL, section.key) ?? section.key}>
                  <h2 className="genre-section-head">
                    <GenreIcon name={section.key} />
                    <span className="genre-section-label">{ownString(GENRE_LABEL, section.key) ?? section.key}</span>
                    <span className="genre-section-count">{section.items.length}</span>
                  </h2>
                  <div className="stack">
                    <ProgressiveItemCards items={section.items} drawn={sectionVisible} itemCardProps={itemCardProps} />
                  </div>
                </section>
              );
            })}
          </div>
          {filteredGenericItems.length > 0 && (
            <details className="generic">
              <summary>汎用 {filteredGenericItems.length} 件</summary>
              <div className="stack">
                <ProgressiveItemCards items={filteredGenericItems} drawn={drawnGenericItems} itemCardProps={itemCardProps} />
              </div>
            </details>
          )}
          {!hasItems && (
            <p className="empty">このアバターに結び付いた衣装・髪・ギミックはまだありません。</p>
          )}
          {hasItems && filterActive && filteredItemCount === 0 && (
            <p className="empty">条件に合う対応アイテムはありません。</p>
          )}
          {!selectedGenre && (detail.unsetEditionItems?.length ?? 0) > 0 && <details className="generic-section">
            <summary>対応版未設定 {detail.unsetEditionItems.length} 件</summary>
            <p className="meta">{EDITION_UNSET_HINT}。このアバター向けを買っていれば、設定すると上の一覧に移ります。</p>
            <div className="stack">{detail.unsetEditionItems.map(item => <ItemCard key={item.boothId} {...itemCardProps(item)} />)}</div>
          </details>}
          {!selectedGenre && detail.unsupportedOutfits.length > 0 && (
            <UnsupportedOutfits key={detail.id} items={detail.unsupportedOutfits} itemCardProps={itemCardProps} />
          )}
          </div>
        </div>
        {!detail.isBuiltin && (
          <details className="generic">
            <summary>アバターを編集</summary>
            <div className="panel" style={{ padding: 14 }}>
              <h2 style={{ marginTop: 0 }}>既存のアバターへ統合</h2>
              <p className="meta">
                商品の対応先と別名を統合先へまとめ、この項目を削除します。
              </p>
              <label className="field">
                <span>統合先</span>
                <select value={intoId} onChange={(event) => setIntoId(event.target.value)}>
                  <option value="">選ぶ</option>
                  {targets.map((avatar) => (
                    <option key={avatar.id} value={avatar.id}>
                      {avatar.displayName}
                    </option>
                  ))}
                </select>
              </label>
              <button className="button primary" type="button" disabled={!intoId} onClick={() => void merge()}>
                統合する
              </button>
            </div>
          </details>
        )}
      </div>
    </section>
  );
}


function AvatarAssetsPanel({
  item,
  itemCardProps,
}: {
  item: ItemView;
  itemCardProps: (item: ItemView) => {
    item: ItemView;
    remoteProbeStatus: RemoteProbeStatus;
    onRetryRemoteProbe: () => void;
  };
}) {
  const { refresh, notify, fail, openInUnity } = useShell();
  const localOpener = useOpenLocalFile({ notify, fail, openInUnity });
  const rightPanel = useRightPanelPreviewOptional();
  const probed = itemCardProps(item);
  const view = probed.item;
  const [open, setOpen] = useState(() =>
    readAssetsOpenPref(typeof localStorage === "undefined" ? null : localStorage),
  );
  const [busy, setBusy] = useState("");
  const fileCount = view.downloads.length + view.localFiles.length;
  const bytes = totalDownloadBytes(view.downloads) + totalDownloadBytes(view.localFiles);
  const checkKind = fileCheckKind(view);
  if (fileCount === 0 && !checkKind) return null;

  async function pull(file: DownloadView) {
    setBusy(file.filename);
    try {
      notify(await copyWithConfirm("pull", file.filename, (overwrite) => api.pullRemoteFile(view.boothId, file.variation, file.filename, overwrite)));
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy("");
    }
  }

  async function push(file: DownloadView) {
    setBusy(file.filename);
    try {
      notify(await copyWithConfirm("push", file.filename, (overwrite) => api.pushRemoteFile(view.boothId, file.variation, file.filename, overwrite)));
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy("");
    }
  }

  return (
    <details
      className="avatar-assets"
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        setOpen(next);
        writeAssetsOpenPref(next, typeof localStorage === "undefined" ? null : localStorage);
      }}
    >
      <summary>
        <span className="avatar-assets-chevron" aria-hidden="true" />
        <span>アセットファイル</span>
        <span className="avatar-assets-summary-meta">{formatAssetSummary(fileCount, bytes)}</span>
      </summary>
      <div className="avatar-assets-body">
        {checkKind ? <FileCheckButton boothId={view.boothId} kind={checkKind} /> : null}
        {view.downloads.length > 0 ? (
          <DownloadFiles
            item={view}
            remoteProbeStatus={probed.remoteProbeStatus}
            busy={busy}
            pull={(file) => void pull(file)}
            push={(file) => void push(file)}
          />
        ) : null}
        {view.localFileCount > 0 ? (
          <ul className="file-list">
            {view.localFiles.map((file) => (
              <li key={file.path}>
                <button type="button" onClick={() => localOpener.openFile(file, view.boothId)}>
                  {file.isDir ? "フォルダ" : "ファイル"} {file.filename}
                </button>
                <span className="row-actions">
                  {rightPanel && (file.isDir || isZipPath(file.path)) ? (
                    <button
                      className="button secondary"
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        rightPanel.openFilesAt(file.path);
                      }}
                    >
                      ファイルタブで見る
                    </button>
                  ) : null}
                  {!file.isDir && isUnityOpenableName(file.filename) ? (
                    <UnityOpenButton className="button secondary" target={{ path: file.path, boothId: view.boothId }} notify={notify} fail={fail} />
                  ) : null}
                  <span>{formatBytes(file.size)}</span>
                </span>
              </li>
            ))}
            {view.localFileCount > view.localFiles.length ? (
              <li>ほか {view.localFileCount - view.localFiles.length} 件</li>
            ) : null}
          </ul>
        ) : null}
      </div>
      {localOpener.dialog}
    </details>
  );
}

/** ファイル情報の無い商品の「購入したファイルを読み込む」「無料配布のファイルを探す」。ダウンロードはしない。 */
async function runFileCheck(kind: FileCheckKind, boothId: string): Promise<string> {
  if (kind === "purchased") return purchasedFilesResultMessage(await api.fetchPurchasedFiles(boothId));
  return freeFilesResultMessage(await api.fetchFreeFiles(boothId));
}

function FileCheckButton({ boothId, kind }: { boothId: string; kind: FileCheckKind }) {
  const { refresh, notify, fail } = useShell();
  const [checking, setChecking] = useState(false);
  async function check() {
    if (checking) return;
    setChecking(true);
    try {
      notify(await runFileCheck(kind, boothId));
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setChecking(false);
    }
  }
  return (
    <div className="free-file-check">
      <button className="button secondary" type="button" disabled={checking} onClick={() => void check()}>
        {fileCheckLabel(kind, checking)}
      </button>
    </div>
  );
}

type ItemCardPropBuilder = (item: ItemView) => {
  item: ItemView;
  remoteProbeStatus: RemoteProbeStatus;
  onRetryRemoteProbe: () => void;
  unityInstall?: { verdict: "installed" | "partial"; project: string };
  setAvatarId?: string;
};

const ItemCardChunk = memo(function ItemCardChunk({
  items,
  itemCardProps,
}: {
  items: ItemView[];
  itemCardProps: ItemCardPropBuilder;
}) {
  return (
    <>
      {items.map((item) => (
        <ItemCard key={item.boothId} {...itemCardProps(item)} />
      ))}
    </>
  );
});

function ProgressiveItemCards({
  items,
  drawn,
  itemCardProps,
}: {
  items: ItemView[];
  drawn: number;
  itemCardProps: ItemCardPropBuilder;
}) {
  const groups = useMemo(() => chunked(items), [items]);
  return (
    <>
      {groups.slice(0, chunksFor(drawn)).map((group, index) => (
        <ItemCardChunk key={index} items={group} itemCardProps={itemCardProps} />
      ))}
    </>
  );
}

const ADD_ITEM_STEP = 40;

function AddAvatarItem({ avatarId, linkedIds }: { avatarId: string; linkedIds: ReadonlySet<string> }) {
  const { refresh, notify, fail } = useShell();
  const [open, setOpen] = useState(false);
  const [openUp, setOpenUp] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(ADD_ITEM_STEP);
  const [options, setOptions] = useState<ProductOption[]>([]);
  const [busy, setBusy] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setLimit(ADD_ITEM_STEP);
    let cancelled = false;
    api.productOptions().then(
      (rows) => {
        if (!cancelled) setOptions(rows);
      },
      (err: unknown) => {
        if (!cancelled) fail(errorText(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, fail]);

  useEffect(() => {
    setLimit(ADD_ITEM_STEP);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      // 日本語入力の変換中の Escape は変換の取り消しなので、閉じない。
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onOutside);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onOutside);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    if (containerRef.current) {
      setOpenUp(popoverOpensUp(containerRef.current.getBoundingClientRect(), window.innerHeight, 280));
    }
    inputRef.current?.focus();
  }, [open]);

  const matched = useMemo(() => {
    return options
      .filter((option) => option.category !== "avatar" && option.category !== "world")
      .filter((option) => !linkedIds.has(option.boothId))
      .filter((option) => matchesSearch(`${option.title}\n${option.shop}\n${option.boothId}`, query));
  }, [options, linkedIds, query]);
  const visible = matched.slice(0, limit);
  const remaining = matched.length - visible.length;

  async function add(boothId: string) {
    setBusy(true);
    try {
      await api.attachProductToAvatar(avatarId, boothId);
      setOpen(false);
      setQuery("");
      notify("アイテムを追加しました");
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="avatar-add" ref={containerRef}>
      <button
        ref={triggerRef}
        className="button secondary"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        アイテムを追加
      </button>
      {open && (
        <div className={openUp ? "avatar-add-panel up" : "avatar-add-panel"} role="dialog" aria-label="アイテムを追加">
          <input
            ref={inputRef}
            className="search"
            type="search"
            value={query}
            placeholder="商品を検索"
            aria-label="追加する商品を検索"
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="picker">
            {visible.length === 0 && <p className="meta">追加できる商品がありません。</p>}
            {visible.map((option) => (
              <button
                key={option.boothId}
                className="button"
                type="button"
                disabled={busy}
                onClick={() => void add(option.boothId)}
              >
                {option.title}
              </button>
            ))}
            {remaining > 0 && (
              <button
                className="button secondary picker-more"
                type="button"
                onClick={() => setLimit((value) => value + ADD_ITEM_STEP)}
              >
                さらに表示 <span className="label-detail">残り {remaining} 件</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function UnsupportedOutfits({
  items,
  itemCardProps,
}: {
  items: ItemView[];
  itemCardProps: (item: ItemView) => {
    item: ItemView;
    remoteProbeStatus: RemoteProbeStatus;
    onRetryRemoteProbe: () => void;
  };
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(30);
  const needle = useDeferredValue(query);
  const matches = useMemo(
    () =>
      items.filter((item) =>
        matchesSearch(`${item.title}\n${item.shop}\n${item.boothId}`, needle),
      ),
    [items, needle],
  );

  return (
    <details
      className="generic unsupported-outfits"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>ほかの衣装 {items.length} 件</summary>
      {open && (
        <>
          <p className="meta">
            このアバターや共通素体への対応が登録されていない衣装です。対応の有無は商品ページで確認してください。もちふぃった～などで調整する衣装の候補としても使えます。
          </p>
          <input
            className="search"
            type="search"
            aria-label="ほかの衣装を検索"
            placeholder="商品名・ショップ名・商品IDで検索"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setLimit(30);
            }}
          />
          <p className="meta">
            {matches.length} 件中 {Math.min(limit, matches.length)} 件を表示
          </p>
          {matches.length === 0 && (
            <p className="empty">該当する衣装はありません。</p>
          )}
          <div className="stack">
            {matches.slice(0, limit).map((item) => (
              <ItemCard key={item.boothId} {...itemCardProps(item)} />
            ))}
          </div>
          {matches.length > limit && (
            <button
              className="button secondary"
              type="button"
              onClick={() => setLimit((value) => value + 30)}
            >
              さらに表示
            </button>
          )}
        </>
      )}
    </details>
  );
}

/** アバター詳細の「状態」の絞り込み。 */
export type ItemStatusFilter = "all" | "local" | "remote" | "missing" | "notInstalled";

/**
 * 商品が「状態」の絞り込みに合うか。`finished` はこの起動中に受け取り終えたファイル、
 * `installed` は選んだプロジェクトに入っている商品（無ければ「未導入」は絞り込まない）。
 */
export function matchesItemStatus(
  item: Pick<ItemView, "boothId" | "downloads" | "localFileCount">,
  status: ItemStatusFilter,
  finished: (file: DownloadView) => boolean,
  installed: ReadonlyMap<string, unknown> | null,
): boolean {
  if (status === "all") return true;
  if (status === "notInstalled") return installed ? !installed.has(item.boothId) : true;
  const hasLocal = item.localFileCount > 0 || item.downloads.some((file) => file.state === "local" || finished(file));
  const hasRemote = item.downloads.some((file) => file.state === "remote");
  if (status === "local") return hasLocal;
  if (status === "remote") return !hasLocal && hasRemote;
  // ファイル情報の無い商品は「未ダウンロード」に入れない（ダウンロードできるファイルが分かっていない）。
  return !hasLocal && !hasRemote && item.downloads.some((file) => file.state === "missing");
}

export interface AssetRowOptions {
  select: (event: React.MouseEvent | React.KeyboardEvent, checkbox: boolean) => void;
  status: string;
}

export function ItemCard({
  item,
  movable = false,
  onDragChange,
  remoteProbeStatus = "ok",
  onRetryRemoteProbe,
  selectable = false,
  selected = false,
  tabStop = false,
  onSelect,
  hideFiles = false,
  focused = false,
  unityInstall,
  showAvatars = false,
  setAvatarId,
  genreKind,
  onPreviewItem,
  explorer,
  filesOnly = false,
}: {
  explorer?: AssetRowOptions;
  filesOnly?: boolean;
  item: ItemView;
  movable?: boolean;
  onDragChange?: (boothId: string | null) => void;
  remoteProbeStatus?: RemoteProbeStatus;
  onRetryRemoteProbe?: () => void;
  selectable?: boolean;
  selected?: boolean;
  tabStop?: boolean;
  onSelect?: () => void;
  /** ヒーロー直下のアセット一覧へ移したとき、カード内のファイル行を隠す */
  hideFiles?: boolean;
  /** ほかの画面（購入履歴など）から開いた商品。枠で示す。 */
  focused?: boolean;
  /** 選んだ Unity プロジェクトに入っていると分かった商品の印（docs/unity-projects.md の段階 2）。 */
  unityInstall?: { verdict: "installed" | "partial"; project: string };
  /** アセット一覧・検索結果などで対応アバター名チップを表示する。 */
  showAvatars?: boolean;
  /** アバター詳細で表示中のアバター ID。ドラッグ先の優先順位に使う。 */
  setAvatarId?: string;
  /** 一覧の種類（アセット / ワールド）。右クリックメニューのジャンル一覧に使う。 */
  genreKind?: GenreKind;
  /** 右クリックメニューの「プレビューで見る」からプレビューを開いて選択する。 */
  onPreviewItem?: () => void;
}) {
  const { refresh, notify, fail, openInUnity } = useShell();
  const localOpener = useOpenLocalFile({ notify, fail, openInUnity });
  const rightPanel = useRightPanelPreviewOptional();
  const setDrag = useProductSetDrag(item, setAvatarId);
  const productMenu = useProductContextMenu({
    item,
    genreKind,
    setAvatarId,
    onPreview: onPreviewItem ?? onSelect,
  });
  const menuHandlers = contextMenuProps(productMenu.contextMenu, productMenu.buildEntries, {
    label: `${item.title}の操作`,
  });
  const canDrag = movable || setDrag.canDragForSet;
  const [busy, setBusy] = useState("");
  const [checkingFiles, setCheckingFiles] = useState(false);
  const [avatarsExpanded, setAvatarsExpanded] = useState(false);
  const checkKind = fileCheckKind(item);

  async function checkFiles(kind: FileCheckKind) {
    if (checkingFiles) return;
    setCheckingFiles(true);
    try {
      notify(await runFileCheck(kind, item.boothId));
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setCheckingFiles(false);
    }
  }

  async function pull(file: DownloadView) {
    setBusy(file.filename);
    try {
      notify(await copyWithConfirm("pull", file.filename, (overwrite) => api.pullRemoteFile(item.boothId, file.variation, file.filename, overwrite)));
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy("");
    }
  }

  async function push(file: DownloadView) {
    setBusy(file.filename);
    try {
      notify(await copyWithConfirm("push", file.filename, (overwrite) => api.pushRemoteFile(item.boothId, file.variation, file.filename, overwrite)));
      refresh();
    } catch (err) {
      fail(errorText(err));
    } finally {
      setBusy("");
    }
  }

  const avatars = item.compatibleAvatars ?? [];
  return (
    <article
      id={selectable || focused ? `product-${item.boothId}` : undefined}
      className={`item${explorer ? " asset-row" : filesOnly ? " asset-files" : ""}${selected ? " selected" : ""}${focused ? " focused" : ""}`}
      aria-current={selected ? "true" : undefined}
      tabIndex={selectable ? (tabStop ? 0 : -1) : undefined}
      draggable={canDrag}
      onClick={(event) => {
        if (!onSelect && !explorer) return;
        const target = event.target;
        if (target instanceof Element && target.closest("button:not(.presence), a, input, textarea, select, summary, label, [role='menu'], [role='dialog']")) return;
        const selection = typeof window !== "undefined" ? window.getSelection?.() : null;
        if (selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode)) return;
        if (explorer) explorer.select(event, false);
        else onSelect?.();
      }}
      onContextMenu={menuHandlers.onContextMenu}
      onKeyDown={(event) => {
        menuHandlers.onKeyDown(event);
        if (event.defaultPrevented) return;
        if (!onSelect && !explorer) return;
        if (event.key !== " " && event.key !== "Spacebar" && !(explorer && event.key === "Enter")) return;
        const target = event.target;
        if (!(target instanceof Element)) return;
        if (target.closest("button, a, input, textarea, select, summary, label")) return;
        event.preventDefault();
        if (explorer) explorer.select(event, event.key !== "Enter");
        else onSelect?.();
      }}
      onDragStart={(event) => {
        if (!canDrag) return;
        const target = event.target as HTMLElement | null;
        if (target?.closest("button, a, input, textarea, select, summary, label")) {
          event.preventDefault();
          return;
        }
        if (setDrag.canDragForSet) {
          setDrag.startDrag(event, movable);
        } else if (movable) {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", item.boothId);
        }
        event.currentTarget.classList.add("dragging");
        if (movable) onDragChange?.(item.boothId);
      }}
      onDragEnd={(event) => {
        event.currentTarget.classList.remove("dragging");
        if (movable) onDragChange?.(null);
        setDrag.endDrag();
      }}
    >
      {explorer && <input type="checkbox" checked={selected} aria-label={item.title + " を選択"}
        onChange={() => {}} onClick={event => explorer.select(event, true)} />}
      {!filesOnly && <Thumb path={item.thumbnailPath} url={item.thumbnailUrl} name={item.title} small />}
      <div className={explorer ? "asset-title" : undefined}>
        {!filesOnly && <>
        <h3 title={item.title}>
          {item.title}
          {item.classificationPinned && <span className="badge">手動</span>}
          {item.editionUnset && <span className="badge" title={EDITION_UNSET_HINT}>対応版未設定</span>}
          {item.unpublished && <span className="badge">非公開</span>}
          {item.isFree && <span className="badge">無料</span>}
          {item.isAdult && <span className="badge adult">R-18</span>}
          {unityInstall && (
            <span className="badge project-installed" title={`${unityInstall.project} に入っています`}>
              {unityInstall.verdict === "installed" ? "導入済み" : "一部導入済み"}
            </span>
          )}
          {!explorer && <FileMark
            presence={filePresence(item.downloads, item.localFileCount)}
            onClick={() => document.getElementById(`files-${item.boothId}`)?.scrollIntoView({ block: "nearest" })}
          />}
        </h3>
        <div className="meta">
          {item.shop}
          {item.viaBaseBody ? " ・ 同じ素体" : ""}
          {item.isGeneric ? " ・ 汎用" : ""}
        </div>
        {showAvatars && (item.compatibleAvatars?.length ?? 0) > 0 && (
          <div className="item-avatars" aria-label="対応アバター">
            {(avatarsExpanded ? item.compatibleAvatars! : item.compatibleAvatars!.slice(0, 6)).map((avatar) => (
              <a
                key={avatar.id}
                className="chip item-avatar-chip"
                href={`#/avatar/${encodeURIComponent(avatar.id)}`}
              >
                {avatar.displayName}
              </a>
            ))}
            {!avatarsExpanded && item.compatibleAvatars!.length > 6 && (
              <button
                type="button"
                className="chip item-avatar-more"
                onClick={() => setAvatarsExpanded(true)}
              >
                +{item.compatibleAvatars!.length - 6}
              </button>
            )}
          </div>
        )}
        </>}
        {!explorer && item.isAdult && item.descriptionSnippet && (
          <details className="adult-note">
            <summary>説明を表示</summary>
            <p>{item.descriptionSnippet}</p>
          </details>
        )}
        {!explorer && item.variations.length > 0 && (
          <div className="variations">
            {item.variations.map((variation) => (
              <span key={variation.name} className={variation.owned ? "variation-chip" : "variation-chip off"}>
                {variation.name}{!variation.owned && <span>未購入</span>}
              </span>
            ))}
          </div>
        )}
        {!explorer && <div id={`files-${item.boothId}`}>
          {/* 「ファイル情報なし」は題の横の印で分かる。ファイルを読むボタンが無いときだけ、次にすることを添える。 */}
          {!hideFiles && item.downloads.length === 0 && item.localFileCount === 0 && !checkKind && (
            <p className="meta">ファイル情報がまだありません。BOOTH のライブラリを取り込み直すか、インポートの「PC のファイルを結び付ける」でフォルダをスキャンしてください。</p>
          )}
          {!hideFiles && checkKind && (
            <div className="free-file-check">
              <button className="button secondary" type="button" disabled={checkingFiles} onClick={() => void checkFiles(checkKind)}>
                {fileCheckLabel(checkKind, checkingFiles)}
              </button>
            </div>
          )}
          {!hideFiles && item.downloads.length > 0 &&
            item.remoteConfigured &&
            ((item.remoteChecked && !item.remoteReachable) || remoteProbeStatus === "failed") && (
              <p className="meta">リモートのフォルダを確認できません。接続してからもう一度開いてください。</p>
            )}
          {!hideFiles && remoteProbeStatus === "failed" && onRetryRemoteProbe && (
            <button className="button secondary" type="button" onClick={onRetryRemoteProbe}>
              もう一度確認
            </button>
          )}
          {!hideFiles && item.downloads.length > 0 && (
            <DownloadFiles
              item={item}
              remoteProbeStatus={remoteProbeStatus}
              busy={busy}
              pull={(file) => void pull(file)}
              push={(file) => void push(file)}
            />
          )}
          {!hideFiles && item.localFileCount > 0 && (
            <ul className="file-list">
              {item.localFiles.map((file) => (
                <li key={file.path}>
                  <button type="button" onClick={() => localOpener.openFile(file, item.boothId)}>
                    {file.isDir ? "フォルダ" : "ファイル"} {file.filename}
                  </button>
                  <span className="row-actions">
                    {rightPanel && (file.isDir || isZipPath(file.path)) && (
                      <button
                        className="button secondary"
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          rightPanel.openFilesAt(file.path);
                        }}
                      >
                        ファイルタブで見る
                      </button>
                    )}
                    {!file.isDir && isUnityOpenableName(file.filename) && (
                      <UnityOpenButton className="button secondary" target={{ path: file.path, boothId: item.boothId }} notify={notify} fail={fail} />
                    )}
                    <span>{formatBytes(file.size)}</span>
                  </span>
                </li>
              ))}
              {item.localFileCount > item.localFiles.length && (
                <li>ほか {item.localFileCount - item.localFiles.length} 件</li>
              )}
            </ul>
          )}
        </div>}
      </div>
      {explorer && <>
        <span className="asset-shop" title={item.shop}>{item.shop || "—"}</span>
        <span className="asset-target" title={avatars.map(a => a.displayName).join("、")}>
          {avatars[0] ? <a href={"#/avatar/" + encodeURIComponent(avatars[0].id)}>{avatars[0].displayName}</a> : item.isGeneric ? "汎用" : "—"}
          {avatars.length > 1 && <small> +{avatars.length - 1}</small>}
        </span>
        <span className="asset-status" data-saved={item.localFileCount > 0 || item.downloads.some(d => d.state === "local")}>{explorer.status}</span>
      </>}
      {!filesOnly && <div className="row-actions">
        <ProductSetQuickAction item={item} />
        {explorer && <button type="button" className="asset-detail-button" title="詳細を開く" aria-label={item.title + " の詳細を開く"} onClick={onPreviewItem}>
          <svg width="17" height="17" viewBox="0 0 18 18" className="nav-icon" aria-hidden="true"><rect x="2" y="3" width="14" height="12" rx="2"/><path d="M10 3v12"/></svg>
        </button>}
        <button className="button secondary" type="button" onClick={() => void openBoothLink(item.url)}>BOOTH</button>
        <ExcludeProductButton setItem={item} boothId={item.boothId} title={item.title} category={item.category} genre={item.genre} classificationPinned={item.classificationPinned} />
      </div>}
      {localOpener.dialog}
      {setDrag.tray}
      {productMenu.dialog}
    </article>
  );
}

function hasRealFileName(filename: string): boolean {
  return !/^\d{4,12}$/.test(filename);
}

function DownloadFiles({
  item,
  remoteProbeStatus,
  busy,
  pull,
  push,
}: {
  item: ItemView;
  remoteProbeStatus: RemoteProbeStatus;
  busy: string;
  pull: (file: DownloadView) => void;
  push: (file: DownloadView) => void;
}) {
  const { fail } = useShell();
  // 受け取りは App の一覧が持つ。別のファイルと並行して進み、画面を移っても続く。
  const downloads = useDownloads();
  const receive = (file: DownloadView) =>
    downloads.start({
      boothId: item.boothId,
      variation: file.variation,
      filename: file.filename,
      title: item.title,
      accountId: file.accountId ?? null,
      downloadableId: file.downloadableId ?? null,
    });

  const present = item.downloads.filter((file) => file.state !== "missing");
  const missing = item.downloads.filter((file) => file.state === "missing" && !file.superseded);
  const superseded = item.downloads.filter((file) => file.state === "missing" && Boolean(file.superseded));
  const foldMissing = missing.length >= 4;
  const unnamed = item.downloads.some((file) => !hasRealFileName(file.filename));
  const row = (file: DownloadView) => (
    <DownloadRow
      key={`${file.variation}:${file.filename}:${file.state}`}
      file={file}
      item={item}
      remoteProbeStatus={remoteProbeStatus}
      busy={busy}
      entry={
        downloads.board.entries.find(
          (entry) =>
            entry.key === downloadKey({ boothId: item.boothId, variation: file.variation, filename: file.filename }),
        ) ?? null
      }
      finished={finishedPathIn(downloads.board.entries, item.boothId, file)}
      canReceive={true}
      pull={pull}
      push={push}
      receive={receive}
      reveal={(path) => revealSaved(path, fail)}
    />
  );
  return (
    <>
      {unnamed && (
        <p className="meta">
          ファイル名を取得できていません。BOOTH から商品情報を読み込み直してください。
        </p>
      )}
      <ul className="file-list">
        {present.map(row)}
        {foldMissing ? (
          <li className="download-fold">
            <details>
              <summary>未ダウンロード {missing.length}件</summary>
              <ul className="file-list">{missing.map(row)}</ul>
            </details>
          </li>
        ) : (
          missing.map(row)
        )}
        {superseded.length > 0 && (
          <li className="download-fold superseded-fold">
            <details>
              <summary>以前のファイル {superseded.length}件</summary>
              <ul className="file-list">{superseded.map(row)}</ul>
            </details>
          </li>
        )}
      </ul>
    </>
  );
}

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? "";
}

/** 完了イベントが持つ移動先のパス。行の名前が実際のファイル名に変わった場合も拾う。 */
export function finishedPath(live: BoothFileStatus | null, file: DownloadView): string | null {
  if (!live || live.phase !== "done" || !live.path) return null;
  if (live.variation !== file.variation) return null;
  if (live.filename !== file.filename && baseName(live.path) !== file.filename) return null;
  return live.path;
}

/** 一覧の終わった項目のうち、この行のファイルを移した先。行の名前が実際のファイル名に変わった場合も拾う。 */
export function finishedPathIn(entries: DownloadEntry[], boothId: string, file: DownloadView): string | null {
  for (const entry of entries) {
    if (entry.boothId !== boothId || entry.phase !== "done") continue;
    const path = finishedPath(
      { boothId, variation: entry.variation, filename: entry.filename, phase: "done", message: entry.message, path: entry.path },
      file,
    );
    if (path) return path;
  }
  return null;
}

function revealSaved(path: string, fail: (message: string) => void) {
  void revealInFolder(path).catch((err: unknown) => fail(`保存先を開けませんでした: ${errorText(err)}`));
}

function DownloadRow({
  file,
  item,
  remoteProbeStatus,
  busy,
  entry,
  finished,
  canReceive,
  pull,
  push,
  receive,
  reveal,
}: {
  file: DownloadView;
  item: ItemView;
  remoteProbeStatus: RemoteProbeStatus;
  busy: string;
  entry: DownloadEntry | null;
  finished: string | null;
  canReceive: boolean;
  pull: (file: DownloadView) => void;
  push: (file: DownloadView) => void;
  receive: (file: DownloadView) => void;
  reveal: (path: string) => void;
}) {
  const { notify, fail } = useShell();
  const rightPanel = useRightPanelPreviewOptional();
  const status = entry && (file.state === "missing" || entry.phase === "error") ? entry : null;
  const running = entry !== null && isDownloadActive(entry);
  const savedPath = file.state === "local" && file.localPath ? file.localPath : finished;
  const remoteOpenPath = file.state === "remote" && file.remotePath ? file.remotePath : null;
  const unityPath = savedPath ?? remoteOpenPath;
  const zipInspectPath = unityPath && isZipPath(unityPath) ? unityPath : null;
  const offer = file.state === "missing" && canReceive && !finished;
  return (
    <li className={`download-row ${file.state}`}>
      <div>
        <span className="download-name">{file.filename}</span>
        {file.isNew ? <span className="badge new-file">新しいファイル</span> : null}
        {file.accountColor && file.accountName ? (
          <span className="account-tag" title={`取得元: ${file.accountName}`}>
            <span className="account-color-dot" data-account-color={file.accountColor} aria-hidden="true" />
            <span>{file.accountName}</span>
          </span>
        ) : null}
        {file.variation ? <span className="meta"> {file.variation}</span> : null}
        <span className={status?.phase === "error" ? "meta error-text" : `meta state-${file.state}`}>
          {" "}
          {status ? downloadDetail(status) : placeLabelForFile(file, item, remoteProbeStatus)}
        </span>
        {file.sizeBytes != null && file.sizeBytes > 0 ? <span className="meta"> {formatBytes(file.sizeBytes)}</span> : null}
      </div>
      <div className="row-actions">
        {offer && (
          <button
            className="button secondary"
            type="button"
            disabled={running}
            onClick={(event) => {
              event.stopPropagation();
              receive(file);
            }}
          >
            {running ? (entry?.phase === "queued" ? "順番待ち" : "ダウンロード中") : "ダウンロード"}
          </button>
        )}
        {savedPath && (
          <button
            className="button secondary"
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              reveal(savedPath);
            }}
          >
            保存先を開く
          </button>
        )}
        {rightPanel && zipInspectPath && (
          <button
            className="button secondary"
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              rightPanel.openFilesAt(zipInspectPath);
            }}
          >
            ファイルタブで見る
          </button>
        )}
        {unityPath && isUnityOpenableName(unityPath) && (
          <UnityOpenButton className="button secondary" target={{ path: unityPath, boothId: item.boothId }} notify={notify} fail={fail} />
        )}
        {file.state === "local" && item.remoteConfigured && item.remoteReachable && (
          <button
            className="button secondary"
            type="button"
            disabled={busy === file.filename}
            onClick={(event) => {
              event.stopPropagation();
              push(file);
            }}
          >
            {busy === file.filename ? "コピー中" : "リモートへコピー"}
          </button>
        )}
        {file.state === "remote" && item.remoteChecked && (
          <button
            className="button secondary"
            type="button"
            disabled={busy === file.filename}
            onClick={(event) => {
              event.stopPropagation();
              pull(file);
            }}
          >
            {busy === file.filename ? "コピー中" : "ローカルへコピー"}
          </button>
        )}
      </div>
    </li>
  );
}
