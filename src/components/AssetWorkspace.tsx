import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api, onUnityProjectsChanged } from "../api";
import { useShell } from "../App";
import { useAssetSets } from "../assetSets";
import { ASSET_GENRES, GENRE_FREE, GENRE_LABEL, GENRE_UNSET, type UnityProject } from "../types";
import { errorText } from "../ui";
import { GenreIcon } from "./genreIcons";
import { NavIcon } from "./navIcons";
import { SetDialogFrame } from "./SetDialogFrame";

const storageKey = "libmanor.sidebar.shortcuts.v1";
const genres = [...ASSET_GENRES, GENRE_FREE, GENRE_UNSET];
function savedPins(): string[] {
  try {
    const pins: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    return Array.isArray(pins) ? pins.filter(id => typeof id === "string") : [];
  } catch { return []; }
}

interface Workspace {
  pins: string[];
  toggle: (key: string) => void;
  manage: () => void;
}

const Context = createContext<Workspace | null>(null);
export const useWorkspace = () => useContext(Context)!;

// Only shortcut IDs live here. Avatar order and set pins remain in their existing stores.
export function AssetWorkspace({ children }: { children: ReactNode }) {
  const { fail } = useShell();
  const sets = useAssetSets()!;
  const [pins, setPins] = useState(savedPins);
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<UnityProject[] | null>(null);
  const needProjects = open || pins.some(id => id.startsWith("project:"));
  useEffect(() => {
    if (!needProjects) return;
    let request = 0;
    function load() {
      const token = ++request;
      void api.unityProjects().then(result => {
        if (request === token) setProjects(result.projects.filter(p => !p.hidden));
      }, err => { if (request === token) fail(errorText(err)); });
    }
    load();
    const stop = onUnityProjectsChanged(load);
    return () => { ++request; stop(); };
  }, [needProjects, fail]);
  function toggle(key: string) {
    const next = pins.includes(key) ? pins.filter(id => id !== key) : [...pins, key];
    setPins(next);
    try { localStorage.setItem(storageKey, JSON.stringify(next)); }
    catch { fail("固定した項目をこの端末に保存できませんでした。"); }
  }
  return <Context.Provider value={{ pins, toggle, manage: () => setOpen(true) }}>
    <ProjectContext.Provider value={projects}>{children}</ProjectContext.Provider>
    {open && <SetDialogFrame title="よく使う項目の編集" onClose={() => setOpen(false)}>
      <div className="set-options favorite-options">
        <h3>プロジェクト</h3>
        {!projects ? <p>読み込み中</p> : !projects.length ? <p>表示できるプロジェクトはありません。</p> :
          projects.map(p => <label key={p.id}><input type="checkbox" checked={pins.includes("project:" + p.id)}
            onChange={() => toggle("project:" + p.id)} />{p.name}</label>)}
        <h3>マイセット</h3>
        {!sets.sets.length && <p>セットはまだありません。</p>}
        {sets.sets.map(s => <label key={s.id}><input type="checkbox" checked={s.pinned}
          onChange={() => void sets.dispatch({ type: "pin", setId: s.id })} />{s.name}</label>)}
        <h3>アセットのジャンル</h3>
        {genres.map(g => <label key={g}><input type="checkbox" checked={pins.includes("genre:" + g)}
          onChange={() => toggle("genre:" + g)} />{GENRE_LABEL[g]}</label>)}
      </div>
      <footer><button className="button" onClick={() => setOpen(false)}>完了</button></footer>
    </SetDialogFrame>}
  </Context.Provider>;
}

const ProjectContext = createContext<UnityProject[] | null>(null);

export function SidebarFavorites({ collapsed, hash }: { collapsed: boolean; hash: string }) {
  const { pins, toggle, manage } = useWorkspace();
  const projects = useContext(ProjectContext);
  const sets = useAssetSets()!;
  const rows = [
    ...sets.sets.filter(s => s.pinned).map(s => ({
      href: "#/sets/" + encodeURIComponent(s.id), name: s.name, icon: <NavIcon name="sets" />,
      remove: () => void sets.dispatch({ type: "pin", setId: s.id }),
    })),
    ...pins.flatMap(key => {
      const project = projects?.find(p => "project:" + p.id === key);
      const genre = genres.find(g => "genre:" + g === key);
      if (!project && !genre) return [];
      return [{
        href: project ? "#/projects/" + encodeURIComponent(project.id) : "#/assets/" + genre,
        name: project ? project.name : GENRE_LABEL[genre!],
        icon: project ? <NavIcon name="projects" /> : <GenreIcon name={genre!} />,
        remove: () => toggle(key),
      }];
    }),
  ];
  return <div className="nav-sub asset-favorites">
    {rows.map(row => <div className="nav-sub-row" key={row.href}>
      <a className={"nav-sub-link" + (hash === row.href ? " active" : "")} href={row.href}
        aria-current={hash === row.href ? "page" : undefined} title={row.name} aria-label={row.name}>
        {row.icon}<span className="nav-label">{row.name}</span>
      </a>
      {!collapsed && <button className="nav-unpin" title="固定を解除" aria-label={row.name + " の固定を解除"} onClick={row.remove}>×</button>}
    </div>)}
    {!collapsed && <button className="nav-sub-link favorite-edit" onClick={manage}>
      <NavIcon name="settings" /><span className="nav-label">固定項目を編集</span>
    </button>}
  </div>;
}
