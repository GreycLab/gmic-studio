import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronUp, Copy, Terminal, Trash2 } from 'lucide-react';

export type LogLevel = 'info' | 'cmd' | 'warn' | 'error';

export interface LogEntry {
  id: number;
  time: string;
  level: LogLevel;
  text: string;
}

interface Props {
  logs: LogEntry[];
  onClear: () => void;
  busyLabel?: string | null;
}

const LEVEL_BADGE: Record<LogLevel, string> = {
  info: 'bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300 neutral:bg-neutral-700 neutral:text-neutral-200',
  cmd: 'bg-sky-500/15 text-sky-700 dark:bg-blue-500/20 dark:text-blue-300 neutral:bg-blue-500/25 neutral:text-sky-200',
  warn: 'bg-amber-500/15 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300 neutral:bg-amber-500/25 neutral:text-amber-200',
  error: 'bg-red-500/15 text-red-700 dark:bg-red-500/20 dark:text-red-300 neutral:bg-red-500/25 neutral:text-red-200',
};

const LEVEL_TEXT: Record<LogLevel, string> = {
  info: 'text-zinc-700 dark:text-zinc-300 neutral:text-neutral-100',
  cmd: 'text-sky-700 dark:text-blue-300 neutral:text-sky-200',
  warn: 'text-amber-700 dark:text-amber-300 neutral:text-amber-200',
  error: 'text-red-600 dark:text-red-400 neutral:text-red-200',
};

const DEFAULT_LOG_HEIGHT = 192;
const MIN_LOG_HEIGHT = 80;

export const LogPanel: React.FC<Props> = ({ logs, onClear, busyLabel }) => {
  const [isOpen, setIsOpen] = useState(true);
  const [copied, setCopied] = useState(false);
  const [logHeight, setLogHeight] = useState<number>(() => {
    const saved = localStorage.getItem('gmic_log_panel_height');
    const parsed = saved ? parseInt(saved, 10) : DEFAULT_LOG_HEIGHT;
    return Number.isFinite(parsed) ? Math.max(MIN_LOG_HEIGHT, Math.min(600, parsed)) : DEFAULT_LOG_HEIGHT;
  });
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const resizeRef = useRef<{
    startY: number;
    startHeight: number;
    currentHeight: number;
  } | null>(null);

  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    resizeRef.current = {
      startY: e.clientY,
      startHeight: logHeight,
      currentHeight: logHeight,
    };
  };

  const handleResizePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!resizeRef.current) return;
    const parentH = panelRef.current?.parentElement?.clientHeight ?? 800;
    const maxH = Math.max(160, parentH - 160);
    const nextH = Math.max(
      MIN_LOG_HEIGHT,
      Math.min(maxH, resizeRef.current.startHeight + (resizeRef.current.startY - e.clientY))
    );
    resizeRef.current.currentHeight = nextH;
    setLogHeight(nextH);
  };

  const handleResizePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!resizeRef.current) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const finalH = resizeRef.current.currentHeight;
    resizeRef.current = null;
    localStorage.setItem('gmic_log_panel_height', String(finalH));
  };

  useEffect(() => {
    if (isOpen && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [logs, isOpen]);

  const errorCount = logs.filter((l) => l.level === 'error').length;
  const lastLog = logs.length > 0 ? logs[logs.length - 1] : null;

  const handleCopyAll = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (logs.length === 0) return;
    try {
      const content = logs
        .map((l) => `[${l.time}] [${l.level.toUpperCase()}] ${l.text}`)
        .join('\n');
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard blocked
    }
  };

  return (
    <div
      ref={panelRef}
      className="shrink-0 border-t border-zinc-200 dark:border-zinc-800 neutral:border-neutral-700 bg-white dark:bg-zinc-900 neutral:bg-neutral-600 flex flex-col"
    >
      {/* Draggable horizontal splitter separating Preview and Logs */}
      {isOpen && (
        <div
          title="Drag to resize log panel (double-click to reset)"
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerUp}
          onPointerCancel={handleResizePointerUp}
          onDoubleClick={() => {
            setLogHeight(DEFAULT_LOG_HEIGHT);
            localStorage.setItem('gmic_log_panel_height', String(DEFAULT_LOG_HEIGHT));
          }}
          className="h-2.5 shrink-0 bg-zinc-100 dark:bg-zinc-950 neutral:bg-neutral-700 hover:bg-sky-400/25 dark:hover:bg-blue-600/25 neutral:hover:bg-sky-400/25 active:bg-sky-500/35 dark:active:bg-blue-600/35 cursor-row-resize flex items-center justify-center transition-colors group border-b border-zinc-200 dark:border-zinc-800 neutral:border-neutral-700"
        >
          <div className="w-10 h-1 rounded-full bg-zinc-300 dark:bg-zinc-700 neutral:bg-neutral-500 group-hover:bg-sky-500 dark:group-hover:bg-blue-400 neutral:group-hover:bg-sky-300 transition-colors" />
        </div>
      )}

      {/* Collapsed / Header bar */}
      <div
        role="button"
        tabIndex={0}
        onClick={() => setIsOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setIsOpen((v) => !v);
          }
        }}
        title={isOpen ? 'Collapse logs' : 'Expand logs'}
        className="h-8 px-3 flex items-center justify-between gap-3 cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800/60 neutral:hover:bg-neutral-700/60 transition-colors select-none"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          {isOpen ? (
            <ChevronDown size={14} className="text-zinc-500 neutral:text-neutral-300 shrink-0" />
          ) : (
            <ChevronUp size={14} className="text-zinc-500 neutral:text-neutral-300 shrink-0" />
          )}
          <Terminal size={13} className="text-zinc-500 dark:text-zinc-400 neutral:text-neutral-200 shrink-0" />
          <span className="text-xs font-semibold uppercase tracking-wide text-zinc-600 dark:text-zinc-300 neutral:text-neutral-100 shrink-0">
            Logs ({logs.length})
          </span>

          {errorCount > 0 && (
            <span className="px-1.5 py-0.5 rounded text-[11px] font-semibold bg-red-500/15 neutral:bg-red-500/25 text-red-600 dark:text-red-400 neutral:text-red-200 shrink-0">
              {errorCount} error{errorCount > 1 ? 's' : ''}
            </span>
          )}

          {busyLabel ? (
            <span className="text-xs text-sky-600 dark:text-blue-400 neutral:text-sky-300 animate-pulse font-medium truncate">
              {busyLabel}
            </span>
          ) : (
            !isOpen &&
            lastLog && (
              <span className={`text-xs font-mono truncate ${LEVEL_TEXT[lastLog.level]}`}>
                [{lastLog.time}] {lastLog.text}
              </span>
            )
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {logs.length > 0 && (
            <>
              <button
                type="button"
                onClick={handleCopyAll}
                title="Copy all logs"
                className="p-1 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 neutral:hover:bg-neutral-700 text-zinc-500 dark:text-zinc-400 neutral:text-neutral-200"
              >
                {copied ? <Check size={13} className="text-emerald-500" /> : <Copy size={13} />}
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onClear();
                }}
                title="Clear logs"
                className="p-1 rounded hover:bg-zinc-200 dark:hover:bg-zinc-700 neutral:hover:bg-neutral-700 text-zinc-500 dark:text-zinc-400 neutral:text-neutral-200 hover:text-red-500"
              >
                <Trash2 size={13} />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Expanded log list */}
      {isOpen && (
        <div
          ref={listRef}
          style={{ height: `${logHeight}px` }}
          className="overflow-y-auto border-t border-zinc-200 dark:border-zinc-800 neutral:border-neutral-700 bg-zinc-50 dark:bg-zinc-950 neutral:bg-neutral-700 p-2 space-y-1 font-mono text-xs select-text"
        >
          {logs.length === 0 ? (
            <div className="h-full flex items-center justify-center text-zinc-400 dark:text-zinc-600 neutral:text-neutral-300 italic">
              No log messages yet.
            </div>
          ) : (
            logs.map((entry) => (
              <div key={entry.id} className="flex items-start gap-2 leading-relaxed">
                <span className="text-zinc-400 dark:text-zinc-500 neutral:text-neutral-300 shrink-0">
                  {entry.time}
                </span>
                <span
                  className={`px-1.5 rounded text-[10px] font-semibold uppercase shrink-0 mt-0.5 ${LEVEL_BADGE[entry.level]}`}
                >
                  {entry.level}
                </span>
                <span className={`whitespace-pre-wrap break-words min-w-0 flex-1 ${LEVEL_TEXT[entry.level]}`}>
                  {entry.text}
                </span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
};
