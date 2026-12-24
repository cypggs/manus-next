import { useState } from 'react';
import type { ChatMessage } from '@manus-next/shared';
import { Check, Clock, Copy, FileText, Radio, Zap } from 'lucide-react';
import { formatClockTime } from '../../lib/format';
import { useWorkspace } from '../../lib/workspaceStore';
import { MarkdownContent } from './MarkdownContent';

export function MessageBubble({
  message,
  hasActiveTask
}: {
  message: ChatMessage;
  hasActiveTask: boolean;
}) {
  const { openFileInComputer } = useWorkspace();
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard.writeText(message.content).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  if (message.role === 'user') {
    return (
      <div className="group flex justify-end">
        <div className="max-w-[82%] sm:max-w-[76%]">
          <div className="rounded-2xl rounded-br-md border border-[var(--bubble-user-border)] bg-[var(--bubble-user-bg)] px-4 py-2.5 text-[14.5px] leading-relaxed whitespace-pre-wrap text-[var(--ink-primary)]">
            {message.content}
          </div>

          {message.attachments && message.attachments.length > 0 && (
            <div className="mt-1.5 flex flex-wrap justify-end gap-1.5">
              {message.attachments.map((att) => (
                <button
                  key={att.id}
                  type="button"
                  onClick={() => {
                    if (att.sandboxPath) {
                      openFileInComputer(att.sandboxPath);
                    } else if (att.downloadUrl) {
                      window.open(att.downloadUrl, '_blank', 'noopener,noreferrer');
                    }
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--ink-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--ink-primary)]"
                >
                  <FileText className="h-3 w-3 text-[var(--accent-brand)]" />
                  <span className="max-w-[180px] truncate font-mono">{att.name}</span>
                </button>
              ))}
            </div>
          )}

          <div className="mt-1 flex justify-end gap-2 pr-1 text-[10.5px] text-[var(--ink-muted)] opacity-0 transition group-hover:opacity-100">
            <span>{formatClockTime(message.createdAt)}</span>
          </div>
        </div>
      </div>
    );
  }

  const isInterruptionAck = Boolean(message.isInterruptionAck);
  const isAutomation = message.channel === 'automation';

  return (
    <div className="group flex items-start gap-3">
      <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] text-[12px] font-bold text-[var(--ink-primary)] shadow-[0_1px_2px_rgba(0,0,0,0.08)]">
        M
      </div>

      <div className="min-w-0 flex-1">
        {/* Subtle persona-preserving micro-tags (never expose parent/child internal jargon) */}
        {(isInterruptionAck || isAutomation) && (
          <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
            {isInterruptionAck && (
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  hasActiveTask
                    ? 'bg-[var(--accent-steer-soft)] text-[var(--accent-steer)]'
                    : 'bg-[var(--accent-live-soft)] text-[var(--accent-live)]'
                }`}
              >
                {hasActiveTask ? <Radio className="h-3 w-3" /> : <Zap className="h-3 w-3" />}
                {hasActiveTask ? '已实时同步至执行流' : '即时答复'}
              </span>
            )}
            {isAutomation && (
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-hover)] px-2 py-0.5 text-[11px] font-medium text-[var(--ink-secondary)]">
                <Clock className="h-3 w-3" />
                定时自动化
              </span>
            )}
          </div>
        )}

        <div className="min-w-0">
          <MarkdownContent content={message.content || '…'} />
        </div>

        <div className="mt-1.5 flex items-center gap-2 text-[10.5px] text-[var(--ink-muted)] opacity-0 transition group-hover:opacity-100">
          <span>{formatClockTime(message.createdAt)}</span>
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
          >
            {copied ? <Check className="h-3 w-3 text-[var(--accent-live)]" /> : <Copy className="h-3 w-3" />}
            {copied ? '已复制' : '复制'}
          </button>
        </div>
      </div>
    </div>
  );
}
