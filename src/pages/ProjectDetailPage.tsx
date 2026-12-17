import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, chooseProjectThumbnail, onUnityIndexChanged, revealInFolder } from "../api";
import { useAssetSets } from "../assetSets";
import { useShell } from "../App";
import { useRightPanelPreviewOptional } from "../components/RightPanel";
import { UnityBridgePrompt, useOpenUnityProject, useUnityProjects } from "../components/UnityProjects";
import { mediaSrc } from "../media";
import { useRemoteProductProbe } from "../remoteProductProbe";
import { matchesSearch } from "../searchUtils";
import { GENRE_LABEL } from "../types";
import type { AvatarCard, ItemView, ProjectContents, ProjectProduct } from "../types";
import { errorText } from "../ui";
import { ItemCard } from "./AvatarDetailPage";
import {
  PROJECT_KIND_LABEL,
  VERDICT_LABEL,
  backgroundSyncProgress,
  bodySuggestions,
  canOpenProject,
  hasUnityBridgePackage,
  needsScan,
  projectProductHref,
  projectSections,
  projectStateNote,
  resolveProjectThumb,
  scannedLabel,
  versionLines,
  vpmPackageLabel,
} from "../unityProjects";

/** 「まだ入っていない対応アセット」を一度に出す件数。 */
const SUGGESTION_PAGE = 30;

/** プロジェクトの詳細（docs/unity-projects.md の段階 2）。入っている商品を GUID の一致で見せる。読むだけ。 */
export function ProjectDetailPage({ id }: { id: string }) {
  const openSavedAvatars = useAssetSets()?.openSavedAvatars;
  const { fail, notify, progressBoard } = useShell();
  const { list, apply } = useUnityProjects();
  const bgSync = backgroundSyncProgress(progressBoard);
  const { open, opening } = useOpenUnityProject();
  const project = list?.projects.find((item) => item.id === id) ?? null;
  const [contents, setContents] = useState<ProjectContents | null>(null);
  const [allAvatars, setAllAvatars] = useState<AvatarCard[]>([]);
  const [avatarsById, setAvatarsById] = useState<Map<string, AvatarCard>>(new Map());
  const [linkBusy, setLinkBusy] = useState(false);
  const [thumbBusy, setThumbBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bridgeHintDismissed, setBridgeHintDismissed] = useState(() => {
    try {
      return window.sessionStorage.getItem(`vrclibman.projectDetail.bridgeHintDismissed.${id}`) === "1";
    } catch {
      return false;
    }
  });
  const autoScanned = useRef<string | null>(null);

  useEffect(() => {
    try {
      setBridgeHintDismissed(window.sessionStorage.getItem(`vrclibman.projectDetail.bridgeHintDismissed.${id}`) === "1");
    } catch {
      setBridgeHintDismissed(false);
    }
  }, [id]);

  const dismissBridgeHint = () => {
    setBridgeHintDismissed(true);
    try {
      window.sessionStorage.setItem(`vrclibman.projectDetail.bridgeHintDismissed.${id}`, "1");
    } catch {
      // sessionStorage が使えない環境では画面状態だけ閉じる。
    }
  };

  useEffect(() => {
    let live = true;
    api.avatars().then(
      (cards) => {
        if (live) {
          setAllAvatars(cards);
          setAvatarsById(new Map(cards.map((card) => [card.id, card])));
        }
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);

  // いま表示しているプロジェクト。調べている間に別のプロジェクトへ移ったら、遅れて届いた結果を捨てる。
  const shown = useRef(id);
  shown.current = id;

  const scan = useCallback(async (force = true) => {
    setScanning(true);
    setError(null);
    try {
      const value = await api.scanUnityProject(id, force);
      if (shown.current === id) setContents(value);
    } catch (err) {
      if (shown.current === id) setError(errorText(err));
    } finally {
      if (shown.current === id) setScanning(false);
    }
  }, [id]);

  useEffect(() => {
    let cancelled = false;
    setContents(null);
    setError(null);
    setScanning(false);
    const load = () =>
      api.unityProjectContents(id).then(
        (value) => {
          if (!cancelled) setContents(value);
        },
        (err: unknown) => {
          if (!cancelled) fail(errorText(err));
        },
      );
    void load();
    // ライブラリの索引が変わった（裏でファイルを読んだ）ら、結果を読み直す。調べ直しはしない。
    const stop = onUnityIndexChanged(() => {
      if (!cancelled) void load();
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [id, fail]);

  // 結果が無いか古ければ、開いたときに 1 回だけ優先して調べる（直前に裏の照合が終わっていれば再走査しない）。
  useEffect(() => {
    if (!contents || !project || project.state !== "ok" || autoScanned.current === id) return;
    if (needsScan(contents)) {
      autoScanned.current = id;
      void scan(false);
    }
  }, [contents, project, id, scan]);

  const sections = useMemo(() => (contents ? projectSections(contents) : null), [contents]);
  const bodies = useMemo(() => bodySuggestions(contents, project), [contents, project]);
  const [installedQuery, setInstalledQuery] = useState("");
  const [suggestionsQuery, setSuggestionsQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const rightPanel = useRightPanelPreviewOptional();
  const previewOpen = rightPanel?.previewActive ?? false;
  const publishPreview = rightPanel?.publishPreview;

  useEffect(() => {
    setInstalledQuery("");
    setSuggestionsQuery("");
    setSelectedId(null);
  }, [id]);

  // 結び付けたアバターに対応していて、入っていないと分かった商品。結果が変わるたびに読み直す。
  const [suggestions, setSuggestions] = useState<ItemView[]>([]);
  const [shownSuggestions, setShownSuggestions] = useState(SUGGESTION_PAGE);
  const filteredInstalled = useMemo(() => {
    const items = sections?.installed ?? [];
    if (!installedQuery.trim()) return items;
    return items.filter((product) =>
      matchesSearch(
        [product.title, product.boothId, ...product.packages.map((pkg) => pkg.name)].join("\n"),
        installedQuery,
      ),
    );
  }, [sections, installedQuery]);
  const filteredSuggestions = useMemo(() => {
    if (!suggestionsQuery.trim()) return suggestions;
    return suggestions.filter((item) =>
      matchesSearch(
        [item.title, item.shop, item.boothId, item.genre ? (GENRE_LABEL[item.genre] ?? item.genre) : ""].join("\n"),
        suggestionsQuery,
      ),
    );
  }, [suggestions, suggestionsQuery]);
  // 見せている分だけ、リモートにあるファイルを確かめる（アバター詳細と同じ）。
  const shownSuggestionItems = useMemo(
    () => filteredSuggestions.slice(0, shownSuggestions),
    [filteredSuggestions, shownSuggestions],
  );
  const suggestionProbe = useRemoteProductProbe(shownSuggestionItems);
  const probedSuggestions = useMemo(
    () => new Map(suggestionProbe.items.map((item) => [item.boothId, item])),
    [suggestionProbe.items],
  );
  const selectedSuggestion = selectedId
    ? probedSuggestions.get(selectedId) ?? suggestions.find((item) => item.boothId === selectedId) ?? null
    : null;
  const clearSelection = useCallback(() => setSelectedId(null), []);
  const publishedSuggestion = previewOpen ? selectedSuggestion : null;
  useEffect(() => {
    publishPreview?.({ item: publishedSuggestion, clear: clearSelection });
  }, [publishPreview, publishedSuggestion, clearSelection]);
  useEffect(() => () => publishPreview?.(null), [publishPreview]);
  const avatarKey = project?.avatars.map((avatar) => avatar.id).join(",") ?? "";
  useEffect(() => {
    setSuggestions([]);
    setShownSuggestions(SUGGESTION_PAGE);
    if (!contents || contents.scannedAt == null || !avatarKey) return;
    let cancelled = false;
    api.unityProjectSuggestions(id).then(
      (value) => {
        if (!cancelled) setSuggestions(value.items);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [id, contents, avatarKey]);

  const setAvatarLink = async (avatarId: string, linked: boolean) => {
    const avatarName = project?.avatars.find((avatar) => avatar.id === avatarId)?.name;
    setLinkBusy(true);
    try {
      apply(await api.linkUnityProjectAvatar(id, avatarId, linked));
      if (!linked && avatarName) {
        notify(`${avatarName} の結び付けを外しました`, {
          label: "元に戻す",
          run: async () => {
            try {
              apply(await api.linkUnityProjectAvatar(id, avatarId, true));
            } catch (err) {
              fail(errorText(err));
            }
          },
        });
      }
    } catch (err) {
      fail(errorText(err));
    } finally {
      setLinkBusy(false);
    }
  };
  const linkBody = (avatarId: string) => setAvatarLink(avatarId, true);

  const pickThumbnail = async () => {
    if (!project) return;
    setThumbBusy(true);
    try {
      const sourcePath = await chooseProjectThumbnail();
      if (!sourcePath) return;
      apply(await api.setUnityProjectThumbnail(project.id, sourcePath));
      notify(`${project.name} のサムネイルを設定しました`);
    } catch (err) {
      fail(errorText(err));
    } finally {
      setThumbBusy(false);
    }
  };

  const clearThumbnail = async () => {
    if (!project) return;
    setThumbBusy(true);
    try {
      apply(await api.clearUnityProjectThumbnail(project.id));
      notify(`${project.name} のサムネイルを外しました`);
    } catch (err) {
      fail(errorText(err));
    } finally {
      setThumbBusy(false);
    }
  };

  if (list && !project) {
    return (
      <section>
        <p className="back-link-row"><a className="button back-link" href="#/projects">プロジェクト一覧へ戻る</a></p>
        <div className="empty"><p>プロジェクトが見つかりません。一覧から隠したか、ALCOM の一覧から消えた可能性があります。</p></div>
      </section>
    );
  }
  const note = project ? projectStateNote(project) : null;
  const thumb = project ? resolveProjectThumb(project, avatarsById) : null;
  const linkedAvatarIds = new Set(project?.avatars.map((avatar) => avatar.id) ?? []);
  const linkableAvatars =
    project && project.kind !== "world" ? allAvatars.filter((avatar) => !linkedAvatarIds.has(avatar.id)) : [];
  const ownedLinkable = linkableAvatars.filter((avatar) => avatar.owned);
  const unownedLinkable = linkableAvatars.filter((avatar) => !avatar.owned);

  return (
    <section className="project-detail">
      <p className="back-link-row"><a className="button back-link" href="#/projects">プロジェクト一覧へ戻る</a></p>
      <div className="page-head">
        <div className="project-detail-head-main">
          {project && (
            <div className="project-detail-thumb" title={thumb?.label}>
              {thumb?.src ? (
                <img className="project-thumb-img" src={thumb.src} alt="" />
              ) : (
                <span className="project-thumb-placeholder" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                    {project.kind === "world" ? (
                      <>
                        <circle cx="12" cy="12" r="9" />
                        <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
                      </>
                    ) : (
                      <>
                        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
                        <path d="M12 10.5l3 1.7v3.4l-3 1.7-3-1.7v-3.4l3-1.7z" />
                      </>
                    )}
                  </svg>
                </span>
              )}
            </div>
          )}
          <div>
            <h1>{project?.name ?? "プロジェクト"}</h1>
            {project && (
              <p>
                {[PROJECT_KIND_LABEL[project.kind], project.version && `Unity ${project.version}`, note].filter(Boolean).join("・")}
              </p>
            )}
            {project && project.kind !== "world" && (
              <div className="project-detail-avatars">
                {project.avatars.map((avatar) => (
                  <span className="chip project-avatar" key={avatar.id}>
                    <a href={`#/avatar/${encodeURIComponent(avatar.id)}`}>{avatar.name}</a>
                    <button
                      className="chip-remove"
                      type="button"
                      aria-label={`${avatar.name} の結び付けを外す`}
                      title="結び付けを外す"
                      disabled={linkBusy}
                      onClick={() => void setAvatarLink(avatar.id, false)}
                    >
                      ×
                    </button>
                  </span>
                ))}
                {linkableAvatars.length > 0 && (
                  <select
                    className="project-avatar-add"
                    aria-label={`${project.name} にアバターを結び付ける`}
                    value=""
                    disabled={linkBusy}
                    onChange={(event) => {
                      if (event.target.value) void setAvatarLink(event.target.value, true);
                    }}
                  >
                    <option value="">
                      {project.avatars.length === 0 ? "アバターを結び付ける…" : "ほかのアバターも結び付ける…"}
                    </option>
                    {ownedLinkable.length > 0 && (
                      <optgroup label="所持アバター">
                        {ownedLinkable.map((avatar) => (
                          <option key={avatar.id} value={avatar.id}>
                            {avatar.displayName}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {unownedLinkable.length > 0 && (
                      <optgroup label="未所持アバター">
                        {unownedLinkable.map((avatar) => (
                          <option key={avatar.id} value={avatar.id}>
                            {avatar.displayName}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                )}
              </div>
            )}
          </div>
        </div>
        {project && (
          <div className="button-row">
            {openSavedAvatars && project.state === "ok" && project.kind !== "world" && (
              <button className="button secondary" type="button" onClick={() => openSavedAvatars(project)}>アバターからセット作成</button>
            )}
            <button className="button primary" type="button" disabled={!canOpenProject(project) || opening === project.id} onClick={() => void open(project)}>
              {project.running === "open" ? "開いています" : "開く"}
            </button>
            <button className="button secondary" type="button" disabled={scanning || project.state !== "ok"} onClick={() => void scan(true)}>
              {scanning ? "調べています…" : "調べ直す"}
            </button>
            <button
              className="button secondary"
              type="button"
              disabled={project.state === "missing"}
              onClick={() => void revealInFolder(project.path).catch((err: unknown) => fail(errorText(err)))}
            >
              フォルダを表示
            </button>
            <button className="button secondary" type="button" disabled={thumbBusy} onClick={() => void pickThumbnail()}>
              サムネイルを設定…
            </button>
            {project.thumbnailPath && (
              <button className="button secondary" type="button" disabled={thumbBusy} onClick={() => void clearThumbnail()}>
                サムネイルを外す
              </button>
            )}
          </div>
        )}
      </div>

      <p className="meta project-scan-note" role="status">
        {scanning
          ? "ライブラリの Unity パッケージと、このプロジェクトの Assets を照らし合わせています…"
          : contents
            ? `${scannedLabel(contents.scannedAt)}${contents.stale ? "（再確認が必要です）" : ""}`
            : "読み込んでいます…"}
      </p>
      {!bridgeHintDismissed && project && project.state === "ok" && (project.bridgeNeedsRepair || !hasUnityBridgePackage(project)) && (
        <UnityBridgePrompt scope="project" projects={[project]} onInstalled={apply} onDismiss={dismissBridgeHint} />
      )}
      {error && <p className="note note-strong">{error}</p>}
      {contents && contents.scannedAt != null && !contents.complete && !contents.stale && !scanning && (
        <p className="note note-strong">プロジェクトが大きいか、読めないファイルがあったため、途中までしか調べられませんでした。ここに無い商品も、入っていないとは限りません。</p>
      )}

      {bodies.map((product) =>
        product.link?.avatarId ? (
          <p className="note project-body-suggestion" key={product.boothId}>
            <span>このプロジェクトに「{product.title}」が入っています。このアバターと結び付けると、アバター詳細から開けて、対応アセットの印も出ます。</span>
            <button className="button secondary" type="button" onClick={() => void linkBody(product.link!.avatarId!)}>
              結び付ける
            </button>
          </p>
        ) : null,
      )}

      {contents?.scannedAt != null && contents.stale && !scanning && (
        <p className="note">
          {bgSync
            ? "裏でプロジェクトを照らし合わせています。終わると自動で更新されます。"
            : "前に調べたあとにライブラリが変わったか、このプロジェクトに Unity パッケージを渡しました。裏で順に調べ直します（今すぐ確認するときは「調べ直す」を押してください）。"}
        </p>
      )}

      {/* 古い結果からは何も言わない（入っている・入っていないのどちらも）。調べ直すと出る。 */}
      {sections && contents?.scannedAt != null && !contents.stale && (
        <>
          <ProductSection
            title="入っている商品"
            products={filteredInstalled}
            totalCount={sections.installed.length}
            searchQuery={installedQuery}
            onSearchChange={setInstalledQuery}
            searchPlaceholder="入っている商品を絞り込む"
            empty={
              installedQuery.trim()
                ? "条件に合う商品はありません。"
                : "ライブラリの商品で、このプロジェクトに入っていると分かったものはありません。"
            }
          />
          {suggestions.length > 0 && (
            <details className="generic project-section project-suggestions">
              <summary>まだ入っていない対応アセット（{suggestions.length}）</summary>
              <p className="meta">
                結び付けたアバターに対応していて、このプロジェクトに入っていないと分かった商品です。ライブラリかリモートにファイルがあるので、「Unityで開く」で取り込めます（リモートにだけあるファイルもそのまま渡せます）。
              </p>
              <div className="toolbar project-section-filter">
                <input
                  className="search"
                  type="search"
                  aria-label="まだ入っていない対応アセットを絞り込む"
                  placeholder="商品名・ショップ名で絞り込み"
                  value={suggestionsQuery}
                  onChange={(event) => {
                    setSuggestionsQuery(event.target.value);
                    setShownSuggestions(SUGGESTION_PAGE);
                  }}
                />
                {suggestionsQuery.trim() && (
                  <button className="button secondary" type="button" onClick={() => setSuggestionsQuery("")}>
                    条件を外す
                  </button>
                )}
              </div>
              {filteredSuggestions.length === 0 ? (
                <p className="meta">条件に合うアセットはありません。</p>
              ) : (
                shownSuggestionItems.map((item) => (
                  <ItemCard
                    key={item.boothId}
                    item={probedSuggestions.get(item.boothId) ?? item}
                    remoteProbeStatus={suggestionProbe.statusFor(item.boothId)}
                    onRetryRemoteProbe={() => suggestionProbe.retryProbe([item.boothId])}
                    selectable={previewOpen}
                    selected={previewOpen && item.boothId === selectedId}
                    onSelect={previewOpen ? () => setSelectedId(item.boothId) : undefined}
                  />
                ))
              )}
              {filteredSuggestions.length > shownSuggestions && (
                <button className="button secondary" type="button" onClick={() => setShownSuggestions((count) => count + SUGGESTION_PAGE)}>
                  さらに表示（残り {filteredSuggestions.length - shownSuggestions} 件）
                </button>
              )}
            </details>
          )}
          {sections.partial.length > 0 && (
            <ProductSection
              title="一部が入っています"
              products={sections.partial}
              lede="パッケージのファイルの一部だけが見つかりました。取り込んだあとに消したか、ほかの商品と同じファイルを使っている可能性があります。"
            />
          )}
          {sections.bundled.length > 0 && (
            <details className="generic project-section">
              <summary>同梱されていた共通パッケージ（{sections.bundled.length}）</summary>
              <p className="meta">
                商品の zip に入っていた lilToon などの共通パッケージです。同じものを ALCOM で入れているプロジェクトでは、取り込む必要はありません。
              </p>
              <ProductList products={sections.bundled} />
            </details>
          )}
          {sections.unknown.length > 0 && (
            <details className="generic project-section">
              <summary>判定できない商品（{sections.unknown.length}）</summary>
              <p className="meta">この商品だけのファイルが無いため（ほかの商品と同じファイルだけ、など）、入っているかを判定できません。</p>
              <ProductList products={sections.unknown} />
            </details>
          )}
        </>
      )}

      {project && project.packages.length > 0 && (
        <details className="generic project-section project-vpm-packages">
          <summary>入っているパッケージ（{project.packages.length}）</summary>
          <p className="meta">ALCOM で入れたパッケージです（vpm-manifest.json）。追加や更新は ALCOM で行ってください。</p>
          <ul className="project-packages">
            {project.packages.map((item) => (
              <li key={item.name} className="meta">
                {vpmPackageLabel(item.name, contents?.packageNames)}
                {item.version && ` ${item.version}`}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function ProductSection({
  title,
  products,
  totalCount,
  searchQuery,
  onSearchChange,
  searchPlaceholder,
  empty,
  lede,
}: {
  title: string;
  products: ProjectProduct[];
  totalCount?: number;
  searchQuery?: string;
  onSearchChange?: (value: string) => void;
  searchPlaceholder?: string;
  empty?: string;
  lede?: string;
}) {
  const count = totalCount ?? products.length;
  return (
    <div className="project-section">
      <h2>
        {title}
        <span className="tab-count">{searchQuery?.trim() ? `${products.length} / ${count}` : count}</span>
      </h2>
      {lede && <p className="meta">{lede}</p>}
      {onSearchChange && count > 0 && (
        <div className="toolbar project-section-filter">
          <input
            className="search"
            type="search"
            aria-label={`${title}を絞り込む`}
            placeholder={searchPlaceholder ?? "商品名で絞り込み"}
            value={searchQuery ?? ""}
            onChange={(event) => onSearchChange(event.target.value)}
          />
          {searchQuery?.trim() && (
            <button className="button secondary" type="button" onClick={() => onSearchChange("")}>
              条件を外す
            </button>
          )}
        </div>
      )}
      {products.length === 0 && empty ? <p className="meta">{empty}</p> : <ProductList products={products} />}
    </div>
  );
}

function ProductList({ products }: { products: ProjectProduct[] }) {
  return (
    <ul className="project-products">
      {products.map((product) => {
        const href = projectProductHref(product);
        const src = mediaSrc(product.thumbnailPath, product.thumbnailUrl);
        const shown = product.packages.filter((item) => item.verdict !== "missing" || product.verdict === "missing");
        const version = versionLines(product);
        return (
          <li key={product.boothId} className="project-product">
            {src ? <img className="project-product-thumb" src={src} alt="" loading="lazy" /> : <span className="project-product-thumb" aria-hidden="true" />}
            <div className="project-product-main">
              {href ? <a href={href}>{product.title}</a> : <span>{product.title}</span>}
              <ul className="project-packages">
                {shown.map((item) => (
                  <li key={`${item.sourcePath}:${item.name}`} className="meta">
                    {item.name}
                    {" — "}
                    {item.verdict === "bundled"
                      ? `${item.bundledWith ?? "VPM パッケージ"} の同梱版`
                      : item.uniqueTotal > 0
                        ? `${VERDICT_LABEL[item.verdict]}（${item.uniqueMatched} / ${item.uniqueTotal} ファイル${item.loose ? "、名前と大きさで照合" : ""}）`
                        : VERDICT_LABEL[item.verdict]}
                    {item.closest && <span className="badge project-closest">現在の版（推定）</span>}
                  </li>
                ))}
              </ul>
              {version.note && <p className="note-strong project-version">{version.note}</p>}
              {version.adjusted && <p className="meta project-version">{version.adjusted}</p>}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
