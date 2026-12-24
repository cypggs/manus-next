import { X } from 'lucide-react';
import { useWorkspace } from '../../lib/workspaceStore';

export function ToastContainer() {
  const { toasts, dismissToast } = useWorkspace();
  if (toasts.length === 0) return null;

  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2">
      {toasts.map((toast) => {
        const accent =
          toast.tone === 'success'
            ? 'border-l-[var(--accent-live)]'
            : toast.tone === 'warning'
              ? 'border-l-[var(--accent-steer)]'
              : toast.tone === 'danger'
                ? 'border-l-[var(--accent-danger)]'
                : 'border-l-[var(--ink-secondary)]';

        return (
          <div
            key={toast.id}
            className={`pointer-events-auto flex items-start gap-2.5 rounded-xl border border-[var(--border-default)] border-l-[3px] ${accent} bg-[var(--bg-elevated)] px-3.5 py-2.5 shadow-[var(--shadow-popover)]`}
          >
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium text-[var(--ink-primary)]">{toast.title}</div>
              {toast.description && (
                <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--ink-muted)]">
                  {toast.description}
                </div>
              )}
              {toast.actionLabel && toast.onAction && (
                <button
                  type="button"
                  onClick={() => {
                    toast.onAction?.();
                    dismissToast(toast.id);
                  }}
                  className="mt-1.5 inline-flex items-center rounded-md bg-[var(--bg-active)] px-2 py-0.5 text-[11px] font-medium text-[var(--ink-primary)] transition hover:bg-[var(--border-default)]"
                >
                  {toast.actionLabel}
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => dismissToast(toast.id)}
              aria-label="关闭通知"
              className="rounded-md p-0.5 text-[var(--ink-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
