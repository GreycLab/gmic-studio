export type PreviewZoom =
  | { kind: 'default' }
  | { kind: 'fit' }
  | { kind: 'scale'; scale: number };

export interface PreviewGeometry {
  origW: number;
  origH: number;
  fitScale: number;
  effectiveScale: number;
  serverScale: number;
  magnification: number;
  gmicZoomFactor: number;
  isFit: boolean;
  isOneToOne: boolean;
  isCropped: boolean;
  cw: number;
  ch: number;
  pw: number;
  ph: number;
  left: number;
  top: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface ZoomStep {
  key: string;
  label: string;
  zoom: PreviewZoom;
  scale: number;
}

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

export function computePreviewGeometry(
  w: number,
  h: number,
  maxDim: number,
  filterZoomFactor: number,
  cropCenter: [number, number],
  previewZoom: PreviewZoom
): PreviewGeometry {
  const origW = Math.max(1, Math.round(w));
  const origH = Math.max(1, Math.round(h));
  const fitScale = Math.min(1, maxDim / Math.max(origW, origH));

  let effectiveScale: number;
  let gmicZoomFactor: number;

  if (previewZoom.kind === 'fit') {
    effectiveScale = fitScale;
    gmicZoomFactor = 1;
  } else if (previewZoom.kind === 'scale') {
    effectiveScale = clamp(previewZoom.scale, 0.05, 16);
    gmicZoomFactor = effectiveScale >= 1 ? 0 : fitScale / effectiveScale;
  } else {
    const zf = Math.max(0, Number.isFinite(filterZoomFactor) ? filterZoomFactor : 1);
    gmicZoomFactor = zf;
    effectiveScale = zf === 0 ? 1 : fitScale / zf;
  }

  // Server never upscales past 1:1; >100% zoom magnifies the 1:1 preview client-side
  const serverScale = Math.min(1, effectiveScale);
  const magnification = effectiveScale > 1 ? effectiveScale : 1;

  const scaledW = Math.max(1, Math.round(origW * serverScale));
  const scaledH = Math.max(1, Math.round(origH * serverScale));

  let cw: number;
  let ch: number;
  let pw: number;
  let ph: number;

  if (scaledW <= maxDim && scaledH <= maxDim) {
    cw = origW;
    ch = origH;
    pw = scaledW;
    ph = scaledH;
  } else {
    pw = Math.min(maxDim, scaledW);
    ph = Math.min(maxDim, scaledH);
    cw = scaledW <= maxDim ? origW : Math.max(1, Math.min(origW, Math.round(pw / serverScale)));
    ch = scaledH <= maxDim ? origH : Math.max(1, Math.min(origH, Math.round(ph / serverScale)));
  }

  const isCropped = cw < origW || ch < origH;
  let left = 0;
  let top = 0;
  let x0 = 0;
  let y0 = 0;
  let x1 = 1;
  let y1 = 1;

  if (isCropped) {
    const cx = Math.floor(cropCenter[0] * origW);
    const cy = Math.floor(cropCenter[1] * origH);
    left = clamp(cx - Math.floor(cw / 2), 0, origW - cw);
    top = clamp(cy - Math.floor(ch / 2), 0, origH - ch);
    x0 = left / origW;
    y0 = top / origH;
    x1 = (left + cw) / origW;
    y1 = (top + ch) / origH;
  }

  const isFit = Math.abs(effectiveScale - fitScale) < 1e-4;
  const isOneToOne = Math.abs(effectiveScale - 1) < 1e-4;

  return {
    origW,
    origH,
    fitScale,
    effectiveScale,
    serverScale,
    magnification,
    gmicZoomFactor,
    isFit,
    isOneToOne,
    isCropped,
    cw,
    ch,
    pw,
    ph,
    left,
    top,
    x0,
    y0,
    x1,
    y1,
  };
}

const BASE_SCALES = [0.125, 0.25, 1 / 3, 0.5, 2 / 3, 1, 1.5, 2, 3, 4, 6, 8];

export function getZoomSteps(fitScale: number, minScale = fitScale): ZoomStep[] {
  const steps: ZoomStep[] = [];
  const nearFit = (s: number) => Math.abs(s - fitScale) / Math.max(fitScale, 1e-6) < 0.08;
  const effectiveMin = Math.max(fitScale, minScale);

  if (fitScale < 0.999 && effectiveMin <= fitScale * 1.01) {
    steps.push({
      key: 'fit',
      label: `Fit (${Math.round(fitScale * 100)}%)`,
      zoom: { kind: 'fit' },
      scale: fitScale,
    });
  }

  for (const s of BASE_SCALES) {
    if (s < effectiveMin * 0.99) continue;
    if (s === 1) {
      steps.push({
        key: fitScale >= 0.999 ? 'fit' : 'scale:1',
        label: fitScale >= 0.999 ? '100% (Fit)' : '100% (1:1)',
        zoom: fitScale >= 0.999 ? { kind: 'fit' } : { kind: 'scale', scale: 1 },
        scale: 1,
      });
    } else if (s > effectiveMin * 1.08 && !nearFit(s)) {
      const pct = String(Math.round(s * 100));
      steps.push({
        key: `scale:${s}`,
        label: `${pct}%`,
        zoom: { kind: 'scale', scale: s },
        scale: s,
      });
    }
  }

  return steps.sort((a, b) => a.scale - b.scale);
}

export function stepZoom(
  currentScale: number,
  direction: 'in' | 'out',
  fitScale: number,
  minScale = fitScale
): PreviewZoom | null {
  const steps = getZoomSteps(fitScale, minScale);
  if (direction === 'in') {
    const next = steps.find((s) => s.scale > currentScale * 1.02);
    return next ? next.zoom : null;
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].scale < currentScale / 1.02) {
      return steps[i].zoom;
    }
  }
  return null;
}

export function formatZoomLabel(
  geom: PreviewGeometry,
  zoom: PreviewZoom,
  filterZoomFactor: number
): string {
  const pct =
    geom.effectiveScale < 0.2
      ? (geom.effectiveScale * 100).toFixed(1).replace(/\.0$/, '')
      : String(Math.round(geom.effectiveScale * 100));

  if (geom.isFit && geom.isOneToOne) return '100% (Fit)';
  if (geom.isFit) return `Fit (${pct}%)`;
  if (geom.isOneToOne) return '100% (1:1)';
  if (zoom.kind === 'default' && filterZoomFactor > 1) {
    return `1/${filterZoomFactor} (${pct}%)`;
  }
  return `${pct}%`;
}

export interface RenderedPreviewMeta {
  scale: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export type PreviewDim = 320 | 480 | 640;
