import { useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  FileText,
  Loader2,
  Paperclip,
  Radio,
  Sparkles,
  Square,
  X
} from 'lucide-react';
import { api } from '../../lib/api';
import { useWorkspace } from '../../lib/workspaceStore';

interface PendingAttachment {
  name: string;
  path: string;
}

export function ChatComposer({ isRunning }: { isRunning: boolean }) {
  const {
    composerDraft,
    setComposerDraft,
    composerFocusNonce,
    sendingMessage,
    sendMessage,
    stopActiveTask,
    bumpFilesRefresh,
    pushToast
  } = useWorkspace();

  const [proMode, setProMode] = useState(false);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [composing, setComposing] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  /* Focus composer when prefilled from Skill/Starter */
  useEffect(() => {
    if (composerFocusNonce > 0) {
      textareaRef.current?.focus();
    }
  }, [composerFocusNonce]);

  /* Auto-resize textarea */
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [composerDraft]);

  const handleUploadFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setUploading(true);
    try {
      for (const file of Array.from(fileList)) {
        const res = await api.uploadFile(file, '/home/user/workspace');
        setAttachments((prev) => [
          ...prev,
          { name: res.entry?.name || file.name, path: res.path }
        ]);
      }
      bumpFilesRefresh();
      pushToast({
        title: `已上传 ${fileList.length} 个文件至共享工作区`,
        description: '/home/user/workspace',
        tone: 'success'
      });
    } catch (err) {
      pushToast({
        title: '文件上传失败',
        description: err instanceof Error ? err.message : '请确认共享沙箱已就绪',
        tone: 'danger'
      });
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleSubmit = async () => {
    const text = composerDraft.trim();
    if (!text && attachments.length === 0) return;
    if (sendingMessage) return;

    const paths = attachments.map((a) => a.path);
    setComposerDraft('');
    setAttachments([]);
    const ok = await sendMessage(text, {
      proMode,
      attachmentPaths: paths.length > 0 ? paths : undefined
    });
    if (!ok) {
      setComposerDraft(text);
    }
  };

  const canSend = (composerDraft.trim().length > 0 || attachments.length > 0) && !uploading;

  return (
    <div className="shrink-0 px-4 pt-2 pb-4 sm:px-6">
      <div className="mx-auto max-w-[780px]">
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            void handleUploadFiles(e.dataTransfer.files);
          }}
          className={`overflow-hidden rounded-2xl border bg-[var(--bg-surface)] shadow-[var(--shadow-card)] transition ${
            dragOver
              ? 'border-[var(--accent-brand)] ring-2 ring-[var(--accent-brand-soft)]'
              : isRunning
                ? 'border-[var(--accent-steer)]/55'
                : 'border-[var(--border-default)] focus-within:border-[var(--border-strong)]'
          }`}
        >
          {/* Active mid-run interruption banner (NEVER disables input!) */}
          {isRunning && (
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--accent-steer-soft)] px-3.5 py-1.5">
              <div className="flex min-w-0 items-center gap-2 text-[11.5px] font-medium text-[var(--accent-steer)]">
                <Radio className="h-3.5 w-3.5 shrink-0 animate-pulse" />
                <span className="truncate">
                  正在共享计算机中执行 · 随时插话补充、纠偏方向或顺便提问
                </span>
              </div>
              <button
                type="button"
                onClick={() => void stopActiveTask()}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--accent-danger)]/35 bg-[var(--bg-surface)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--accent-danger)] transition hover:bg-[var(--accent-danger-soft)]"
              >
                <Square className="h-2.5 w-2.5 fill-current" />
                停止任务
              </button>
            </div>
          )}

          {/* Pending uploaded file chips */}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-3.5 pt-2.5">
              {attachments.map((att) => (
                <span
                  key={att.path}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-recessed)] px-2.5 py-1 text-[11.5px] text-[var(--ink-primary)]"
                >
                  <FileText className="h-3 w-3 text-[var(--accent-brand)]" />
                  <span className="max-w-[180px] truncate font-mono">{att.name}</span>
                  <button
                    type="button"
                    onClick={() =>
                      setAttachments((prev) => prev.filter((item) => item.path !== att.path))
                    }
                    className="rounded p-0.5 text-[var(--ink-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
          )}

          {/* Main Input */}
          <textarea
            ref={textareaRef}
            rows={2}
            value={composerDraft}
            onChange={(e) => setComposerDraft(e.target.value)}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !composing) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            placeholder={
              isRunning
                ? '随时插话补充、纠偏方向或顺便提问…（不打断后台执行）'
                : '交代任务、顺便闲聊，或让我在共享电脑中写代码、查网页、做分析…'
            }
            className="thin-scroll block max-h-[180px] w-full resize-none bg-transparent px-4 pt-3 pb-2 text-[14.5px] leading-relaxed text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus:outline-none"
          />

          {/* Bottom Controls */}
          <div className="flex items-center justify-between gap-2 px-3 pb-2.5">
            <div className="flex items-center gap-1.5">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => void handleUploadFiles(e.target.files)}
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploading}
                title="上传文件至共享工作区 /home/user/workspace"
                className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium text-[var(--ink-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--ink-primary)] disabled:opacity-50"
              >
                {uploading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Paperclip className="h-3.5 w-3.5" />
                )}
                <span className="hidden sm:inline">上传文件</span>
              </button>

              <button
                type="button"
                onClick={() => setProMode((v) => !v)}
                title="开启深度推理 Pro 模式，适合复杂工程与长程分析任务"
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] font-medium transition ${
                  proMode
                    ? 'border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] text-[var(--accent-brand)]'
                    : 'border-[var(--border-subtle)] bg-transparent text-[var(--ink-secondary)] hover:border-[var(--border-default)] hover:text-[var(--ink-primary)]'
                }`}
              >
                <Sparkles className="h-3 w-3" />
                深度推理 Pro
              </button>
            </div>

            <div className="flex items-center gap-2">
              <span className="hidden text-[11px] text-[var(--ink-muted)] sm:inline">
                Enter 发送 · Shift+Enter 换行
              </span>
              <button
                type="button"
                disabled={!canSend || sendingMessage}
                onClick={() => void handleSubmit()}
                aria-label={isRunning ? '发送插话' : '发送消息'}
                className={`inline-flex h-8 items-center gap-1.5 rounded-xl px-3 text-[12.5px] font-semibold transition disabled:opacity-35 ${
                  isRunning
                    ? 'bg-[var(--accent-steer)] text-[#141311] hover:brightness-105'
                    : 'bg-[var(--cta-bg)] text-[var(--cta-ink)] hover:bg-[var(--cta-bg-hover)]'
                }`}
              >
                {sendingMessage ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ArrowUp className="h-3.5 w-3.5" />
                )}
                <span>{isRunning ? '插话' : '发送'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
