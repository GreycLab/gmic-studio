import React, { useEffect, useRef, useState } from 'react';
import { Columns2, Download, Upload, ZoomIn, ZoomOut } from 'lucide-react';
import { DefaultImage, GmicFilter, LayerItem, OutputImage, ParamSchema, PreviewType } from '../types';
import {
  computePreviewGeometry,
  formatZoomLabel,
  getZoomSteps,
  PreviewDim,
  PreviewZoom,
  RenderedPreviewMeta,
  stepZoom,
} from '../previewZoom';

interface Props {
  activeInputLayer: LayerItem | null;
  hasLoadedLayers?: boolean;
  selectedFilter: GmicFilter | null;
  defaultImages: DefaultImage[];
  onSelectDefaultImage: (filename: string) => void;
  outputs: OutputImage[];
  selectedOutIdx: number;
  onSelectOutIdx: (idx: number) => void;
  points: { schema: ParamSchema; value: { x: number; y: number; enabled: boolean }; visibility: number }[];
  onPointChange: (paramIndex: number, x: number, y: number) => void;
  onUploadFiles: (files: FileList | null) => void;
  previewEnabled: boolean;
  onTogglePreview: () => void;
  isPreviewLoading: boolean;
  isShowingFullResult: boolean;
  previewMaxDim: PreviewDim;
  onPreviewMaxDimChange: (dim: PreviewDim) => void;
  previewZoom: PreviewZoom;
  onPreviewZoomChange: (zoom: PreviewZoom) => void;
  onWheelZoomChange?: (zoom: PreviewZoom) => void;
  renderedPreviewMeta?: RenderedPreviewMeta | null;
  paramsSide?: 'left' | 'right';
  cropCenter: [number, number];
  onCropCenterChange: (c: [number, number]) => void;
  orderClass?: string;
  onStageResize?: (size: [number, number]) => void;
  onDownloadPreview?: () => void;
}

const PREVIEW_TYPE_OPTIONS: { value: PreviewType; label: string }[] = [
  { value: 'Full', label: 'Full' },
  { value: 'ForwardHorizontal', label: 'Forward Horizontal' },
  { value: 'ForwardVertical', label: 'Forward Vertical' },
  { value: 'BackwardHorizontal', label: 'Backward Horizontal' },
  { value: 'BackwardVertical', label: 'Backward Vertical' },
  { value: 'DuplicateTop', label: 'Duplicate Top' },
  { value: 'DuplicateLeft', label: 'Duplicate Left' },
  { value: 'DuplicateBottom', label: 'Duplicate Bottom' },
  { value: 'DuplicateRight', label: 'Duplicate Right' },
  { value: 'DuplicateHorizontal', label: 'Duplicate Horizontal' },
  { value: 'DuplicateVertical', label: 'Duplicate Vertical' },
  { value: 'Checkered', label: 'Checkered' },
  { value: 'CheckeredInverse', label: 'Checkered Inverse' },
];

const PREVIEW_OPTIONS: { label: string; value: PreviewDim; title: string }[] = [
  { label: 'Smaller', value: 320, title: 'Smaller preview (320px)' },
  { label: 'Normal', value: 480, title: 'Normal preview (480px)' },
  { label: 'Larger', value: 640, title: 'Larger preview (640px)' },
];

type SplitterDragMode = 'none' | 'X' | 'Y' | 'XY';

const clamp = (val: number, min: number, max: number) => Math.max(min, Math.min(max, val));

export const CanvasViewport: React.FC<Props> = ({
  activeInputLayer,
  hasLoadedLayers = false,
  selectedFilter,
  defaultImages,
  onSelectDefaultImage,
  outputs,
  selectedOutIdx,
  onSelectOutIdx,
  points,
  onPointChange,
  onUploadFiles,
  previewEnabled,
  onTogglePreview,
  isPreviewLoading,
  isShowingFullResult,
  previewMaxDim,
  onPreviewMaxDimChange,
  previewZoom,
  onPreviewZoomChange,
  onWheelZoomChange,
  renderedPreviewMeta = null,
  paramsSide = 'left',
  cropCenter,
  onCropCenterChange,
  orderClass = 'order-4',
  onStageResize,
  onDownloadPreview,
}) => {
  const stageRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const isPanningRef = useRef(false);
  const panPrevUrlRef = useRef<string | null>(null);

  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 800, h: 600 });
  const [imgDims, setImgDims] = useState<{ w: number; h: number } | null>(null);

  const [savedPreviewType, setSavedPreviewType] = useState<PreviewType>('ForwardVertical');
  const [previewType, setPreviewType] = useState<PreviewType>('Full');
  const [xPreviewSplit, setXPreviewSplit] = useState<number>(0.5);
  const [yPreviewSplit, setYPreviewSplit] = useState<number>(0.5);
  const [splitterDragMode, setSplitterDragMode] = useState<SplitterDragMode>('none');

  const [draggingPoint, setDraggingPoint] = useState<number | null>(null);
  const [hoveredPoint, setHoveredPoint] = useState<number | null>(null);
  const [isDragOverEmpty, setIsDragOverEmpty] = useState(false);
  const [isRightClickBefore, setIsRightClickBefore] = useState(false);

  const [subCenter, setSubCenter] = useState<[number, number]>([0.5, 0.5]);
  const [panSession, setPanSession] = useState<{
    startX: number;
    startY: number;
    origLeft: number;
    origTop: number;
  } | null>(null);
  const [liveVis, setLiveVis] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const sw = Math.max(100, Math.round(entry.contentRect.width));
        const sh = Math.max(100, Math.round(entry.contentRect.height));
        setStageSize((prev) => (prev.w === sw && prev.h === sh ? prev : { w: sw, h: sh }));
        onStageResize?.([sw, sh]);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!isRightClickBefore) return;
    const clearHold = () => setIsRightClickBefore(false);
    window.addEventListener('blur', clearHold);
    window.addEventListener('pointerup', clearHold);
    return () => {
      window.removeEventListener('blur', clearHold);
      window.removeEventListener('pointerup', clearHold);
    };
  }, [isRightClickBefore]);

  useEffect(() => {
    setSubCenter([0.5, 0.5]);
    setLiveVis(null);
  }, [selectedFilter?.id, activeInputLayer?.id, previewMaxDim]);

  const outputUrl = outputs[selectedOutIdx]?.url || null;
  const displayUrl = outputUrl || activeInputLayer?.url || null;

  useEffect(() => {
    if (!displayUrl) {
      setImgDims(null);
    }
  }, [displayUrl, activeInputLayer?.id]);

  useEffect(() => {
    if (!isPreviewLoading && !isPanningRef.current && liveVis) {
      if (!outputUrl || outputUrl === panPrevUrlRef.current) {
        setLiveVis(null);
      }
    }
  }, [isPreviewLoading, outputUrl, liveVis]);

  const geom = computePreviewGeometry(
    activeInputLayer?.width ?? 640,
    activeInputLayer?.height ?? 480,
    previewMaxDim,
    selectedFilter?.zoomFactor ?? 1,
    cropCenter,
    previewZoom
  );

  const mag = !isShowingFullResult && selectedFilter?.hasPreview ? geom.magnification : 1;

  useEffect(() => {
    if (mag <= 1) {
      setSubCenter([0.5, 0.5]);
    }
  }, [mag]);

  const { origW, origH, cw: cropW, ch: cropH, left: committedLeft, top: committedTop } = geom;

  const subLeft = mag > 1 ? clamp(subCenter[0] - 0.5 / mag, 0, 1 - 1 / mag) : 0;
  const subTop = mag > 1 ? clamp(subCenter[1] - 0.5 / mag, 0, 1 - 1 / mag) : 0;

  const visW = cropW / mag;
  const visH = cropH / mag;
  const visLeft = committedLeft + subLeft * cropW;
  const visTop = committedTop + subTop * cropH;

  const canPanCrop = Boolean(
    !isShowingFullResult &&
      activeInputLayer &&
      selectedFilter?.hasPreview &&
      (geom.isCropped || mag > 1)
  );

  const isDisplayingLiveOriginal = Boolean(canPanCrop && (panSession || liveVis));
  const isPreviewDisabledOverlay = Boolean(!previewEnabled && activeInputLayer && selectedFilter?.hasPreview);
  const isShowingBeforeHold = Boolean(isRightClickBefore && activeInputLayer && outputUrl);
  const showUnfilteredOverlay = isDisplayingLiveOriginal || isShowingBeforeHold || isPreviewDisabledOverlay;

  const activeLeft = liveVis ? liveVis.left : visLeft;
  const activeTop = liveVis ? liveVis.top : visTop;

  let srcW = 640;
  let srcH = 480;
  if (isDisplayingLiveOriginal) {
    srcW = Math.max(1, Math.round(visW));
    srcH = Math.max(1, Math.round(visH));
  } else if (imgDims) {
    srcW = imgDims.w;
    srcH = imgDims.h;
  } else if (activeInputLayer) {
    srcW = activeInputLayer.width;
    srcH = activeInputLayer.height;
  }

  const isSplitterActive = Boolean(activeInputLayer && outputUrl && previewType !== 'Full');
  const isHorizontalDuplicate =
    previewType === 'DuplicateLeft' ||
    previewType === 'DuplicateRight' ||
    previewType === 'DuplicateVertical';
  const isVerticalDuplicate =
    previewType === 'DuplicateTop' ||
    previewType === 'DuplicateBottom' ||
    previewType === 'DuplicateHorizontal';
  const isDuplicateActive = Boolean(
    isSplitterActive && !showUnfilteredOverlay && (isHorizontalDuplicate || isVerticalDuplicate)
  );

  const pad = 16;
  const availW = Math.max(1, stageSize.w - pad);
  const availH = Math.max(1, stageSize.h - pad);
  const fitScale = Math.min(availW / srcW, availH / srcH);
  const imgW = Math.max(1, Math.round(srcW * fitScale));
  const imgH = Math.max(1, Math.round(srcH * fitScale));
  const frameW =
    isDuplicateActive && isHorizontalDuplicate
      ? Math.max(imgW, Math.min(Math.floor(availW), 2 * imgW))
      : imgW;
  const frameH =
    isDuplicateActive && isVerticalDuplicate
      ? Math.max(imgH, Math.min(Math.floor(availH), 2 * imgH))
      : imgH;

  const visScaleX = imgW / visW;
  const visScaleY = imgH / visH;

  const minXPx = isDuplicateActive && isHorizontalDuplicate ? frameW - imgW : 0;
  const maxXPx = isDuplicateActive && isHorizontalDuplicate ? imgW : frameW;
  const minYPx = isDuplicateActive && isVerticalDuplicate ? frameH - imgH : 0;
  const maxYPx = isDuplicateActive && isVerticalDuplicate ? imgH : frameH;

  const xPx = clamp(xPreviewSplit * frameW, minXPx, maxXPx);
  const yPx = clamp(yPreviewSplit * frameH, minYPx, maxYPx);
  const xPct = (xPx / frameW) * 100;
  const yPct = (yPx / frameH) * 100;


  // Detect whether the currently displayed outputUrl was rendered at a different serverScale
  // (e.g. during continuous wheel zooming before the server recomputation settles).
  const isInterimScale = Boolean(
    outputUrl &&
      !isShowingFullResult &&
      selectedFilter?.hasPreview &&
      renderedPreviewMeta &&
      Math.abs(renderedPreviewMeta.scale - geom.serverScale) >= 1e-4
  );
  const interimRatio =
    isInterimScale && renderedPreviewMeta
      ? geom.effectiveScale / Math.max(1e-4, renderedPreviewMeta.scale)
      : 1;

  const canZoomAny = Boolean(
    selectedFilter &&
      activeInputLayer &&
      selectedFilter.hasPreview &&
      selectedFilter.previewAccuracy >= 1 &&
      !isShowingFullResult
  );
  const canZoomInOnly = Boolean(
    selectedFilter &&
      activeInputLayer &&
      selectedFilter.hasPreview &&
      selectedFilter.previewAccuracy === 0 &&
      selectedFilter.zoomFactor === 0 &&
      !isShowingFullResult
  );
  const zoomControlActive = canZoomAny || canZoomInOnly;
  const minZoomScale = canZoomAny ? geom.fitScale : 1;

  const zoomSteps = getZoomSteps(geom.fitScale, minZoomScale);
  const nextZoomIn = zoomControlActive
    ? stepZoom(geom.effectiveScale, 'in', geom.fitScale, minZoomScale)
    : null;
  const nextZoomOut = zoomControlActive
    ? stepZoom(geom.effectiveScale, 'out', geom.fitScale, minZoomScale)
    : null;
  const currentZoomStep = zoomSteps.find(
    (s) => Math.abs(s.scale - geom.effectiveScale) / Math.max(geom.effectiveScale, 1e-6) < 0.02
  );
  const selectedZoomValue =
    previewZoom.kind === 'default' && !currentZoomStep
      ? '__default__'
      : currentZoomStep?.key ?? '__custom__';

  // Non-passive mouse wheel listener for continuous preview zooming
  const wheelStateRef = useRef({
    zoomControlActive: false,
    effectiveScale: 1,
    fitScale: 1,
    minZoomScale: 1,
    filterZoomFactor: 1,
    onWheel: onWheelZoomChange ?? onPreviewZoomChange,
  });
  wheelStateRef.current = {
    zoomControlActive,
    effectiveScale: geom.effectiveScale,
    fitScale: geom.fitScale,
    minZoomScale,
    filterZoomFactor: selectedFilter?.zoomFactor ?? 1,
    onWheel: onWheelZoomChange ?? onPreviewZoomChange,
  };

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const handleWheel = (e: WheelEvent) => {
      const st = wheelStateRef.current;
      if (!st.zoomControlActive || e.ctrlKey || e.metaKey) return;
      if (e.deltaY === 0) return;
      e.preventDefault();

      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 16;
      else if (e.deltaMode === 2) dy *= 100;

      const notches = clamp(-dy / 100, -3, 3);
      const factor = Math.pow(1.12, notches);
      const rawNext = clamp(st.effectiveScale * factor, st.minZoomScale, 8);

      if (Math.abs(rawNext - st.effectiveScale) / Math.max(st.effectiveScale, 1e-6) < 0.002) {
        return;
      }

      let nextZoom: PreviewZoom;
      if (st.fitScale < 0.999 && Math.abs(rawNext - st.fitScale) / st.fitScale < 0.015) {
        nextZoom = { kind: 'fit' };
      } else if (Math.abs(rawNext - 1) < 0.015 && st.minZoomScale <= 1.001) {
        nextZoom = st.filterZoomFactor === 0 ? { kind: 'default' } : { kind: 'scale', scale: 1 };
      } else {
        nextZoom = { kind: 'scale', scale: Number(rawNext.toFixed(4)) };
      }

      st.onWheel(nextZoom);
    };

    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, []);

  const handleSelectPreviewType = (nextType: PreviewType) => {
    setPreviewType(nextType);
    if (nextType !== 'Full') {
      setSavedPreviewType(nextType);
    }
  };

  const toggleQuickSplit = () => {
    if (previewType === 'Full') {
      setPreviewType(savedPreviewType);
    } else {
      setPreviewType('Full');
    }
  };

  const handleFramePointerDown = (e: React.PointerEvent) => {
    if (e.button === 2) {
      if (activeInputLayer && outputUrl && previewEnabled) {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        setIsRightClickBefore(true);
      }
      return;
    }

    if (e.button !== 0 || !canPanCrop || draggingPoint !== null || splitterDragMode !== 'none') return;
    e.currentTarget.setPointerCapture(e.pointerId);
    isPanningRef.current = true;
    panPrevUrlRef.current = outputUrl;
    const startLeft = liveVis ? liveVis.left : visLeft;
    const startTop = liveVis ? liveVis.top : visTop;
    setPanSession({
      startX: e.clientX,
      startY: e.clientY,
      origLeft: startLeft,
      origTop: startTop,
    });
    setLiveVis({ left: startLeft, top: startTop });
  };

  const handleFramePointerMove = (e: React.PointerEvent) => {
    if (isRightClickBefore) return;

    if (splitterDragMode !== 'none' && frameRef.current) {
      const rect = frameRef.current.getBoundingClientRect();
      if (splitterDragMode === 'X' || splitterDragMode === 'XY') {
        const rawPx = clamp(e.clientX - rect.left, minXPx, maxXPx);
        setXPreviewSplit(rawPx / Math.max(1, frameW));
      }
      if (splitterDragMode === 'Y' || splitterDragMode === 'XY') {
        const rawPx = clamp(e.clientY - rect.top, minYPx, maxYPx);
        setYPreviewSplit(rawPx / Math.max(1, frameH));
      }
      return;
    }

    if (draggingPoint !== null && frameRef.current) {
      const rect = frameRef.current.getBoundingClientRect();
      const x = clamp(((e.clientX - rect.left) / rect.width) * 100, 0, 100);
      const y = clamp(((e.clientY - rect.top) / rect.height) * 100, 0, 100);
      onPointChange(draggingPoint, Math.round(x * 10) / 10, Math.round(y * 10) / 10);
      return;
    }

    if (panSession && canPanCrop) {
      const dx = e.clientX - panSession.startX;
      const dy = e.clientY - panSession.startY;
      const nextLeft = clamp(panSession.origLeft - dx / visScaleX, 0, origW - visW);
      const nextTop = clamp(panSession.origTop - dy / visScaleY, 0, origH - visH);
      setLiveVis({ left: nextLeft, top: nextTop });
    }
  };

  const handleFramePointerUp = (e: React.PointerEvent) => {
    if (isRightClickBefore || e.button === 2) {
      setIsRightClickBefore(false);
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      return;
    }

    if (splitterDragMode !== 'none') {
      setSplitterDragMode('none');
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    }

    if (draggingPoint !== null) {
      setDraggingPoint(null);
      if (stageRef.current?.hasPointerCapture(e.pointerId)) {
        stageRef.current.releasePointerCapture(e.pointerId);
      }
    }

    if (panSession) {
      isPanningRef.current = false;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      const dx = Math.abs(e.clientX - panSession.startX);
      const dy = Math.abs(e.clientY - panSession.startY);
      const finalLeft = liveVis ? liveVis.left : panSession.origLeft;
      const finalTop = liveVis ? liveVis.top : panSession.origTop;
      setPanSession(null);

      if (dx > 2 || dy > 2) {
        const fitsCachedCrop =
          finalLeft >= committedLeft - 0.5 &&
          finalTop >= committedTop - 0.5 &&
          finalLeft + visW <= committedLeft + cropW + 0.5 &&
          finalTop + visH <= committedTop + cropH + 0.5;

        if (fitsCachedCrop && (!geom.isCropped || mag > 1)) {
          if (mag > 1) {
            const nextSx = clamp(
              (finalLeft + visW / 2 - committedLeft) / cropW,
              0.5 / mag,
              1 - 0.5 / mag
            );
            const nextSy = clamp(
              (finalTop + visH / 2 - committedTop) / cropH,
              0.5 / mag,
              1 - 0.5 / mag
            );
            setSubCenter([nextSx, nextSy]);
          }
          setLiveVis(null);
        } else {
          const newCenterX = (finalLeft + visW / 2) / origW;
          const newCenterY = (finalTop + visH / 2) / origH;
          if (mag > 1) {
            const nextServerLeft = clamp(
              Math.floor(newCenterX * origW) - Math.floor(cropW / 2),
              0,
              origW - cropW
            );
            const nextServerTop = clamp(
              Math.floor(newCenterY * origH) - Math.floor(cropH / 2),
              0,
              origH - cropH
            );
            const nextSx = clamp(
              (finalLeft + visW / 2 - nextServerLeft) / cropW,
              0.5 / mag,
              1 - 0.5 / mag
            );
            const nextSy = clamp(
              (finalTop + visH / 2 - nextServerTop) / cropH,
              0.5 / mag,
              1 - 0.5 / mag
            );
            setSubCenter([nextSx, nextSy]);
          }
          onCropCenterChange([newCenterX, newCenterY]);
        }
      } else {
        setLiveVis(null);
      }
    }
  };

  const wrapMagnified = (content: React.ReactNode) => {
    if (isInterimScale && renderedPreviewMeta) {
      const ratio = interimRatio;
      let transform: string;
      if (ratio >= 1) {
        const rx0 = renderedPreviewMeta.x0;
        const ry0 = renderedPreviewMeta.y0;
        const rSpanX = renderedPreviewMeta.x1 - rx0 || 1;
        const rSpanY = renderedPreviewMeta.y1 - ry0 || 1;
        const cxFull = (visLeft + visW / 2) / origW;
        const cyFull = (visTop + visH / 2) / origH;
        const cxInR = clamp((cxFull - rx0) / rSpanX, 0, 1);
        const cyInR = clamp((cyFull - ry0) / rSpanY, 0, 1);
        const rLeft = clamp(cxInR - 0.5 / ratio, 0, 1 - 1 / ratio);
        const rTop = clamp(cyInR - 0.5 / ratio, 0, 1 - 1 / ratio);
        transform = `translate(${-rLeft * imgW * ratio}px, ${-rTop * imgH * ratio}px) scale(${ratio})`;
      } else {
        const tx = imgW * (1 - ratio) * 0.5;
        const ty = imgH * (1 - ratio) * 0.5;
        transform = `translate(${tx}px, ${ty}px) scale(${ratio})`;
      }
      return (
        <div className="w-full h-full overflow-hidden pointer-events-none">
          <div
            style={{
              width: `${imgW}px`,
              height: `${imgH}px`,
              transformOrigin: '0 0',
              transform,
            }}
          >
            {content}
          </div>
        </div>
      );
    }

    if (mag <= 1) return content;
    return (
      <div className="w-full h-full overflow-hidden pointer-events-none">
        <div
          style={{
            width: `${imgW}px`,
            height: `${imgH}px`,
            transformOrigin: '0 0',
            transform: `translate(${-subLeft * imgW * mag}px, ${-subTop * imgH * mag}px) scale(${mag})`,
          }}
        >
          {content}
        </div>
      </div>
    );
  };

  const renderCroppedOriginal = (left: number, top: number, sx: number, sy: number) => {
    if (!activeInputLayer) return null;
    return (
      <div className="w-full h-full overflow-hidden pointer-events-none">
        <img
          src={activeInputLayer.url}
          alt="Original crop"
          style={{
            width: `${origW * sx}px`,
            height: `${origH * sy}px`,
            maxWidth: 'none',
            maxHeight: 'none',
            transform: `translate(${-left * sx}px, ${-top * sy}px)`,
            imageRendering: mag > 1 && !isShowingFullResult ? 'pixelated' : undefined,
          }}
          className="block select-none"
        />
      </div>
    );
  };

  const renderOriginalFullOrCrop = () => {
    if (!activeInputLayer) return null;
    if (isInterimScale && renderedPreviewMeta) {
      const { x0, y0, x1, y1 } = renderedPreviewMeta;
      const isRoiCropped = x0 > 0 || y0 > 0 || x1 < 1 || y1 < 1;
      if (isRoiCropped) {
        const rLeft = Math.round(x0 * origW);
        const rTop = Math.round(y0 * origH);
        const rW = Math.max(1, Math.round((x1 - x0) * origW));
        const rH = Math.max(1, Math.round((y1 - y0) * origH));
        return wrapMagnified(renderCroppedOriginal(rLeft, rTop, imgW / rW, imgH / rH));
      }
      return wrapMagnified(
        <img
          src={activeInputLayer.url}
          alt="Original"
          className="w-full h-full object-contain block pointer-events-none"
        />
      );
    }

    if (geom.isCropped && !isShowingFullResult) {
      return wrapMagnified(
        renderCroppedOriginal(committedLeft, committedTop, imgW / cropW, imgH / cropH)
      );
    }
    return wrapMagnified(
      <img
        src={activeInputLayer.url}
        alt="Original"
        style={{
          imageRendering: mag > 1 && !isShowingFullResult ? 'pixelated' : undefined,
        }}
        className="w-full h-full object-contain block pointer-events-none"
      />
    );
  };

  const renderResultImg = (extraClass = '', style?: React.CSSProperties) => {
    if (!displayUrl) return null;
    return wrapMagnified(
      <img
        src={displayUrl}
        alt="Result"
        onLoad={(e) => {
          const nw = e.currentTarget.naturalWidth;
          const nh = e.currentTarget.naturalHeight;
          if (nw > 0 && nh > 0) {
            setImgDims((prev) =>
              prev && prev.w === nw && prev.h === nh ? prev : { w: nw, h: nh }
            );
          }
          if (!isPanningRef.current && !isPreviewLoading && liveVis) {
            setLiveVis(null);
          }
        }}
        onError={() => {
          if (!isPanningRef.current && liveVis) {
            setLiveVis(null);
          }
        }}
        className={`w-full h-full object-contain block pointer-events-none ${extraClass}`}
        style={{
          imageRendering: mag > 1 && !isShowingFullResult ? 'pixelated' : undefined,
          ...style,
        }}
      />
    );
  };

  const hasHorizontalSplit =
    isSplitterActive &&
    (previewType === 'ForwardHorizontal' ||
      previewType === 'BackwardHorizontal' ||
      previewType === 'DuplicateTop' ||
      previewType === 'DuplicateBottom' ||
      previewType === 'DuplicateHorizontal' ||
      previewType === 'Checkered' ||
      previewType === 'CheckeredInverse');

  const hasVerticalSplit =
    isSplitterActive &&
    (previewType === 'ForwardVertical' ||
      previewType === 'BackwardVertical' ||
      previewType === 'DuplicateLeft' ||
      previewType === 'DuplicateRight' ||
      previewType === 'DuplicateVertical' ||
      previewType === 'Checkered' ||
      previewType === 'CheckeredInverse');

  const renderSplittedView = () => {
    if (!isSplitterActive) {
      return renderResultImg();
    }

    switch (previewType) {
      case 'ForwardHorizontal':
        return (
          <>
            <div className="absolute inset-0">{renderOriginalFullOrCrop()}</div>
            <div className="absolute inset-0" style={{ clipPath: `inset(${yPct}% 0 0 0)` }}>
              {renderResultImg()}
            </div>
          </>
        );
      case 'ForwardVertical':
        return (
          <>
            <div className="absolute inset-0">{renderOriginalFullOrCrop()}</div>
            <div className="absolute inset-0" style={{ clipPath: `inset(0 0 0 ${xPct}%)` }}>
              {renderResultImg()}
            </div>
          </>
        );
      case 'BackwardHorizontal':
        return (
          <>
            <div className="absolute inset-0">{renderResultImg()}</div>
            <div className="absolute inset-0" style={{ clipPath: `inset(${yPct}% 0 0 0)` }}>
              {renderOriginalFullOrCrop()}
            </div>
          </>
        );
      case 'BackwardVertical':
        return (
          <>
            <div className="absolute inset-0">{renderResultImg()}</div>
            <div className="absolute inset-0" style={{ clipPath: `inset(0 0 0 ${xPct}%)` }}>
              {renderOriginalFullOrCrop()}
            </div>
          </>
        );
      case 'DuplicateTop':
        return (
          <>
            <div className="absolute inset-0 overflow-hidden" style={{ clipPath: `inset(0 0 ${frameH - yPx}px 0)` }}>
              <div style={{ width: `${imgW}px`, height: `${imgH}px` }}>
                {renderOriginalFullOrCrop()}
              </div>
            </div>
            <div className="absolute inset-0 overflow-hidden" style={{ clipPath: `inset(${yPx}px 0 0 0)` }}>
              <div style={{ width: `${imgW}px`, height: `${imgH}px`, transform: `translateY(${yPx}px)` }}>
                {renderResultImg()}
              </div>
            </div>
          </>
        );
      case 'DuplicateBottom':
        return (
          <>
            <div className="absolute inset-0 overflow-hidden" style={{ clipPath: `inset(0 0 ${frameH - yPx}px 0)` }}>
              <div style={{ width: `${imgW}px`, height: `${imgH}px`, transform: `translateY(${yPx - imgH}px)` }}>
                {renderResultImg()}
              </div>
            </div>
            <div className="absolute inset-0 overflow-hidden" style={{ clipPath: `inset(${yPx}px 0 0 0)` }}>
              <div style={{ width: `${imgW}px`, height: `${imgH}px`, transform: `translateY(${frameH - imgH}px)` }}>
                {renderOriginalFullOrCrop()}
              </div>
            </div>
          </>
        );
      case 'DuplicateLeft':
        return (
          <>
            <div className="absolute inset-0 overflow-hidden" style={{ clipPath: `inset(0 ${frameW - xPx}px 0 0)` }}>
              <div style={{ width: `${imgW}px`, height: `${imgH}px` }}>
                {renderOriginalFullOrCrop()}
              </div>
            </div>
            <div className="absolute inset-0 overflow-hidden" style={{ clipPath: `inset(0 0 0 ${xPx}px)` }}>
              <div style={{ width: `${imgW}px`, height: `${imgH}px`, transform: `translateX(${xPx}px)` }}>
                {renderResultImg()}
              </div>
            </div>
          </>
        );
      case 'DuplicateRight':
        return (
          <>
            <div className="absolute inset-0 overflow-hidden" style={{ clipPath: `inset(0 ${frameW - xPx}px 0 0)` }}>
              <div style={{ width: `${imgW}px`, height: `${imgH}px`, transform: `translateX(${xPx - imgW}px)` }}>
                {renderResultImg()}
              </div>
            </div>
            <div className="absolute inset-0 overflow-hidden" style={{ clipPath: `inset(0 0 0 ${xPx}px)` }}>
              <div style={{ width: `${imgW}px`, height: `${imgH}px`, transform: `translateX(${frameW - imgW}px)` }}>
                {renderOriginalFullOrCrop()}
              </div>
            </div>
          </>
        );
      case 'DuplicateHorizontal':
        return (
          <>
            <div className="absolute inset-0 overflow-hidden" style={{ clipPath: `inset(0 0 ${frameH - yPx}px 0)` }}>
              <div style={{ width: `${imgW}px`, height: `${imgH}px`, transform: `translateY(${(yPx - imgH) / 2}px)` }}>
                {renderOriginalFullOrCrop()}
              </div>
            </div>
            <div className="absolute inset-0 overflow-hidden" style={{ clipPath: `inset(${yPx}px 0 0 0)` }}>
              <div style={{ width: `${imgW}px`, height: `${imgH}px`, transform: `translateY(${(yPx + frameH - imgH) / 2}px)` }}>
                {renderResultImg()}
              </div>
            </div>
          </>
        );
      case 'DuplicateVertical':
        return (
          <>
            <div className="absolute inset-0 overflow-hidden" style={{ clipPath: `inset(0 ${frameW - xPx}px 0 0)` }}>
              <div style={{ width: `${imgW}px`, height: `${imgH}px`, transform: `translateX(${(xPx - imgW) / 2}px)` }}>
                {renderOriginalFullOrCrop()}
              </div>
            </div>
            <div className="absolute inset-0 overflow-hidden" style={{ clipPath: `inset(0 0 0 ${xPx}px)` }}>
              <div style={{ width: `${imgW}px`, height: `${imgH}px`, transform: `translateX(${(xPx + frameW - imgW) / 2}px)` }}>
                {renderResultImg()}
              </div>
            </div>
          </>
        );
      case 'Checkered':
        return (
          <>
            <div className="absolute inset-0">{renderOriginalFullOrCrop()}</div>
            <div className="absolute inset-0" style={{ clipPath: `inset(0 0 ${100 - yPct}% ${xPct}%)` }}>
              {renderResultImg()}
            </div>
            <div className="absolute inset-0" style={{ clipPath: `inset(${yPct}% ${100 - xPct}% 0 0)` }}>
              {renderResultImg()}
            </div>
          </>
        );
      case 'CheckeredInverse':
        return (
          <>
            <div className="absolute inset-0">{renderOriginalFullOrCrop()}</div>
            <div className="absolute inset-0" style={{ clipPath: `inset(0 ${100 - xPct}% ${100 - yPct}% 0)` }}>
              {renderResultImg()}
            </div>
            <div className="absolute inset-0" style={{ clipPath: `inset(${yPct}% 0 0 ${xPct}%)` }}>
              {renderResultImg()}
            </div>
          </>
        );
      default:
        return renderResultImg();
    }
  };

  const renderSplitterOverlay = () => {
    if (!isSplitterActive) return null;
    const bw = 10;
    const bm = 2;
    const cx = hasVerticalSplit && (previewType === 'Checkered' || previewType === 'CheckeredInverse') ? xPx : frameW / 2;
    const cy = frameH / 2;

    return (
      <>
        <svg
          width={frameW}
          height={frameH}
          className="absolute inset-0 pointer-events-none overflow-visible z-10"
        >
          {hasHorizontalSplit && (
            <>
              <line x1={0} y1={yPx} x2={frameW} y2={yPx} stroke="#000" strokeWidth={1} />
              <line
                x1={0}
                y1={yPx}
                x2={frameW}
                y2={yPx}
                stroke="#fff"
                strokeWidth={1}
                strokeDasharray="4 4"
              />
              <polygon
                points={`${cx - bw},${yPx - bm} ${cx},${yPx - bm - bw} ${cx + bw},${yPx - bm}`}
                fill="rgba(255,255,255,0.65)"
                stroke="rgba(0,0,0,0.65)"
                strokeWidth={1}
              />
              <polygon
                points={`${cx - bw},${yPx + bm} ${cx},${yPx + bm + bw} ${cx + bw},${yPx + bm}`}
                fill="rgba(255,255,255,0.65)"
                stroke="rgba(0,0,0,0.65)"
                strokeWidth={1}
              />
            </>
          )}
          {hasVerticalSplit && (
            <>
              <line x1={xPx} y1={0} x2={xPx} y2={frameH} stroke="#000" strokeWidth={1} />
              <line
                x1={xPx}
                y1={0}
                x2={xPx}
                y2={frameH}
                stroke="#fff"
                strokeWidth={1}
                strokeDasharray="4 4"
              />
              {previewType !== 'Checkered' && previewType !== 'CheckeredInverse' && (
                <>
                  <polygon
                    points={`${xPx - bm},${cy - bw} ${xPx - bm - bw},${cy} ${xPx - bm},${cy + bw}`}
                    fill="rgba(255,255,255,0.65)"
                    stroke="rgba(0,0,0,0.65)"
                    strokeWidth={1}
                  />
                  <polygon
                    points={`${xPx + bm},${cy - bw} ${xPx + bm + bw},${cy} ${xPx + bm},${cy + bw}`}
                    fill="rgba(255,255,255,0.65)"
                    stroke="rgba(0,0,0,0.65)"
                    strokeWidth={1}
                  />
                </>
              )}
            </>
          )}
        </svg>

        {hasHorizontalSplit && (
          <div
            style={{ top: `${yPx - 10}px`, height: '20px' }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.stopPropagation();
              frameRef.current?.setPointerCapture(e.pointerId);
              setSplitterDragMode('Y');
            }}
            className="absolute left-0 right-0 cursor-ns-resize z-20"
          />
        )}
        {hasVerticalSplit && (
          <div
            style={{ left: `${xPx - 10}px`, width: '20px' }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.stopPropagation();
              frameRef.current?.setPointerCapture(e.pointerId);
              setSplitterDragMode('X');
            }}
            className="absolute top-0 bottom-0 cursor-ew-resize z-20"
          />
        )}
        {hasHorizontalSplit && hasVerticalSplit && (
          <div
            style={{ left: `${xPx - 14}px`, top: `${yPx - 14}px`, width: '28px', height: '28px' }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.stopPropagation();
              frameRef.current?.setPointerCapture(e.pointerId);
              setSplitterDragMode('XY');
            }}
            className="absolute cursor-move z-30"
          />
        )}
      </>
    );
  };

  const frameCursorClass = isPreviewLoading
    ? 'cursor-wait'
    : splitterDragMode === 'X'
    ? 'cursor-ew-resize'
    : splitterDragMode === 'Y'
    ? 'cursor-ns-resize'
    : splitterDragMode === 'XY'
    ? 'cursor-move'
    : canPanCrop
    ? panSession
      ? 'cursor-grabbing'
      : 'cursor-grab'
    : '';

  return (
    <div className={`flex flex-col flex-1 min-w-0 min-h-0 bg-zinc-200 dark:bg-zinc-950 neutral:bg-neutral-700 overflow-hidden select-none ${orderClass}`}>
      {/* Canvas Toolbar — controls aligned toward the Parameter Panel */}
      <div
        className={`flex items-center justify-between px-3 py-1.5 bg-white dark:bg-zinc-900 neutral:bg-neutral-600 border-b border-zinc-200 dark:border-zinc-800 neutral:border-neutral-700 text-[13px] text-zinc-700 dark:text-zinc-300 neutral:text-neutral-100 shrink-0 gap-2 ${
          paramsSide === 'left' ? 'flex-row-reverse' : 'flex-row'
        }`}
      >
        <div className="flex items-center gap-3 min-w-0">
          {outputs.length > 1 && (
            <div className="flex items-center gap-1 shrink-0">
              <span className="text-zinc-500 dark:text-zinc-400 neutral:text-neutral-300">Output layers:</span>
              {outputs.map((o, idx) => (
                <button
                  key={o.name}
                  onClick={() => onSelectOutIdx(idx)}
                  className={`px-2 py-0.5 rounded ${
                    idx === selectedOutIdx
                      ? 'bg-sky-500 dark:bg-blue-700 neutral:bg-blue-600 text-white'
                      : 'bg-zinc-200 hover:bg-zinc-300 dark:bg-zinc-800 dark:hover:bg-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800'
                  }`}
                >
                  #{idx}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center gap-3 shrink-0">
          {selectedFilter && activeInputLayer && selectedFilter.hasPreview && !isShowingFullResult && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={!zoomControlActive || !nextZoomOut}
                onClick={() => nextZoomOut && onPreviewZoomChange(nextZoomOut)}
                title={
                  !zoomControlActive
                    ? 'Zoom is locked to the filter default mode (preview accuracy = 0)'
                    : canZoomInOnly && !nextZoomOut
                    ? 'Cannot zoom out below 1:1 for this filter (preview accuracy = 0)'
                    : 'Zoom Out (-)'
                }
                className="p-1 rounded border bg-zinc-100 hover:bg-zinc-200 text-zinc-700 border-zinc-300 dark:bg-zinc-800 dark:hover:bg-zinc-700 dark:text-zinc-300 dark:border-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 neutral:text-neutral-100 neutral:border-neutral-500/60 disabled:opacity-40 disabled:pointer-events-none"
              >
                <ZoomOut size={14} />
              </button>

              {zoomControlActive ? (
                <select
                  value={selectedZoomValue}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === '__default__') {
                      onPreviewZoomChange({ kind: 'default' });
                    } else {
                      const found = zoomSteps.find((s) => s.key === v);
                      if (found) onPreviewZoomChange(found.zoom);
                    }
                  }}
                  title={
                    canZoomInOnly
                      ? 'Preview zoom level (1:1 and higher, scroll wheel supported)'
                      : 'Preview zoom level (scroll wheel supported)'
                  }
                  className="bg-zinc-100 dark:bg-zinc-800 neutral:bg-neutral-700 border border-zinc-300 dark:border-zinc-700 neutral:border-neutral-500/60 rounded px-1.5 py-0.5 text-[12px] font-medium text-zinc-800 dark:text-zinc-200 neutral:text-neutral-100 tabular-nums"
                >
                  {selectedZoomValue === '__default__' && (
                    <option value="__default__">
                      {formatZoomLabel(geom, previewZoom, selectedFilter.zoomFactor)}
                    </option>
                  )}
                  {selectedZoomValue === '__custom__' && (
                    <option value="__custom__">
                      {formatZoomLabel(geom, previewZoom, selectedFilter.zoomFactor)}
                    </option>
                  )}
                  {zoomSteps.map((s) => (
                    <option key={s.key} value={s.key}>
                      {s.label}
                    </option>
                  ))}
                </select>
              ) : (
                <span
                  title="Zoom is locked to the filter default mode (preview accuracy = 0)"
                  className="px-2 py-0.5 rounded border bg-zinc-100 dark:bg-zinc-800/70 neutral:bg-neutral-700/70 border-zinc-200 dark:border-zinc-700 neutral:border-neutral-500/60 text-[12px] font-medium text-zinc-500 dark:text-zinc-400 neutral:text-neutral-300 tabular-nums"
                >
                  {formatZoomLabel(geom, previewZoom, selectedFilter.zoomFactor)}
                </span>
              )}

              <button
                type="button"
                disabled={!zoomControlActive || !nextZoomIn}
                onClick={() => nextZoomIn && onPreviewZoomChange(nextZoomIn)}
                title={
                  !zoomControlActive
                    ? 'Zoom is locked to the filter default mode (preview accuracy = 0)'
                    : 'Zoom In (+)'
                }
                className="p-1 rounded border bg-zinc-100 hover:bg-zinc-200 text-zinc-700 border-zinc-300 dark:bg-zinc-800 dark:hover:bg-zinc-700 dark:text-zinc-300 dark:border-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 neutral:text-neutral-100 neutral:border-neutral-500/60 disabled:opacity-40 disabled:pointer-events-none"
              >
                <ZoomIn size={14} />
              </button>
            </div>
          )}
          {selectedFilter && activeInputLayer && (
            <label
              className="flex items-center gap-1.5 cursor-pointer"
              title="Toggle filtered preview (Shortcut: P)"
            >
              <input
                type="checkbox"
                checked={previewEnabled}
                onChange={onTogglePreview}
                className="accent-sky-500 dark:accent-blue-600 neutral:accent-sky-400"
              />
              Preview (P)
            </label>
          )}
          <div className="flex items-center gap-1.5">
            <label
              htmlFor="preview-size-select"
              className="text-xs text-zinc-500 dark:text-zinc-400 neutral:text-neutral-300 hidden lg:inline"
            >
              Preview size:
            </label>
            <select
              id="preview-size-select"
              value={previewMaxDim}
              onChange={(e) => onPreviewMaxDimChange(Number(e.target.value) as PreviewDim)}
              title="Select preview size (Smaller: 320px, Normal: 480px, Larger: 640px)"
              className="bg-zinc-100 dark:bg-zinc-800 neutral:bg-neutral-700 border border-zinc-300 dark:border-zinc-700 neutral:border-neutral-500/60 rounded px-2 py-0.5 text-[12px] font-medium text-zinc-800 dark:text-zinc-200 neutral:text-neutral-100"
            >
              {PREVIEW_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value} title={opt.title}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
          {activeInputLayer && outputUrl && previewEnabled && (
            <>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={toggleQuickSplit}
                  title={previewType === 'Full' ? `Enable split (${savedPreviewType})` : 'Return to Full view'}
                  className={`p-1 rounded border transition-colors ${
                    previewType !== 'Full'
                      ? 'bg-sky-500 dark:bg-blue-700 neutral:bg-blue-600 text-white border-orange-600'
                      : 'bg-zinc-100 hover:bg-zinc-200 text-zinc-700 border-zinc-300 dark:bg-zinc-800 dark:hover:bg-zinc-700 dark:text-zinc-300 dark:border-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 neutral:text-neutral-100 neutral:border-neutral-500/60'
                  }`}
                >
                  <Columns2 size={14} />
                </button>
                <select
                  value={previewType}
                  onChange={(e) => handleSelectPreviewType(e.target.value as PreviewType)}
                  title="Preview split mode"
                  className="bg-zinc-100 dark:bg-zinc-800 neutral:bg-neutral-700 border border-zinc-300 dark:border-zinc-700 neutral:border-neutral-500/60 rounded px-2 py-0.5 text-[13px] text-zinc-800 dark:text-zinc-200 neutral:text-neutral-100"
                >
                  {PREVIEW_TYPE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Maximized Center Stage */}
      <div className="relative flex-1 min-h-0 min-w-0 flex">
        <div
          ref={stageRef}
        className={`flex-1 min-h-0 min-w-0 flex items-center justify-center p-2 overflow-auto relative ${
          isPreviewLoading ? 'cursor-wait' : ''
        }`}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes('Files')) return;
          e.preventDefault();
          setIsDragOverEmpty(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setIsDragOverEmpty(false);
          }
        }}
        onDrop={(e) => {
          if (!e.dataTransfer.types.includes('Files')) return;
          e.preventDefault();
          setIsDragOverEmpty(false);
          onUploadFiles(e.dataTransfer.files);
        }}
        onContextMenu={(e) => {
          if (displayUrl && activeInputLayer && outputUrl) {
            e.preventDefault();
          }
        }}
        onPointerMove={handleFramePointerMove}
        onPointerUp={handleFramePointerUp}
        onPointerCancel={handleFramePointerUp}
      >
        {isDragOverEmpty && displayUrl && (
          <div className="absolute inset-2 z-40 rounded-xl border-2 border-dashed border-sky-500 dark:border-blue-400 neutral:border-sky-300 bg-sky-500/15 dark:bg-blue-500/15 neutral:bg-sky-500/20 backdrop-blur-[1px] flex items-center justify-center pointer-events-none">
            <div className="px-4 py-2 rounded-lg bg-white/95 dark:bg-zinc-900/95 neutral:bg-neutral-700/95 shadow-lg text-sm font-medium text-sky-700 dark:text-blue-300 neutral:text-sky-300 border border-sky-300 dark:border-blue-700 neutral:border-sky-400/60">
              Drop image(s) here to add as new input layers
            </div>
          </div>
        )}
        {!displayUrl && hasLoadedLayers ? (
          <div className="flex flex-col items-center justify-center text-center p-8 rounded-xl border-2 border-dashed border-zinc-300 dark:border-zinc-800 neutral:border-neutral-500 bg-white/60 dark:bg-zinc-900/50 neutral:bg-neutral-600/80 max-w-md">
            <p className="text-lg font-semibold text-zinc-700 dark:text-zinc-200 neutral:text-neutral-100 mb-1">
              No input layer selected
            </p>
            <p className="text-sm text-zinc-500 dark:text-zinc-400 neutral:text-neutral-300">
              Check at least one layer in the <span className="font-medium">Input Layers</span> list on the left to use as filter input.
            </p>
          </div>
        ) : !displayUrl ? (
          <div
            className={`flex flex-col items-center text-center p-6 sm:p-8 max-h-full rounded-xl border-2 border-dashed transition-colors ${
              defaultImages.length > 0 ? 'max-w-2xl w-full' : 'max-w-md'
            } ${
              isDragOverEmpty
                ? 'border-sky-500 bg-sky-500/10 dark:border-blue-500 dark:bg-blue-500/10 neutral:border-sky-400 neutral:bg-sky-500/20'
                : 'border-zinc-300 dark:border-zinc-800 neutral:border-neutral-500 bg-white/60 dark:bg-zinc-900/50 neutral:bg-neutral-600/80'
            }`}
          >
            <p className="text-lg font-semibold text-zinc-700 dark:text-zinc-200 neutral:text-neutral-100 mb-1 shrink-0">
              {selectedFilter && selectedFilter.command !== '_none_'
                ? `Selected filter: ${selectedFilter.name}`
                : 'No image loaded'}
            </p>
            <p className="text-sm text-zinc-500 dark:text-zinc-400 neutral:text-neutral-300 mb-5 shrink-0">
              {selectedFilter && selectedFilter.command !== '_none_'
                ? 'Import one or more images below (or pick a sample image) to preview this filter.'
                : 'Drag & drop images here, click below to import, or try a sample image.'}
            </p>
            <label className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-sky-500 hover:bg-sky-600 dark:bg-blue-700 dark:hover:bg-blue-600 neutral:bg-blue-600 neutral:hover:bg-blue-500 text-white font-medium text-sm shadow-lg cursor-pointer transition-colors shrink-0">
              <Upload size={17} />
              Import Image
              <input
                type="file"
                multiple
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  onUploadFiles(e.target.files);
                  e.currentTarget.value = '';
                }}
              />
            </label>
            <p className="text-xs text-zinc-400 dark:text-zinc-500 neutral:text-neutral-300 mt-2.5 shrink-0">
              Max 2048×2048 px, 10 MB per image
            </p>

            {defaultImages.length > 0 && (
              <div className="w-full mt-5 pt-4 border-t border-zinc-200 dark:border-zinc-800 neutral:border-neutral-700 flex flex-col min-h-0">
                <p className="text-sm font-medium text-zinc-600 dark:text-zinc-300 neutral:text-neutral-200 mb-3 shrink-0">
                  Or start with a sample image:
                </p>
                <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 gap-2.5 min-h-0 overflow-y-auto p-1">
                  {defaultImages.map((img) => (
                    <button
                      key={img.id}
                      type="button"
                      onClick={() => onSelectDefaultImage(img.id)}
                      title={`${img.name} (${img.width}×${img.height})`}
                      className="group relative rounded-lg overflow-hidden border border-zinc-300 dark:border-zinc-700 neutral:border-neutral-500 hover:border-sky-500 dark:hover:border-blue-500 neutral:hover:border-sky-400 focus:outline-none focus:ring-2 focus:ring-sky-500 dark:focus:ring-blue-500 neutral:focus:ring-sky-400 bg-zinc-200 dark:bg-zinc-950 neutral:bg-neutral-700 aspect-square transition-all"
                    >
                      <img
                        src={img.url}
                        alt={img.name}
                        loading="lazy"
                        className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-150"
                      />
                      <div className="absolute inset-x-0 bottom-0 bg-black/65 text-white text-[10px] py-0.5 px-1 truncate opacity-0 group-hover:opacity-100 transition-opacity">
                        {img.width}×{img.height}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div
            ref={frameRef}
            style={{ width: `${frameW}px`, height: `${frameH}px` }}
            onContextMenu={(e) => {
              if (activeInputLayer && outputUrl) {
                e.preventDefault();
              }
            }}
            onPointerDown={handleFramePointerDown}
            className={`relative isolate shadow-2xl border border-zinc-300 dark:border-zinc-800 neutral:border-neutral-700 bg-[repeating-conic-gradient(#d4d4d8_0%_25%,#f4f4f5_0%_50%)] dark:bg-[repeating-conic-gradient(#1f1f23_0%_25%,#27272a_0%_50%)] neutral:bg-[repeating-conic-gradient(#4a4a4a_0%_25%,#5c5c5c_0%_50%)] [background-size:16px_16px] ${frameCursorClass}`}
          >
            {isDisplayingLiveOriginal && renderCroppedOriginal(activeLeft, activeTop, visScaleX, visScaleY)}

            {!isDisplayingLiveOriginal && (isShowingBeforeHold || isPreviewDisabledOverlay) && activeInputLayer && (
              <>
                {renderOriginalFullOrCrop()}
                {isPreviewDisabledOverlay && !isShowingBeforeHold && (
                  <div className="absolute top-2 left-2 px-2 py-0.5 rounded bg-black/75 text-white text-xs font-medium pointer-events-none shadow z-30">
                    Preview Off (Press P)
                  </div>
                )}
              </>
            )}

            {showUnfilteredOverlay ? (
              renderResultImg('absolute inset-0 opacity-0')
            ) : (
              renderSplittedView()
            )}

            {!showUnfilteredOverlay && renderSplitterOverlay()}

            {!showUnfilteredOverlay &&
              points.map(({ schema, value, visibility }, pointIdx) => {
                if (!value.enabled) return null;
                const [r, g, b] = schema.color || [255, 255, 255];
                const baseAlpha = schema.alpha ?? 255;
                const rawRadius = schema.radius ?? 8;

                const isHiddenPoint = rawRadius === 0 || baseAlpha === 0;
                const isDragging = draggingPoint === schema.index;
                const isHovered = hoveredPoint === schema.index;
                const isVisible = !isHiddenPoint || isDragging;

                const visualRadiusPx =
                  rawRadius < 0
                    ? Math.max(6, (Math.abs(rawRadius) / 100) * Math.max(imgW, imgH))
                    : rawRadius === 0
                    ? 8
                    : Math.max(6, rawRadius);

                const hitRadiusPx = isVisible ? visualRadiusPx : 10;
                const haloHorizon = 10;
                const outerRadius = hitRadiusPx + haloHorizon;

                const effectiveAlpha = !isVisible
                  ? 0
                  : isHiddenPoint && isDragging
                  ? 255
                  : (isDragging || isHovered) && !schema.keepOpacityWhenSelected
                  ? Math.max(baseAlpha, 210)
                  : baseAlpha;
                const aNorm = effectiveAlpha / 255;
                const disabled = visibility === 1;
                const showTooltip = isVisible && (isDragging || (!isHiddenPoint && isHovered));

                return (
                  <div
                    key={schema.index}
                    style={{
                      left: `${value.x}%`,
                      top: `${value.y}%`,
                      width: `${outerRadius * 2}px`,
                      height: `${outerRadius * 2}px`,
                      marginLeft: `${-outerRadius}px`,
                      marginTop: `${-outerRadius}px`,
                      zIndex:
                        20 +
                        (isDragging ? 2000 : 0) +
                        (visibility === 2 ? 1000 : 0) +
                        (points.length - pointIdx),
                      background: isVisible
                        ? `radial-gradient(circle closest-side, rgba(0, 0, 0, 0) ${Math.max(0, visualRadiusPx - 0.5)}px, rgba(0, 0, 0, 1) ${visualRadiusPx}px, rgba(0, 0, 0, 0) ${outerRadius}px)`
                        : 'none',
                    }}
                    className={`absolute rounded-full flex items-center justify-center pointer-events-none ${
                      disabled ? 'opacity-40' : ''
                    }`}
                  >
                    <div
                      onPointerEnter={() => setHoveredPoint(schema.index)}
                      onPointerLeave={() => setHoveredPoint((h) => (h === schema.index ? null : h))}
                      onPointerDown={(e) => {
                        if (disabled || e.button !== 0) return;
                        e.stopPropagation();
                        try {
                          stageRef.current?.setPointerCapture(e.pointerId);
                        } catch {
                          // Ignore if pointer capture is unavailable
                        }
                        setDraggingPoint(schema.index);
                      }}
                      style={{
                        width: `${hitRadiusPx * 2}px`,
                        height: `${hitRadiusPx * 2}px`,
                        backgroundColor: isVisible
                          ? `rgba(${r}, ${g}, ${b}, ${aNorm})`
                          : 'transparent',
                      }}
                      className={`rounded-full relative flex items-center justify-center ${
                        disabled
                          ? 'pointer-events-none'
                          : isPreviewLoading
                          ? 'pointer-events-auto cursor-wait'
                          : 'pointer-events-auto cursor-grab active:cursor-grabbing'
                      }`}
                    >
                      {showTooltip && (
                        <div className="absolute bottom-full mb-2.5 px-1.5 py-0.5 rounded bg-black/85 text-white text-xs whitespace-nowrap pointer-events-none shadow">
                          {schema.name}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
          </div>
        )}
        </div>

        {activeInputLayer && displayUrl && onDownloadPreview && (
          <button
            type="button"
            onClick={onDownloadPreview}
            title={
              selectedFilter &&
              selectedFilter.hasPreview &&
              selectedFilter.command !== '_none_' &&
              previewEnabled
                ? 'Apply filter & open full-resolution result in a new tab'
                : 'Open current layer in a new tab'
            }
            aria-label={
              selectedFilter &&
              selectedFilter.hasPreview &&
              selectedFilter.command !== '_none_' &&
              previewEnabled
                ? 'Apply and download result'
                : 'Open current layer'
            }
            className="absolute bottom-3 right-3 z-30 p-2 rounded-lg shadow-md border transition-all backdrop-blur-sm opacity-75 hover:opacity-100 bg-white/85 hover:bg-white text-zinc-700 border-zinc-300/80 dark:bg-zinc-900/85 dark:hover:bg-zinc-800 dark:text-zinc-200 dark:border-zinc-700/80 neutral:bg-neutral-600/85 neutral:hover:bg-neutral-700 neutral:text-neutral-100 neutral:border-neutral-500/70"
          >
            <Download size={15} />
          </button>
        )}
      </div>
    </div>
  );
};
