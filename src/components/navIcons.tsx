/**
 * Line icons for the left sidebar. One 18px grid, 1.5 stroke, round caps, `currentColor`, so
 * hover, active and dark mode follow the link colour. Icons are decorative: the label text
 * stays in the link (visually hidden when the sidebar is collapsed) and names it.
 */
import type { ReactNode } from "react";

export type NavIconName = "avatars" | "assets" | "worlds" | "sets" | "projects" | "project-sync" | "local-history" | "search" | "purchases" | "log" | "import" | "settings";

function Icon({ children, className = "nav-icon" }: { children: ReactNode; className?: string }) {
  return (
    <svg className={className} width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" focusable="false">
      {children}
    </svg>
  );
}

const PATHS: Record<NavIconName, ReactNode> = {
  // A person: head and shoulders.
  avatars: (
    <>
      <circle cx="9" cy="6" r="3" />
      <path d="M3.2 15.5c.8-2.7 3-4.2 5.8-4.2s5 1.5 5.8 4.2" />
    </>
  ),
  // A box: parts and outfits.
  assets: (
    <>
      <path d="M9 2.2 15 5.4v7.2L9 15.8 3 12.6V5.4z" />
      <path d="M3 5.4 9 8.6l6-3.2M9 8.6v7.2" />
    </>
  ),
  // A landscape, mountains and a sun: places to visit. No frame and no globe, so it does not
  // read as the browser.
  sets: (
    <path d="M2 5a1 1 0 0 1 1-1h5l2 2h5a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1Z M6 10.5h6 M9 8v5" />
  ),
  worlds: (
    <>
      <circle cx="12.6" cy="5.4" r="1.9" />
      <path d="M1.8 14.6 6.4 7.4l3.3 5 1.9-2.6 4.6 4.8z" />
    </>
  ),
  // A folder with a small cube inside: a Unity project on this PC.
  projects: (
    <>
      <path d="M2.2 4.4c0-.7.5-1.2 1.2-1.2h3.4l1.6 1.8h6.2c.7 0 1.2.5 1.2 1.2v7.6c0 .7-.5 1.2-1.2 1.2H3.4c-.7 0-1.2-.5-1.2-1.2z" />
      <path d="M9 7.6 11.4 9v2.6L9 13l-2.4-1.4V9zM6.6 9 9 10.4 11.4 9M9 10.4V13" />
    </>
  ),
  // Two arrows chasing each other: the same project kept in step between PCs (off by default).
  "project-sync": (
    <>
      <path d="M3.4 8.2A5.6 5.6 0 0 1 13.6 5.4M13.9 2.6v2.9H11" />
      <path d="M14.6 9.8A5.6 5.6 0 0 1 4.4 12.6M4.1 15.4v-2.9H7" />
    </>
  ),
  // A counter-clockwise arrow around a clock hand: local project history snapshots (off by default).
  "local-history": (
    <>
      <path d="M3.5 9a5.5 5.5 0 1 0 1.6-3.9L3.2 7" />
      <path d="M3.2 4v3h3" />
      <path d="M9 6.2V9l2 1.2" />
    </>
  ),
  // A magnifier: search the whole library.
  search: (
    <>
      <circle cx="8" cy="8" r="4.6" />
      <path d="m11.5 11.5 3.8 3.8" />
    </>
  ),
  // A receipt with a torn bottom edge: what was bought, and when.
  purchases: (
    <>
      <path d="M4.2 2.5h9.6v13l-1.6-1.1-1.6 1.1-1.6-1.1-1.6 1.1-1.6-1.1-1.6 1.1z" />
      <path d="M6.6 6.2h4.8M6.6 9h4.8" />
    </>
  ),
  // A page of lines: a record to read.
  log: (
    <>
      <path d="M4.2 2.5h9.6v13H4.2z" />
      <path d="M6.6 6.2h4.8M6.6 9h4.8M6.6 11.8h3" />
    </>
  ),
  // An arrow into a tray.
  import: (
    <>
      <path d="M9 2.5v8.2M5.6 7.4 9 10.8l3.4-3.4" />
      <path d="M2.8 11.5v3h12.4v-3" />
    </>
  ),
  // Sliders.
  settings: (
    <>
      <path d="M3 4.8h3.2M9.4 4.8H15M3 9h7.2M13.4 9H15M3 13.2h1.6M7.8 13.2H15" />
      <circle cx="7.8" cy="4.8" r="1.6" />
      <circle cx="11.8" cy="9" r="1.6" />
      <circle cx="6.2" cy="13.2" r="1.6" />
    </>
  ),
};

export function NavIcon({ name }: { name: NavIconName }) {
  return <Icon>{PATHS[name]}</Icon>;
}

/** The sidebar itself, with an arrow showing which way the toggle moves it. */
export function SidebarToggleIcon({ collapsed }: { collapsed: boolean }) {
  return (
    <Icon>
      <rect x="2.4" y="3.2" width="13.2" height="11.6" rx="2" />
      <path d="M6.6 3.2v11.6" />
      {collapsed ? <path d="m9.6 7 2 2-2 2" /> : <path d="m11.6 7-2 2 2 2" />}
    </Icon>
  );
}

/** A circular arrow: the classification rules changed. */
export function ReclassifyIcon() {
  return (
    <Icon>
      <path d="M14.6 9A5.6 5.6 0 1 1 13 5.1M13.4 2.4v2.9h-2.9" />
    </Icon>
  );
}

/** An arrow up out of a line: an app update is waiting. */
export function UpdateIcon() {
  return (
    <Icon>
      <path d="M9 12.6V3.4M5.4 7 9 3.4 12.6 7M3.4 15h11.2" />
    </Icon>
  );
}

/** An arrow down onto a line: files coming in from BOOTH. */
export function DownloadIcon() {
  return (
    <Icon>
      <path d="M9 3.4v9.2M5.4 9 9 12.6 12.6 9M3.4 15h11.2" />
    </Icon>
  );
}
