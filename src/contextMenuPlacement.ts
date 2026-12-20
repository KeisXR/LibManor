export interface ContextMenuSeparator {
  kind: "separator";
  id?: string;
}

export interface ContextMenuHeading {
  kind: "heading";
  label: string;
  id?: string;
}

export interface ContextMenuAction {
  kind?: "item";
  id?: string;
  label: string;
  shortcut?: string;
  hint?: string;
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  /** モーダルを開く項目など、閉じたあとに元の要素へフォーカスを戻したくないときは false にする。 */
  restoreFocus?: boolean;
  onSelect?: () => void | Promise<void>;
  children?: readonly ContextMenuEntry[];
}

export type ContextMenuItem = ContextMenuSeparator | ContextMenuHeading | ContextMenuAction;
export type ContextMenuEntry = ContextMenuItem | null | undefined | false;

export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface ViewportBounds {
  width: number;
  height: number;
  topInset?: number;
  margin?: number;
}

export interface MenuPlacement {
  left: number;
  top: number;
  opensUp: boolean;
}

/**
 * null/false を除き、先頭・末尾・連続するセパレータや空のサブメニューを整理した配列を返す。
 */
export function normalizeMenuItems(entries: readonly ContextMenuEntry[]): ContextMenuItem[] {
  const cleaned: ContextMenuItem[] = [];
  for (const entry of entries) {
    if (!entry) continue;
    if (entry.kind === "separator") {
      if (cleaned.length === 0 || cleaned[cleaned.length - 1]!.kind === "separator") continue;
      cleaned.push(entry);
      continue;
    }
    if (entry.kind === "heading") {
      cleaned.push(entry);
      continue;
    }
    if (entry.children) {
      const normalizedChildren = normalizeMenuItems(entry.children);
      if (normalizedChildren.length === 0 && !entry.onSelect) continue;
      cleaned.push({ ...entry, children: normalizedChildren });
    } else {
      cleaned.push(entry);
    }
  }
  while (cleaned.length > 0 && cleaned[cleaned.length - 1]!.kind === "separator") {
    cleaned.pop();
  }
  return cleaned;
}

/**
 * 右クリック座標 (x, y) からメニューがビューポート内に収まる位置を計算する。
 * 右下に入りきらない場合は左・上へ反転する。
 */
export function clampContextMenu(anchor: Point, size: Size, viewport: ViewportBounds): MenuPlacement {
  const margin = viewport.margin ?? 8;
  const minTop = (viewport.topInset ?? 0) + margin;
  const maxLeft = Math.max(margin, viewport.width - size.width - margin);
  const maxTop = Math.max(minTop, viewport.height - size.height - margin);

  let left = anchor.x;
  if (left + size.width + margin > viewport.width) {
    left = anchor.x - size.width;
  }
  left = Math.max(margin, Math.min(left, maxLeft));

  let top = anchor.y;
  let opensUp = false;
  if (top + size.height + margin > viewport.height && anchor.y - size.height >= minTop) {
    top = anchor.y - size.height;
    opensUp = true;
  }
  top = Math.max(minTop, Math.min(top, maxTop));

  return { left: Math.round(left), top: Math.round(top), opensUp };
}

/**
 * 親メニュー項目の矩形に対して、サブメニューを右（収まらなければ左）に配置する。
 */
export function placeSubmenu(
  parentItemRect: { left: number; right: number; top: number; bottom: number },
  size: Size,
  viewport: ViewportBounds,
): MenuPlacement {
  const margin = viewport.margin ?? 8;
  const minTop = (viewport.topInset ?? 0) + margin;
  const gap = 4;
  const maxLeft = Math.max(margin, viewport.width - size.width - margin);
  const maxTop = Math.max(minTop, viewport.height - size.height - margin);

  let left = parentItemRect.right + gap;
  if (left + size.width + margin > viewport.width) {
    left = parentItemRect.left - size.width - gap;
  }
  left = Math.max(margin, Math.min(left, maxLeft));

  let top = parentItemRect.top - 4;
  let opensUp = false;
  if (top + size.height + margin > viewport.height) {
    const flipped = parentItemRect.bottom - size.height + 4;
    if (flipped >= minTop) {
      top = flipped;
      opensUp = true;
    }
  }
  top = Math.max(minTop, Math.min(top, maxTop));

  return { left: Math.round(left), top: Math.round(top), opensUp };
}

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

/**
 * 編集可能な入力欄・テキスト選択中・ウィンドウドラッグ領域・開発時の Shift+右クリックなど、
 * OS / WebView 標準コンテキストメニューを優先すべき状況かを判定する。
 */
export function isNativeContextMenuTarget(
  target: EventTarget | null,
  options?: { shiftKey?: boolean; isDev?: boolean; selectionText?: string },
): boolean {
  if (options?.isDev && options?.shiftKey) return true;
  const selection =
    options?.selectionText !== undefined
      ? options.selectionText
      : typeof window !== "undefined" && typeof window.getSelection === "function"
        ? window.getSelection()?.toString() ?? ""
        : "";
  if (selection.trim().length > 0) return true;

  if (!target || typeof (target as Element).closest !== "function") return false;
  const element = target as Element;
  if (element.closest("[data-native-context-menu], [data-tauri-drag-region]")) return true;
  if (element.closest("textarea, [contenteditable=''], [contenteditable='true'], [contenteditable='plaintext-only']")) {
    return true;
  }
  const input = element.closest("input");
  if (input) {
    const type = (input.getAttribute("type") ?? "text").toLowerCase();
    if (!NON_TEXT_INPUT_TYPES.has(type)) return true;
  }
  return false;
}
