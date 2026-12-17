import { useEffect, useId, useRef, type ReactNode } from "react";

export function SetDialogFrame({ title, onClose, children, className = "", closeDisabled = false }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  closeDisabled?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current!;
    // The native modal handles focus containment and restoration on close.
    if (dialog.showModal) dialog.showModal();
    else dialog.setAttribute("open", "");
    dialog.querySelector("input")?.focus();
    return () => dialog.close?.();
  }, []);
  return <dialog ref={ref} className={`set-dialog ${className}`} aria-labelledby={titleId}
    onCancel={e => { e.preventDefault(); if (!closeDisabled) onClose(); }}
    onClick={e => {
      if (closeDisabled || e.target !== e.currentTarget) return;
      const r = e.currentTarget.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) onClose();
    }}>
    <header><h2 id={titleId}>{title}</h2>
      <button type="button" className="button secondary" aria-label="閉じる" disabled={closeDisabled} onClick={onClose}>×</button>
    </header>
    {children}
  </dialog>;
}
