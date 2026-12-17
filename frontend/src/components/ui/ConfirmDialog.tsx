"use client";

import React, { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";

interface ConfirmDialogProps {
  title: string;
  message: React.ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Modal confirmation for destructive actions. Mount it to open, unmount it to close. */
export default function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const messageId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    const trigger = document.activeElement as HTMLElement | null;
    // Native modal: the page behind is inert, Escape closes, and focus starts
    // on the first button, which is the safe one.
    dialog?.showModal();
    return () => {
      dialog?.close();
      trigger?.focus();
    };
  }, []);

  // Portalled so a hidden ancestor cannot hide an open modal.
  return createPortal(
    <dialog
      ref={dialogRef}
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={messageId}
      // `close` is queued, so ignore a stale one once the dialog is open again.
      onClose={(e) => {
        if (!e.currentTarget.open) onCancel();
      }}
      className="card m-auto w-[calc(100%-2rem)] max-w-md text-slate-100 backdrop:bg-black/70"
    >
      <h3 id={titleId} className="font-heading font-semibold text-lg mb-2">
        {title}
      </h3>
      <div id={messageId} className="text-sm text-slate-400 mb-5 break-words">
        {message}
      </div>
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="px-3 py-2 rounded-lg bg-surface-hover border border-surface-border text-slate-300 text-sm font-medium hover:text-white transition-colors"
        >
          {cancelLabel}
        </button>
        <button
          type="button"
          onClick={onConfirm}
          className="px-3 py-2 rounded-lg bg-accent-red/10 border border-accent-red/20 text-accent-red text-sm font-medium hover:bg-accent-red/20 transition-colors"
        >
          {confirmLabel}
        </button>
      </div>
    </dialog>,
    document.body
  );
}
