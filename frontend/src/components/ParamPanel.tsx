import React, { useState } from 'react';
import DOMPurify from 'dompurify';
import { Check, Dices, Download, Layers, Link2, Minus, Plus, RotateCcw, Star, Terminal, Wand2 } from 'lucide-react';
import { ApplyMode, GmicFilter, ParamSchema } from '../types';

interface Props {
  filter: GmicFilter;
  activeFaveName?: string | null;
  width: number;
  side?: 'middle' | 'right';
  values: Record<number, any>;
  visibilities: Record<number, number>;
  onChange: (idx: number, val: any, responsivity: number) => void;
  onButtonClick: (idx: number) => void;
  onAddFave: () => void;
  onReset: () => void;
  onRandomize: () => void;
  onApply: (mode: ApplyMode) => void;
  isApplying: boolean;
  hasImage: boolean;
  hasLoadedLayers?: boolean;
}

const toHex = (rgb: number[]) =>
  '#' + rgb.slice(0, 3).map((v) => v.toString(16).padStart(2, '0')).join('');

const fromHex = (hex: string): [number, number, number] => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
];

function isSafeExternalUrl(url?: string): boolean {
  if (!url) return false;
  return /^https?:\/\//i.test(url.trim());
}

function sanitizeNoteHtml(rawHtml: string): string {
  const clean = DOMPurify.sanitize(rawHtml);
  if (!clean || !clean.toLowerCase().includes('<a')) return clean;
  const doc = new DOMParser().parseFromString(clean, 'text/html');
  doc.querySelectorAll('a').forEach((a) => {
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
  });
  return doc.body.innerHTML;
}

const formatCliParam = (p: ParamSchema, val: any): string => {
  switch (p.type) {
    case 'int':
      return String(Math.round(Number(val)));
    case 'float':
      return String(Number(val));
    case 'bool':
      return val ? '1' : '0';
    case 'choice':
      return String(Number(val));
    case 'rgb':
      return `${val[0]},${val[1]},${val[2]}`;
    case 'rgba':
      return `${val[0]},${val[1]},${val[2]},${val[3] ?? 255}`;
    case 'point':
      if (val && typeof val === 'object') {
        return p.removable && val.enabled === false ? 'nan,nan' : `${val.x},${val.y}`;
      }
      return `${val[0]},${val[1]}`;
    case 'text':
    case 'value': {
      const str = String(val).replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, ' ');
      if (p.type === 'value' && /^-?\d+(\.\d+)?$/.test(str)) {
        return str;
      }
      let escaped = str.replace(/(?<!\\)"/g, '\\"');
      const trailingMatch = escaped.match(/\\+$/);
      if (trailingMatch && trailingMatch[0].length % 2 === 1) {
        escaped += '\\';
      }
      return `"${escaped}"`;
    }
    case 'button':
      return '0';
    case 'folder':
    case 'file':
    case 'file_in':
    case 'file_out':
      return '""';
    default:
      return String(val);
  }
};

const FORBIDDEN_RUN_CALL_RE = /\brun\s*\(/;

function hasForbiddenRunCall(p: ParamSchema, val: any): boolean {
  return p.type === 'text' && typeof val === 'string' && FORBIDDEN_RUN_CALL_RE.test(val);
}

const NUMBER_INPUT_CLASS =
  'bg-zinc-100 dark:bg-zinc-800 neutral:bg-neutral-700 border border-zinc-300 dark:border-zinc-700 neutral:border-neutral-500/60 rounded px-2 py-0.5 text-sm text-right tabular-nums text-zinc-900 dark:text-zinc-100 neutral:text-neutral-100 [&::-webkit-inner-spin-button]:ml-2 [&::-webkit-outer-spin-button]:ml-2 disabled:opacity-40';

function roundToStep(value: number, step: number): number {
  if (!Number.isFinite(value) || step <= 0) return value;
  const decimals = Math.max(0, Math.min(6, Math.ceil(-Math.log10(step)) + 1));
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

const NumericInput: React.FC<{
  value: number;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
  className?: string;
  title?: string;
  onChange: (n: number) => void;
}> = ({ value, min, max, step, disabled, className, title, onChange }) => {
  const [draft, setDraft] = useState<string | null>(null);

  return (
    <input
      type="number"
      value={draft !== null ? draft : value}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      title={title}
      className={className}
      onFocus={() => setDraft(String(value))}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        if (raw === '' || raw === '-' || raw === '.' || raw === '-.') return;
        const n = Number(raw);
        if (Number.isFinite(n)) onChange(n);
      }}
      onBlur={() => {
        if (draft !== null) {
          const n = Number(draft);
          if (draft.trim() !== '' && Number.isFinite(n)) {
            onChange(n);
          }
          setDraft(null);
        }
      }}
    />
  );
};

export const ParamPanel: React.FC<Props> = ({
  filter,
  activeFaveName = null,
  width,
  side = 'middle',
  values,
  visibilities,
  onChange,
  onButtonClick,
  onAddFave,
  onReset,
  onRandomize,
  onApply,
  isApplying,
  hasImage,
  hasLoadedLayers = false,
}) => {
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [addedFave, setAddedFave] = useState(false);

  const hasRandomizable = filter.widgets.some(
    (w) => w.kind === 'param' && w.randomizable
  );
  const hasInvalidParam = filter.widgets.some(
    (w) => w.kind === 'param' && hasForbiddenRunCall(w, values[w.index] ?? w.default)
  );

  const uiVisibilities: Record<number, number> = {};
  filter.widgets.forEach((w, i) => {
    if (w.kind === 'ui') {
      uiVisibilities[i] = w.visibility ?? 2;
    }
  });
  filter.widgets.forEach((w, i) => {
    if (w.kind !== 'param' || !w.propagation) return;
    const pVis = visibilities[w.index] ?? w.visibility;
    if (w.propagation === '-' || w.propagation === '*') {
      for (let j = i - 1; j >= 0 && filter.widgets[j].kind === 'ui'; j--) {
        uiVisibilities[j] = pVis;
      }
    }
    if (w.propagation === '+' || w.propagation === '*') {
      for (let j = i + 1; j < filter.widgets.length && filter.widgets[j].kind === 'ui'; j++) {
        uiVisibilities[j] = pVis;
      }
    }
  });

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      // Clipboard blocked
    }
  };

  const handleCopyCommand = async () => {
    try {
      const paramSchemas = filter.widgets.filter(
        (w): w is ParamSchema => w.kind === 'param'
      );
      const args = paramSchemas.map((p) =>
        formatCliParam(p, values[p.index] ?? p.default)
      );
      const cli =
        args.length > 0 ? `${filter.command} ${args.join(',')}` : filter.command;
      await navigator.clipboard.writeText(cli);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Clipboard blocked
    }
  };

  const handleAddFaveClick = () => {
    onAddFave();
    setAddedFave(true);
    window.setTimeout(() => setAddedFave(false), 1400);
  };

  return (
    <div
      style={{ width: `${width}px` }}
      className={`flex flex-col h-full bg-white dark:bg-zinc-900 neutral:bg-neutral-600 border-zinc-200 dark:border-zinc-800 neutral:border-neutral-700 shrink-0 ${
        side === 'right' ? 'order-5 border-l' : 'order-3 border-r'
      }`}
    >
      <div className="p-3 border-b border-zinc-200 dark:border-zinc-800 neutral:border-neutral-700 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="min-w-0">
            <h2 className="font-semibold text-base text-zinc-900 dark:text-zinc-100 neutral:text-neutral-100 truncate">
              {activeFaveName || filter.name}
            </h2>
            <span className="text-xs text-zinc-500 dark:text-zinc-400 neutral:text-neutral-300 block truncate">
              {activeFaveName ? `Faves · ${filter.name}` : filter.category}
            </span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              onClick={handleAddFaveClick}
              title="Add to Faves (+)"
              className="px-1.5 py-1.5 rounded bg-zinc-100 hover:bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700 dark:text-zinc-300 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 neutral:text-neutral-100 flex items-center gap-0.5"
            >
              {addedFave ? (
                <Check size={15} className="text-emerald-500" />
              ) : (
                <>
                  <Plus size={13} />
                  <Star size={13} className="text-amber-500 fill-amber-500" />
                </>
              )}
            </button>
            <button
              onClick={handleCopyLink}
              title="Copy direct link to this filter"
              className="p-1.5 rounded bg-zinc-100 hover:bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700 dark:text-zinc-300 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 neutral:text-neutral-100"
            >
              {copiedLink ? <Check size={15} className="text-emerald-500" /> : <Link2 size={15} />}
            </button>
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            onClick={handleCopyCommand}
            disabled={filter.command === '_none_'}
            title="Copy G'MIC CLI command (without input image)"
            className="p-1.5 rounded bg-zinc-100 hover:bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700 dark:text-zinc-300 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 neutral:text-neutral-100 disabled:opacity-40"
          >
            {copiedCmd ? <Check size={15} className="text-emerald-500" /> : <Terminal size={15} />}
          </button>
          {hasRandomizable && (
            <button
              onClick={onRandomize}
              title="Randomize parameters"
              className="p-1.5 rounded bg-zinc-100 hover:bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700 dark:text-zinc-300 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 neutral:text-neutral-100"
            >
              <Dices size={15} />
            </button>
          )}
          <button
            onClick={onReset}
            title="Reset parameters"
            className="p-1.5 rounded bg-zinc-100 hover:bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:hover:bg-zinc-700 dark:text-zinc-300 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 neutral:text-neutral-100"
          >
            <RotateCcw size={15} />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-3.5 space-y-3.5 text-sm">
        {filter.widgets.map((w, i) => {
          if (w.kind === 'ui') {
            const uiKey = `${filter.id}-ui-${i}`;
            const uiVis = uiVisibilities[i] ?? w.visibility ?? 2;
            if (uiVis === 0) return null;
            const uiDisabledClass = uiVis === 1 ? 'opacity-45 pointer-events-none' : '';
            if (w.type === 'separator') {
              return (
                <hr
                  key={uiKey}
                  className={`h-0 border-x-0 border-t border-b border-t-zinc-400/75 border-b-zinc-100 dark:border-t-black/70 dark:border-b-zinc-700/80 neutral:border-t-neutral-800/80 neutral:border-b-neutral-400/50 my-2 ${uiDisabledClass}`}
                />
              );
            }
            if (w.type === 'link') {
              return !isSafeExternalUrl(w.href) ? null : (
                <a
                  key={uiKey}
                  href={w.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`block text-sky-600 dark:text-blue-400 neutral:text-sky-300 hover:underline ${uiDisabledClass}`}
                >
                  {w.name}
                </a>
              );
            }
            if (w.type === 'note') {
              return (
                <div
                  key={uiKey}
                  className={`text-zinc-700 dark:text-zinc-300 neutral:text-neutral-100 leading-relaxed whitespace-pre-line [&_a]:text-sky-600 dark:[&_a]:text-blue-400 neutral:[&_a]:text-sky-300 [&_a]:underline ${uiDisabledClass}`}
                  dangerouslySetInnerHTML={{ __html: sanitizeNoteHtml(w.html || '') }}
                />
              );
            }
            return null;
          }

          const paramKey = `${filter.id}-p-${w.index}`;
          const vis = visibilities[w.index] ?? w.visibility;
          if (vis === 0) return null;
          const disabled = vis === 1;
          const val = values[w.index] ?? w.default;

          return (
            <div key={paramKey} className={disabled ? 'opacity-45 pointer-events-none' : ''}>
              {renderParamControl(
                w,
                val,
                (v) => onChange(w.index, v, w.responsivity),
                () => onButtonClick(w.index)
              )}
            </div>
          );
        })}
      </div>

      <div className="p-3 border-t border-zinc-200 dark:border-zinc-800 neutral:border-neutral-700 flex flex-wrap items-center justify-center gap-2">
        <button
          onClick={() => onApply('download')}
          disabled={isApplying || !hasImage || hasInvalidParam || filter.command === '_none_'}
          title={
            hasInvalidParam
              ? "Calls to 'run()' are not allowed in text parameters"
              : !hasImage
              ? hasLoadedLayers
                ? 'Select at least one input layer'
                : 'Import or select an image first'
              : 'Apply filter at full resolution and open the modified image in a new tab'
          }
          className="inline-flex items-center justify-center gap-1.5 py-2 px-3.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:bg-zinc-300 dark:disabled:bg-zinc-700 neutral:disabled:bg-neutral-700 disabled:text-zinc-500 neutral:disabled:text-neutral-400 text-white font-medium text-sm shadow-sm transition-colors whitespace-nowrap"
        >
          <Download size={15} />
          Apply &amp; Download
        </button>

        <button
          onClick={() => onApply('replace')}
          disabled={isApplying || !hasImage || hasInvalidParam || filter.command === '_none_'}
          title={
            hasInvalidParam
              ? "Calls to 'run()' are not allowed in text parameters"
              : !hasImage
              ? hasLoadedLayers
                ? 'Select at least one input layer'
                : 'Import or select an image first'
              : 'Apply filter and replace selected input layer(s) with the output'
          }
          className="inline-flex items-center justify-center gap-1.5 py-2 px-3.5 rounded-lg bg-sky-500 hover:bg-sky-600 dark:bg-blue-700 dark:hover:bg-blue-600 neutral:bg-blue-600 neutral:hover:bg-blue-500 disabled:bg-zinc-300 dark:disabled:bg-zinc-700 neutral:disabled:bg-neutral-700 disabled:text-zinc-500 neutral:disabled:text-neutral-400 text-white font-medium text-sm shadow-sm transition-colors whitespace-nowrap"
        >
          <Wand2 size={15} />
          Apply on Current Layer
        </button>

        <button
          onClick={() => onApply('new_layer')}
          disabled={isApplying || !hasImage || hasInvalidParam || filter.command === '_none_'}
          title={
            hasInvalidParam
              ? "Calls to 'run()' are not allowed in text parameters"
              : !hasImage
              ? hasLoadedLayers
                ? 'Select at least one input layer'
                : 'Import or select an image first'
              : 'Apply filter and add output image(s) as new selected top layer(s)'
          }
          className="inline-flex items-center justify-center gap-1.5 py-2 px-3.5 rounded-lg bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 border border-zinc-300 dark:border-zinc-700 neutral:border-neutral-500/60 disabled:opacity-40 text-zinc-800 dark:text-zinc-100 neutral:text-neutral-100 font-medium text-sm shadow-sm transition-colors whitespace-nowrap"
        >
          <Layers size={15} />
          Apply as New Layer
        </button>
      </div>
    </div>
  );
};

function renderParamControl(
  p: ParamSchema,
  val: any,
  onChange: (v: any) => void,
  onButtonClick: () => void
) {
  switch (p.type) {
    case 'int':
    case 'float': {
      const step = p.type === 'int' ? 1 : ((p.max! - p.min!) / 200 || 0.01);
      const handleSliderChange = (raw: string) => {
        const n = Number(raw);
        onChange(p.type === 'int' ? Math.round(n) : roundToStep(n, step));
      };
      return (
        <div className="space-y-1.5">
          <div className="flex justify-between items-center text-zinc-700 dark:text-zinc-300 neutral:text-neutral-100 gap-2">
            <span className="truncate" title={p.name}>{p.name}</span>
            <NumericInput
              value={Number(val)}
              min={p.min}
              max={p.max}
              step={step}
              onChange={(n) => onChange(p.type === 'int' ? Math.round(n) : n)}
              className={`w-24 shrink-0 ${NUMBER_INPUT_CLASS}`}
            />
          </div>
          <input
            type="range"
            value={val}
            min={p.min}
            max={p.max}
            step={step}
            onChange={(e) => handleSliderChange(e.target.value)}
            className="w-full accent-neutral-500 dark:accent-neutral-400 neutral:accent-neutral-300"
          />
        </div>
      );
    }
    case 'bool':
      return (
        <label className="inline-flex items-center text-zinc-700 dark:text-zinc-300 neutral:text-neutral-100 cursor-pointer gap-2">
          <span>{p.name}</span>
          <input
            type="checkbox"
            checked={Boolean(val)}
            onChange={(e) => onChange(e.target.checked)}
            className="accent-sky-500 dark:accent-blue-600 neutral:accent-sky-400 w-4 h-4 shrink-0"
          />
        </label>
      );
    case 'choice':
      return (
        <div className="space-y-1">
          <label className="block text-zinc-700 dark:text-zinc-300 neutral:text-neutral-100">{p.name}</label>
          <select
            value={val}
            onChange={(e) => onChange(Number(e.target.value))}
            className="w-full bg-zinc-100 dark:bg-zinc-800 neutral:bg-neutral-700 border border-zinc-300 dark:border-zinc-700 neutral:border-neutral-500/60 rounded px-2.5 py-1.5 text-sm text-zinc-900 dark:text-zinc-100 neutral:text-neutral-100"
          >
            {p.items?.map((item, idx) => (
              <option key={idx} value={idx}>{item}</option>
            ))}
          </select>
        </div>
      );
    case 'rgb':
    case 'rgba':
      return (
        <div className="flex items-center justify-between gap-2">
          <span className="text-zinc-700 dark:text-zinc-300 neutral:text-neutral-100">{p.name}</span>
          <div className="flex items-center gap-2 shrink-0">
            <input
              type="color"
              value={toHex(val)}
              onChange={(e) => {
                const [r, g, b] = fromHex(e.target.value);
                onChange(p.type === 'rgba' ? [r, g, b, val[3] ?? 255] : [r, g, b]);
              }}
              className="w-8 h-7 bg-transparent border-0 cursor-pointer"
            />
            {p.type === 'rgba' && (
              <NumericInput
                min={0}
                max={255}
                value={val[3] ?? 255}
                onChange={(n) => onChange([val[0], val[1], val[2], Math.max(0, Math.min(255, Math.round(n)))])}
                className={`w-16 ${NUMBER_INPUT_CLASS}`}
                title="Alpha (0-255)"
              />
            )}
          </div>
        </div>
      );
    case 'point': {
      const [r, g, b] = p.color || [255, 255, 255];
      const enabled = val.enabled !== false;
      return (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2 text-zinc-700 dark:text-zinc-300 neutral:text-neutral-100">
            <span className="truncate" title={p.name}>{p.name}</span>
            <div className="flex items-center gap-1.5 shrink-0">
              <span
                className="w-4 h-4 rounded-sm border border-black shrink-0"
                style={{ backgroundColor: `rgb(${r}, ${g}, ${b})` }}
                title="Keypoint color"
              />
              <span className={`text-xs ${enabled ? 'text-zinc-500 dark:text-zinc-400 neutral:text-neutral-300' : 'opacity-40'}`}>X</span>
              <NumericInput
                min={-200}
                max={300}
                step={0.1}
                disabled={!enabled}
                value={val.x}
                onChange={(n) => onChange({ ...val, x: n })}
                className={`w-16 ${NUMBER_INPUT_CLASS}`}
              />
              <span className={`text-xs ${enabled ? 'text-zinc-500 dark:text-zinc-400 neutral:text-neutral-300' : 'opacity-40'}`}>Y</span>
              <NumericInput
                min={-200}
                max={300}
                step={0.1}
                disabled={!enabled}
                value={val.y}
                onChange={(n) => onChange({ ...val, y: n })}
                className={`w-16 ${NUMBER_INPUT_CLASS}`}
              />
              {p.removable && (
                <button
                  type="button"
                  onClick={() => onChange({ ...val, enabled: !enabled })}
                  title={enabled ? 'Remove point' : 'Add point'}
                  className="p-1 rounded bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 border border-zinc-300 dark:border-zinc-700 neutral:border-neutral-500/60 text-zinc-700 dark:text-zinc-300 neutral:text-neutral-100"
                >
                  {enabled ? <Minus size={13} /> : <Plus size={13} />}
                </button>
              )}
            </div>
          </div>
        </div>
      );
    }
    case 'text': {
      const isInvalid = hasForbiddenRunCall(p, val);
      const inputBorder = isInvalid
        ? 'border-red-500 dark:border-red-500 neutral:border-red-400 focus:outline-none focus:ring-1 focus:ring-red-500'
        : 'border-zinc-300 dark:border-zinc-700 neutral:border-neutral-500/60';
      return (
        <div className="space-y-1">
          <label className="block text-zinc-700 dark:text-zinc-300 neutral:text-neutral-100">{p.name}</label>
          {p.multiline ? (
            <textarea
              rows={3}
              value={val}
              onChange={(e) => onChange(e.target.value)}
              className={`w-full bg-zinc-100 dark:bg-zinc-800 neutral:bg-neutral-700 border ${inputBorder} rounded p-2 text-sm text-zinc-900 dark:text-zinc-100 neutral:text-neutral-100 font-mono`}
            />
          ) : (
            <input
              type="text"
              value={val}
              onChange={(e) => onChange(e.target.value)}
              className={`w-full bg-zinc-100 dark:bg-zinc-800 neutral:bg-neutral-700 border ${inputBorder} rounded px-2.5 py-1 text-sm text-zinc-900 dark:text-zinc-100 neutral:text-neutral-100 font-mono`}
            />
          )}
          {isInvalid && (
            <p className="text-xs text-red-600 dark:text-red-400 neutral:text-red-300">
              Calls to <code>run()</code> are not allowed.
            </p>
          )}
        </div>
      );
    }
    case 'button':
      return (
        <button
          onClick={onButtonClick}
          className="w-full py-2 px-3 bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 border border-zinc-300 dark:border-zinc-700 neutral:border-neutral-500/60 rounded text-sm text-zinc-800 dark:text-zinc-200 neutral:text-neutral-100"
        >
          {p.name}
        </button>
      );
    default:
      return null;
  }
}
