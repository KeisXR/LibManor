import { createContext, useCallback, useContext, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { AVATAR_GENRE_ORDER, sameAvatarGenreCounts } from "./avatarGenre";
import type { AvatarGenreCounts } from "./avatarGenre";

// Selecting "すべて" also brings the list into view. Null means no user selection yet.
type GenreSelection = { genre: string | null } | null;

interface AvatarGenreValue {
  avatarId: string;
  /** Counts of this avatar's genre headings. Null until the page has loaded this avatar. */
  counts: AvatarGenreCounts | null;
  /** The detail page hands its counts to the column, which App draws outside the page. */
  publish: (counts: AvatarGenreCounts | null) => void;
  /** The genre column does not fit; the page shows the genre chip bar. */
  genreBar: boolean;
  /** Set when the chip bar can switch to the icon-only column. */
  showGenreIcons?: () => void;
  /** Available genres before applying the genre filter, in order. */
  keys: readonly string[];
  selection: GenreSelection;
  setSelection: (selection: GenreSelection) => void;
}

const AvatarGenreContext = createContext<AvatarGenreValue | null>(null);

export function AvatarGenreProvider({
  avatarId,
  genreBar,
  showGenreIcons,
  children,
}: {
  avatarId: string;
  genreBar: boolean;
  showGenreIcons?: () => void;
  children: ReactNode;
}) {
  const [published, setPublished] = useState<AvatarGenreCounts | null>(null);
  const publish = useCallback((next: AvatarGenreCounts | null) => {
    setPublished((current) => (sameAvatarGenreCounts(current, next) ? current : next));
  }, []);
  // Another avatar's counts are not shown while this one loads.
  const counts = published?.avatarId === avatarId ? published : null;
  const [selection, setSelection] = useState<GenreSelection>(null);
  const keys = useMemo(
    () => AVATAR_GENRE_ORDER.filter((key) => (counts?.counts[key] ?? 0) > 0 || key === selection?.genre),
    [counts, selection],
  );
  const value = useMemo(
    () => ({ avatarId, counts, publish, genreBar, showGenreIcons, keys, selection, setSelection }),
    [avatarId, counts, publish, genreBar, showGenreIcons, keys, selection],
  );
  return <AvatarGenreContext.Provider value={value}>{children}</AvatarGenreContext.Provider>;
}

/** Null outside the avatar route (a page rendered on its own in tests). */
export function useAvatarGenre(): AvatarGenreValue | null {
  return useContext(AvatarGenreContext);
}

