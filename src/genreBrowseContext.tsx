import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { api } from "./api";
import type { Scope } from "./assetExplorer";
import { readViewState, writeViewState } from "./viewState";
import { useShell } from "./App";
import { selectedGenre } from "./genreBrowseUtils";
import type { GenreKind, GenreProducts } from "./types";
import { errorText } from "./ui";
import { useGenreMove } from "./useGenreMove";

interface GenreBrowseContextValue {
  kind: GenreKind;
  scope: Scope;
  setScope: (scope: Scope) => void;
  basePath: string;
  routeGenre: string | null;
  selected: string | null;
  /** ほかの画面から開いた商品。一覧で見える位置へ送り、枠で示す。 */
  focusId: string | null;
  /**
   * 表示する一覧。ジャンルを替えた直後は、新しい一覧が届くまで同じ種類の前の一覧を残す。
   * 一覧を「読み込み中」に置き換えないので、切替でカードとサムネイルが消えてちらつかない。
   */
  data: GenreProducts | null;
  /** `data` がどのジャンルの一覧か（null は「すべて」）。`loading` の間は `selected` と違う。 */
  dataGenre: string | null;
  /** `data` の種類とジャンル。届いた一覧が変わったときだけ変わる。 */
  dataKey: string | null;
  /** 選んだジャンルの一覧がまだ届いていない。`data` は前のジャンルのもの。 */
  loading: boolean;
  error: string | null;
  /** The genre column does not fit; the page shows the genre chip bar. */
  genreBar: boolean;
  /** Set when the chip bar can switch to the icon-only column. */
  showGenreIcons?: () => void;
  reload: () => void;
  draggingId: string | null;
  setDraggingId: (id: string | null) => void;
  moveProduct: (boothId: string, kind: GenreKind, genre: string) => Promise<void>;
}

const GenreBrowseContext = createContext<GenreBrowseContextValue | null>(null);

export function GenreBrowseProvider({
  kind,
  genre,
  focus = null,
  basePath,
  genreBar,
  showGenreIcons,
  children,
}: {
  kind: GenreKind;
  genre: string | null;
  focus?: string | null;
  basePath: string;
  genreBar: boolean;
  showGenreIcons?: () => void;
  children: React.ReactNode;
}) {
  const { revision } = useShell();
  const moveProduct = useGenreMove();
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const selected = selectedGenre(kind, genre);
  const key = `${kind}:${selected ?? ""}`;
  const scopeKey = "scope." + key;
  const [scopeValue, changeScope] = useState<{ key: string; scope: Scope } | null>(null);
  const scope = focus ? "all" : scopeValue?.key === key ? scopeValue.scope : readViewState<Scope>(scopeKey, "all");
  const [loaded, setLoaded] = useState<{
    key: string;
    kind: GenreKind;
    genre: string | null;
    data: GenreProducts;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    api.productsByGenre(kind, selected).then(
      (data) => {
        if (!cancelled) setLoaded({ key, kind, genre: selected, data });
      },
      (err: unknown) => {
        if (!cancelled) setError(errorText(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [kind, selected, key, revision, attempt]);

  // 別の種類（アセットとワールド）の一覧は残さない。画面ごと替わるため。
  const shown = loaded?.kind === kind ? loaded : null;
  const data = shown?.data ?? null;
  const dataGenre = shown?.genre ?? null;
  const dataKey = shown?.key ?? null;
  const loading = loaded?.key !== key;
  const value = useMemo(
    () => ({
      kind,
      basePath,
      routeGenre: genre,
      scope,
      setScope: (next: Scope) => {
        writeViewState(scopeKey, next);
        changeScope({ key, scope: next });
      },
      selected,
      focusId: focus,
      data,
      dataGenre,
      dataKey,
      loading,
      error,
      genreBar,
      showGenreIcons,
      reload: () => setAttempt((value) => value + 1),
      draggingId,
      setDraggingId,
      moveProduct,
    }),
    [kind, basePath, genre, selected, focus, scope, key, scopeKey, data, dataGenre, dataKey, loading, error, genreBar, showGenreIcons, draggingId, moveProduct],
  );

  return <GenreBrowseContext.Provider value={value}>{children}</GenreBrowseContext.Provider>;
}

export function useGenreBrowse(): GenreBrowseContextValue {
  const value = useContext(GenreBrowseContext);
  if (!value) throw new Error("genre browse missing");
  return value;
}
