import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Contrast,
  Download,
  Image as ImageIcon,
  Moon,
  PanelLeft,
  PanelRight,
  Sun,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { ApplyMode, DefaultImage, FilterCategory, GmicFilter, LayerItem, OutputImage, ParamSchema } from './types';
import { CanvasViewport } from './components/CanvasViewport';
import { LogEntry, LogLevel, LogPanel } from './components/LogPanel';
import { FAVES_CAT_KEY, FilterTree } from './components/FilterTree';
import { ParamPanel } from './components/ParamPanel';
import { computePreviewGeometry, PreviewDim, PreviewZoom, RenderedPreviewMeta, stepZoom } from './previewZoom';
import {
  buildFilterQuery,
  decodeFilterParams,
  encodeFilterParams,
  encodeSampleId,
  encodeSampleParam,
  legacySlugify,
  parseFilterQuery,
  slugifyCategory,
} from './urlParams';
import { FaveEntry, loadFaves, saveFaves } from './faves';

type ThemeMode = 'dark' | 'neutral' | 'light';
type LayoutMode = 'params-middle' | 'params-right';

type TreeRow =
  | { key: string; kind: 'faves-cat' }
  | { key: string; kind: 'fave'; fave: FaveEntry; filter: GmicFilter }
  | { key: string; kind: 'cat'; catName: string }
  | { key: string; kind: 'filter'; filter: GmicFilter };

let initSessionPromise: Promise<{ session_id: string }> | null = null;
function getInitialSession(): Promise<{ session_id: string }> {
  if (!initSessionPromise) {
    initSessionPromise = fetch('/api/session', { method: 'POST' }).then((r) => {
      if (!r.ok) {
        initSessionPromise = null;
        throw new Error(`HTTP ${r.status}`);
      }
      return r.json();
    });
  }
  return initSessionPromise;
}

const initialSamplesPromises = new Map<string, Promise<LayerItem[]>>();

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_DIM = 2048;
const MAX_FILES_PER_UPLOAD = 4;
const MAX_LAYERS_PER_SESSION = 4;

const INSTITUTION_LINKS = [
  {
    id: 'greyc',
    name: 'GREYC (UMR 6072)',
    href: 'https://www.greyc.fr/',
    src: '/api/institution-logo/greyc',
  },
  {
    id: 'cnrs',
    name: 'CNRS',
    href: 'https://www.cnrs.fr/',
    src: '/api/institution-logo/cnrs',
  },
  {
    id: 'ensicaen',
    name: 'ENSICAEN',
    href: 'https://www.ensicaen.fr/',
    src: '/api/institution-logo/ensicaen',
  },
  {
    id: 'unicaen',
    name: 'Université de Caen Normandie',
    href: 'https://www.unicaen.fr/',
    src: '/api/institution-logo/unicaen',
  },
] as const;

function readImageDimensions(file: File): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(null);
    };
    img.src = objectUrl;
  });
}

async function extractApiError(res: Response): Promise<string> {
  const raw = await res.text();
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.detail === 'string') return parsed.detail;
  } catch {
    // Not JSON
  }
  return raw || `HTTP ${res.status}`;
}

export default function App() {
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem('gmic_theme');
    if (saved === 'light' || saved === 'dark' || saved === 'neutral') return saved;
    return 'light';
  });

  const [layoutMode, setLayoutMode] = useState<LayoutMode>(() => {
    const saved = localStorage.getItem('gmic_layout_mode');
    return saved === 'params-middle' ? 'params-middle' : 'params-right';
  });

  const [previewMaxDim, setPreviewMaxDim] = useState<PreviewDim>(() => {
    const saved = Number(localStorage.getItem('gmic_preview_max_dim'));
    return saved === 320 || saved === 640 ? saved : 480;
  });

  const [sessionId, setSessionId] = useState<string>('');
  const [categories, setCategories] = useState<FilterCategory[]>([]);
  const [defaultImages, setDefaultImages] = useState<DefaultImage[]>([]);
  const [defaultImagesLoaded, setDefaultImagesLoaded] = useState<boolean>(false);
  const [initialSamplesPending, setInitialSamplesPending] = useState<boolean>(
    () => parseFilterQuery(window.location.search).sampleTokens.length > 0
  );
  const initialSampleTokensRef = useRef<string[]>(
    parseFilterQuery(window.location.search).sampleTokens
  );
  const initialPreviewTriggeredRef = useRef<boolean>(false);
  const [expandedCategories, setExpandedCategories] = useState<Record<string, boolean>>({ [FAVES_CAT_KEY]: true });
  const [search, setSearch] = useState('');
  const [selectedFilter, setSelectedFilter] = useState<GmicFilter | null>(null);
  const [activeFaveId, setActiveFaveId] = useState<string | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [copiedCategoryName, setCopiedCategoryName] = useState<string | null>(null);
  const [previewEnabled, setPreviewEnabled] = useState<boolean>(true);
  const [previewZoom, setPreviewZoom] = useState<PreviewZoom>({ kind: 'default' });
  const [renderedPreviewMeta, setRenderedPreviewMeta] = useState<RenderedPreviewMeta | null>(null);

  const [faves, setFaves] = useState<FaveEntry[]>(() => loadFaves());
  const [renamingFaveId, setRenamingFaveId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState<string>('');

  const [focusedTreeKey, setFocusedTreeKey] = useState<string | null>(null);
  const isMouseOverTreeRef = useRef<boolean>(false);

  const [hoveredTooltip, setHoveredTooltip] = useState<{
    filter: GmicFilter;
    displayName?: string;
    top: number;
    left: number;
  } | null>(null);
  const hoverTimerRef = useRef<number | null>(null);

  const [leftSidebarWidth, setLeftSidebarWidth] = useState<number>(() => {
    const saved = localStorage.getItem('gmic_left_sidebar_width');
    const parsed = saved ? parseInt(saved, 10) : 320;
    return Number.isFinite(parsed) ? Math.max(240, Math.min(560, parsed)) : 320;
  });
  const leftResizeRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const asideRef = useRef<HTMLElement>(null);
  const [layersSectionHeight, setLayersSectionHeight] = useState<number>(() => {
    const saved = localStorage.getItem('gmic_layers_section_height');
    const parsed = saved ? parseInt(saved, 10) : 160;
    return Number.isFinite(parsed) ? Math.max(96, Math.min(480, parsed)) : 160;
  });
  const layersResizeRef = useRef<{
    startY: number;
    startHeight: number;
    currentHeight: number;
  } | null>(null);

  const [paramPanelWidth, setParamPanelWidth] = useState<number>(() => {
    const saved = localStorage.getItem('gmic_param_panel_width');
    const parsed = saved ? parseInt(saved, 10) : 340;
    return Number.isFinite(parsed) ? Math.max(240, Math.min(640, parsed)) : 340;
  });
  const resizeRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const filterTreeRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const prevSearchRef = useRef<string>('');
  const previewNeedsRefreshRef = useRef<boolean>(false);
  const stageSizeRef = useRef<[number, number]>([640, 640]);

  const [layers, setLayers] = useState<LayerItem[]>([]);
  const selectedLayers = useMemo(() => layers.filter((l) => l.selected), [layers]);
  const currentSampleParam = useMemo(
    () => encodeSampleParam(selectedLayers),
    [selectedLayers]
  );
  const selectAllLayersRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (selectAllLayersRef.current) {
      selectAllLayersRef.current.indeterminate =
        selectedLayers.length > 0 && selectedLayers.length < layers.length;
    }
  }, [selectedLayers.length, layers.length]);
  const [paramValues, setParamValues] = useState<Record<number, any>>({});
  const [visibilities, setVisibilities] = useState<Record<number, number>>({});
  const [cropCenter, setCropCenter] = useState<[number, number]>([0.5, 0.5]);

  const [previewOutputs, setPreviewOutputs] = useState<OutputImage[]>([]);
  const [finalJob, setFinalJob] = useState<{ jobId: string; outputs: OutputImage[] } | null>(null);
  const [selectedOutIdx, setSelectedOutIdx] = useState(0);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  const isDebugMode = useMemo(
    () => new URLSearchParams(window.location.search).get('log')?.toLowerCase() === 'true',
    []
  );
  const [userError, setUserError] = useState<string | null>(null);
  const [applyElapsedSec, setApplyElapsedSec] = useState<number>(0);
  const [applyMode, setApplyMode] = useState<ApplyMode>('replace');
  const [isSamplesModalOpen, setIsSamplesModalOpen] = useState<boolean>(false);
  const [selectedSampleIds, setSelectedSampleIds] = useState<string[]>([]);
  const [isLoadingSamples, setIsLoadingSamples] = useState<boolean>(false);
  const [isDownloadingLayers, setIsDownloadingLayers] = useState<boolean>(false);

  const [logs, setLogs] = useState<LogEntry[]>([]);
  const logSeqRef = useRef<number>(1);
  const addLog = useCallback(
    (level: LogLevel, text: string) => {
      if (!isDebugMode) return;
      const trimmed = text.trim();
      if (!trimmed) return;
      const time = new Date().toTimeString().slice(0, 8);
      const entry: LogEntry = { id: logSeqRef.current++, time, level, text: trimmed };
      setLogs((prev) => (prev.length >= 400 ? [...prev.slice(-399), entry] : [...prev, entry]));
    },
    [isDebugMode]
  );

  const abortRef = useRef<AbortController | null>(null);
  const debounceRef = useRef<number | null>(null);
  const wheelDebounceRef = useRef<number | null>(null);
  const pendingServerRefreshRef = useRef<boolean>(false);
  const renderedPreviewMetaRef = useRef<RenderedPreviewMeta | null>(null);
  const previewOutputsCountRef = useRef<number>(0);
  const filterSelectionSeqRef = useRef<number>(0);

  renderedPreviewMetaRef.current = renderedPreviewMeta;
  previewOutputsCountRef.current = previewOutputs.length;

  useEffect(() => {
    const isBusy = isPreviewLoading || isApplying;
    document.body.classList.toggle('gmic-busy', isBusy);
    return () => {
      document.body.classList.remove('gmic-busy');
    };
  }, [isPreviewLoading, isApplying]);

  useEffect(() => {
    if (!isApplying) {
      setApplyElapsedSec(0);
      return;
    }
    const start = Date.now();
    setApplyElapsedSec(0);
    const id = window.setInterval(() => {
      setApplyElapsedSec(Math.floor((Date.now() - start) / 1000));
    }, 500);
    return () => window.clearInterval(id);
  }, [isApplying]);

  const filtersBySlug = useMemo(() => {
    const map = new Map<string, GmicFilter>();
    categories.forEach((c) => c.filters.forEach((f) => map.set(f.slug.toLowerCase(), f)));
    categories.forEach((c) =>
      c.filters.forEach((f) => {
        const legacy = `${legacySlugify(f.category)}/${legacySlugify(f.name)}`;
        if (!map.has(legacy)) map.set(legacy, f);
      })
    );
    return map;
  }, [categories]);

  const scrollToTreeKey = (treeKey: string, behavior: ScrollBehavior = 'smooth', block: ScrollLogicalPosition = 'center') => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const container = filterTreeRef.current;
        if (!container) return;
        const el = container.querySelector(
          `[data-tree-key="${CSS.escape(treeKey)}"]`
        ) as HTMLElement | null;
        if (el) {
          el.scrollIntoView({ block, behavior });
        }
      });
    });
  };

  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove('dark', 'neutral');
    if (theme === 'dark') {
      root.classList.add('dark');
    } else if (theme === 'neutral') {
      root.classList.add('neutral');
    }
    root.style.colorScheme = theme === 'light' ? 'light' : 'dark';
    localStorage.setItem('gmic_theme', theme);
  }, [theme]);

  useEffect(() => {
    localStorage.setItem('gmic_layout_mode', layoutMode);
  }, [layoutMode]);

  useEffect(() => {
    saveFaves(faves);
  }, [faves]);

  useEffect(() => {
    getInitialSession()
      .then((d) => {
        setSessionId(d.session_id);
        addLog('info', `Session initialized (${d.session_id.slice(0, 8)}).`);
      })
      .catch((e) => addLog('error', `Failed to create session: ${e.message}`));

    fetch('/api/default-images')
      .then((r) => r.json())
      .then((d) => setDefaultImages(d.images || []))
      .catch(() => setDefaultImages([]))
      .finally(() => setDefaultImagesLoaded(true));

    fetch('/api/filters')
      .then((r) => r.json())
      .then(async (d) => {
        const cats: FilterCategory[] = d.categories || [];
        setCategories(cats);
        const count = cats.reduce((acc, c) => acc + c.filters.length, 0);
        addLog('info', `Loaded ${count} filters across ${cats.length} categories.`);

        const { filterSlug, encodedParams, categorySlug } = parseFilterQuery(window.location.search);
        const target = filterSlug.toLowerCase();
        const catTarget = categorySlug.toLowerCase();
        if (target) {
          const allFilters = cats.flatMap((c) => c.filters);
          const match =
            allFilters.find((f) => f.slug.toLowerCase() === target) ||
            allFilters.find((f) => f.id.toLowerCase() === target) ||
            allFilters.find((f) => f.command.toLowerCase() === target) ||
            allFilters.find(
              (f) => `${legacySlugify(f.category)}/${legacySlugify(f.name)}` === target
            );
          if (match) {
            const vals = await decodeFilterParams(match, encodedParams);
            const vis: Record<number, number> = {};
            match.widgets.forEach((w) => {
              if (w.kind === 'param') {
                vis[w.index] = w.visibility;
              }
            });
            setParamValues(vals);
            setVisibilities(vis);
            setSelectedFilter(match);
            setSelectedCategory(null);
            setExpandedCategories((prev) => ({ ...prev, [match.category]: true }));
            const tk = `filter:${match.id}`;
            setFocusedTreeKey(tk);
            scrollToTreeKey(tk, 'auto');
          }
        } else if (catTarget) {
          const catMatch = cats.find(
            (c) =>
              slugifyCategory(c.name) === catTarget ||
              legacySlugify(c.name) === catTarget ||
              c.name.toLowerCase() === catTarget ||
              c.filters.some((f) => f.slug.split('/')[0].toLowerCase() === catTarget)
          );
          if (catMatch) {
            setSelectedCategory(catMatch.name);
            setExpandedCategories((prev) => ({ ...prev, [catMatch.name]: true }));
            const ck = `cat:${catMatch.name}`;
            setFocusedTreeKey(ck);
            scrollToTreeKey(ck, 'auto', 'start');
          }
        } else {
          const allFilters = cats.flatMap((c) => c.filters);
          const aboutMatch =
            allFilters.find((f) => f.slug.toLowerCase() === 'about/about_g_mic') ||
            allFilters.find((f) => f.category.toLowerCase() === 'about') ||
            null;
          if (aboutMatch) {
            const vals: Record<number, any> = {};
            const vis: Record<number, number> = {};
            aboutMatch.widgets.forEach((w) => {
              if (w.kind === 'param') {
                vals[w.index] = w.default;
                vis[w.index] = w.visibility;
              }
            });
            setParamValues(vals);
            setVisibilities(vis);
            setSelectedFilter(aboutMatch);
            setSelectedCategory(null);
            setExpandedCategories((prev) => ({ ...prev, [aboutMatch.category]: true }));
            const tk = `filter:${aboutMatch.id}`;
            setFocusedTreeKey(tk);
            scrollToTreeKey(tk, 'auto', 'start');
          }
        }
      });
  }, []);

  useEffect(() => {
    const wasSearching = prevSearchRef.current.trim().length > 0;
    const isNowEmpty = search.trim().length === 0;
    prevSearchRef.current = search;

    if (wasSearching && isNowEmpty && selectedFilter) {
      if (activeFaveId) {
        setExpandedCategories((prev) => ({ ...prev, [FAVES_CAT_KEY]: true }));
        scrollToTreeKey(`fave:${activeFaveId}`, 'smooth');
      } else {
        setExpandedCategories((prev) => ({ ...prev, [selectedFilter.category]: true }));
        scrollToTreeKey(`filter:${selectedFilter.id}`, 'smooth');
      }
    }
  }, [search, selectedFilter, activeFaveId]);

  useEffect(() => {
    if (!sessionId || !defaultImagesLoaded) return;
    const tokens = initialSampleTokensRef.current;
    if (tokens.length === 0) {
      setInitialSamplesPending(false);
      return;
    }

    const matchedFilenames: string[] = [];
    for (const tok of tokens) {
      const match = defaultImages.find((img) => {
        const shortId = encodeSampleId(img.id);
        if (img.id === tok || shortId === tok) return true;
        if (/^\d+$/.test(tok) && /^\d+$/.test(shortId)) {
          return Number(shortId) === Number(tok);
        }
        return false;
      });
      if (match) matchedFilenames.push(match.id);
    }

    if (matchedFilenames.length > MAX_LAYERS_PER_SESSION) {
      matchedFilenames.length = MAX_LAYERS_PER_SESSION;
    }
    if (matchedFilenames.length === 0) {
      initialSampleTokensRef.current = [];
      setInitialSamplesPending(false);
      return;
    }

    let promise = initialSamplesPromises.get(sessionId);
    if (!promise) {
      promise = (async () => {
        const addedAll: LayerItem[] = [];
        for (const filename of matchedFilenames) {
          const res = await fetch(
            `/api/use-default-image/${sessionId}/${encodeURIComponent(filename)}`,
            { method: 'POST' }
          );
          if (!res.ok) continue;
          const data = await res.json();
          const added: LayerItem[] = (data.layers || []).map(
            (l: Omit<LayerItem, 'selected'>) => ({
              ...l,
              selected: true,
              sampleId: filename,
            })
          );
          addedAll.push(...added);
        }
        return addedAll;
      })();
      initialSamplesPromises.set(sessionId, promise);
    }

    let cancelled = false;
    promise
      .then((addedAll) => {
        if (cancelled) return;
        initialSampleTokensRef.current = [];
        if (addedAll.length > 0) {
          addLog('info', `Loaded sample image(s) from URL: ${matchedFilenames.join(', ')}`);
          setLayers((prev) => [...addedAll, ...prev]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setInitialSamplesPending(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [sessionId, defaultImagesLoaded, defaultImages, addLog]);

  useEffect(() => {
    if (!selectedFilter) {
      if (initialSamplesPending) return;
      const url = new URL(window.location.href);
      if (currentSampleParam) {
        url.searchParams.set('sample', currentSampleParam);
      } else {
        url.searchParams.delete('sample');
      }
      window.history.replaceState(null, '', url.toString());
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      encodeFilterParams(selectedFilter, paramValues).then((encoded) => {
        if (cancelled) return;
        const url = new URL(window.location.href);
        url.searchParams.delete('category');
        url.searchParams.set('filter', selectedFilter.slug);
        if (encoded) {
          url.searchParams.set('p', encoded);
        } else {
          url.searchParams.delete('p');
        }
        if (!initialSamplesPending) {
          if (currentSampleParam) {
            url.searchParams.set('sample', currentSampleParam);
          } else {
            url.searchParams.delete('sample');
          }
        }
        window.history.replaceState(null, '', url.toString());
      });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [selectedFilter, paramValues, currentSampleParam, initialSamplesPending]);

  const updateFilterUrl = (
    slug: string | null,
    query?: string,
    categorySlug?: string | null
  ) => {
    const url = new URL(window.location.href);
    if (query) {
      const { filterSlug, encodedParams } = parseFilterQuery(query);
      if (filterSlug) url.searchParams.set('filter', filterSlug);
      if (encodedParams) url.searchParams.set('p', encodedParams);
      else url.searchParams.delete('p');
      url.searchParams.delete('category');
    } else if (slug) {
      url.searchParams.set('filter', slug);
      url.searchParams.delete('p');
      url.searchParams.delete('category');
    } else if (categorySlug) {
      url.searchParams.delete('filter');
      url.searchParams.delete('p');
      url.searchParams.set('category', categorySlug);
    } else {
      url.searchParams.delete('filter');
      url.searchParams.delete('p');
      url.searchParams.delete('category');
    }
    window.history.replaceState(null, '', url.toString());
  };

  const handleCopyCategoryLink = async (catName: string) => {
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('filter');
      url.searchParams.delete('p');
      url.searchParams.set('category', slugifyCategory(catName));
      await navigator.clipboard.writeText(url.toString());
      setCopiedCategoryName(catName);
      window.setTimeout(() => {
        setCopiedCategoryName((cur) => (cur === catName ? null : cur));
      }, 1800);
    } catch {
      // Clipboard blocked
    }
  };

  const clearSelectedFilter = useCallback((categoryName: string | null = null) => {
    filterSelectionSeqRef.current += 1;
    if (debounceRef.current) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    if (wheelDebounceRef.current) {
      window.clearTimeout(wheelDebounceRef.current);
      wheelDebounceRef.current = null;
    }
    pendingServerRefreshRef.current = false;
    abortRef.current?.abort();
    abortRef.current = null;
    setIsPreviewLoading(false);
    setSelectedFilter(null);
    setActiveFaveId(null);
    setSelectedCategory(categoryName);
    setPreviewZoom({ kind: 'default' });
    setParamValues({});
    setVisibilities({});
    setPreviewOutputs([]);
    setRenderedPreviewMeta(null);
    setFinalJob(null);
    setSelectedOutIdx(0);
    previewNeedsRefreshRef.current = false;
    updateFilterUrl(null, undefined, categoryName ? slugifyCategory(categoryName) : null);
  }, []);

  const toggleCategory = useCallback((catName: string) => {
    setExpandedCategories((prev) => ({
      ...prev,
      [catName]: catName === FAVES_CAT_KEY ? prev[catName] === false : !prev[catName],
    }));
  }, []);

  const expandAllCategories = useCallback(() => {
    const next: Record<string, boolean> = { [FAVES_CAT_KEY]: true };
    categories.forEach((c) => {
      next[c.name] = true;
    });
    setExpandedCategories(next);
    if (activeFaveId) {
      scrollToTreeKey(`fave:${activeFaveId}`, 'smooth');
    } else if (selectedFilter) {
      scrollToTreeKey(`filter:${selectedFilter.id}`, 'smooth');
    }
  }, [categories, activeFaveId, selectedFilter]);

  const collapseAllCategories = useCallback(() => {
    setSearch('');
    setExpandedCategories({ [FAVES_CAT_KEY]: false });
  }, []);

  const triggerPreview = useCallback(
    (
      filt: GmicFilter | null,
      vals: Record<number, any>,
      currentLayers: LayerItem[],
      crop: [number, number],
      btnIdx: number | null,
      immediate = false,
      maxDimOverride?: PreviewDim,
      forceRun = false,
      randomized = false,
      zoomOverride?: PreviewZoom
    ) => {
      if (!filt || !sessionId || !filt.hasPreview || currentLayers.length === 0) return;
      const invalidTextParam = filt.widgets.find(
        (w): w is ParamSchema =>
          w.kind === 'param' &&
          w.type === 'text' &&
          /\brun\s*\(/.test(String(vals[w.index] ?? w.default ?? ''))
      );
      if (invalidTextParam) {
        if (debounceRef.current) window.clearTimeout(debounceRef.current);
        if (abortRef.current) {
          abortRef.current.abort();
          abortRef.current = null;
          setIsPreviewLoading(false);
        }
        const msg = `Invalid value for "${invalidTextParam.name}": calls to 'run()' are not allowed.`;
        addLog('warn', `[Preview] ${msg}`);
        if (!isDebugMode) setUserError(msg);
        return;
      }
      setUserError(null);
      if (!previewEnabled && !forceRun) {
        previewNeedsRefreshRef.current = true;
        return;
      }
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
      if (!immediate && abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
        setIsPreviewLoading(false);
      }

      const maxDimToUse = maxDimOverride ?? previewMaxDim;
      const zoomToUse = zoomOverride ?? previewZoom;

      const reqGeom = computePreviewGeometry(
        currentLayers[0].width,
        currentLayers[0].height,
        maxDimToUse,
        filt.zoomFactor,
        crop,
        zoomToUse
      );

      pendingServerRefreshRef.current = true;

      const execute = async () => {
        if (wheelDebounceRef.current) {
          window.clearTimeout(wheelDebounceRef.current);
          wheelDebounceRef.current = null;
        }
        abortRef.current?.abort();
        const ctrl = new AbortController();
        abortRef.current = ctrl;
        setIsPreviewLoading(true);
        previewNeedsRefreshRef.current = false;

        try {
          const res = await fetch('/api/preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: ctrl.signal,
            body: JSON.stringify({
              session_id: sessionId,
              filter_id: filt.id,
              layer_ids: currentLayers.map((l) => l.id),
              source_name: currentLayers[0]?.name ?? null,
              params: vals,
              triggered_button: btnIdx,
              crop_center: crop,
              preview_max_dim: maxDimToUse,
              preview_area_size: stageSizeRef.current,
              preview_zoom_mode:
                filt.previewAccuracy === 0
                  ? 'default'
                  : zoomToUse.kind === 'scale' && zoomToUse.scale >= 1
                  ? filt.zoomFactor === 0
                    ? 'default'
                    : 'scale'
                  : zoomToUse.kind,
              preview_scale:
                filt.previewAccuracy >= 1 &&
                zoomToUse.kind === 'scale' &&
                (zoomToUse.scale < 1 || filt.zoomFactor !== 0)
                  ? Math.min(1, zoomToUse.scale)
                  : null,
              randomized,
              debug: isDebugMode,
            }),
          });
          if (!res.ok) throw new Error(await extractApiError(res));
          const data = await res.json();
          if (abortRef.current !== ctrl) return;
          setUserError(null);
          if (data.log?.command) addLog('cmd', `[Preview] ${data.log.command}`);
          if (data.log?.stdout) addLog('info', data.log.stdout);
          if (data.log?.stderr) addLog('warn', data.log.stderr);
          pendingServerRefreshRef.current = false;
          setPreviewOutputs(data.outputs || []);
          setRenderedPreviewMeta({
            scale: reqGeom.serverScale,
            x0: reqGeom.x0,
            y0: reqGeom.y0,
            x1: reqGeom.x1,
            y1: reqGeom.y1,
          });
          setFinalJob(null);
          if (data.status_updates?.values) {
            setParamValues((prev) => ({ ...prev, ...data.status_updates.values }));
          }
          if (data.status_updates?.visibilities) {
            setVisibilities((prev) => ({ ...prev, ...data.status_updates.visibilities }));
          }
        } catch (e: any) {
          if (e.name !== 'AbortError' && abortRef.current === ctrl) {
            pendingServerRefreshRef.current = false;
            addLog('error', `[Preview] ${e.message}`);
            if (!isDebugMode) setUserError(e.message);
          }
        } finally {
          if (abortRef.current === ctrl) {
            abortRef.current = null;
            setIsPreviewLoading(false);
          }
        }
      };

      if (immediate) {
        execute();
      } else {
        debounceRef.current = window.setTimeout(execute, 150);
      }
    },
    [sessionId, previewEnabled, previewMaxDim, previewZoom, isDebugMode, addLog]
  );

  const handleTogglePreview = useCallback(() => {
    setPreviewEnabled((prev) => {
      const next = !prev;
      if (next && selectedFilter && selectedLayers.length > 0 && (previewNeedsRefreshRef.current || previewOutputs.length === 0)) {
        triggerPreview(selectedFilter, paramValues, selectedLayers, cropCenter, null, true, undefined, true);
      }
      return next;
    });
  }, [selectedFilter, previewOutputs.length, triggerPreview, paramValues, selectedLayers, cropCenter]);

  useEffect(() => {
    if (initialPreviewTriggeredRef.current) return;
    if (!sessionId || !selectedFilter || selectedLayers.length === 0) return;
    initialPreviewTriggeredRef.current = true;
    if (selectedFilter.hasPreview) {
      previewNeedsRefreshRef.current = true;
      triggerPreview(selectedFilter, paramValues, selectedLayers, cropCenter, null, true);
    }
  }, [sessionId, selectedFilter, selectedLayers, paramValues, cropCenter, triggerPreview]);

  const initFilterParams = useCallback(
    (f: GmicFilter) => {
      initialPreviewTriggeredRef.current = true;
      filterSelectionSeqRef.current += 1;
      const vals: Record<number, any> = {};
      const vis: Record<number, number> = {};
      f.widgets.forEach((w) => {
        if (w.kind === 'param') {
          vals[w.index] = w.default;
          vis[w.index] = w.visibility;
        }
      });
      setParamValues(vals);
      setVisibilities(vis);
      const defaultZoom: PreviewZoom = { kind: 'default' };
      if (debounceRef.current) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      if (wheelDebounceRef.current) {
        window.clearTimeout(wheelDebounceRef.current);
        wheelDebounceRef.current = null;
      }
      pendingServerRefreshRef.current = false;
      setRenderedPreviewMeta(null);
      if (!f.hasPreview || !previewEnabled) {
        abortRef.current?.abort();
        abortRef.current = null;
        setIsPreviewLoading(false);
        setPreviewOutputs([]);
      }
      setSelectedFilter(f);
      setActiveFaveId(null);
      setSelectedCategory(null);
      setPreviewZoom(defaultZoom);
      setFocusedTreeKey(`filter:${f.id}`);
      setExpandedCategories((prev) => ({ ...prev, [f.category]: true }));
      setFinalJob(null);
        setSelectedOutIdx(0);
      previewNeedsRefreshRef.current = true;
      updateFilterUrl(f.slug);
      triggerPreview(f, vals, selectedLayers, cropCenter, null, true, previewMaxDim, false, false, defaultZoom);
    },
    [selectedLayers, cropCenter, previewMaxDim, previewEnabled, triggerPreview]
  );

  const handleResetHome = useCallback(() => {
    const allFilters = categories.flatMap((c) => c.filters);
    const aboutFilter =
      allFilters.find((f) => f.slug.toLowerCase() === 'about/about_g_mic') ||
      allFilters.find((f) => f.category.toLowerCase() === 'about') ||
      null;

    setSearch('');
    setUserError(null);
    setRenamingFaveId(null);
    setCropCenter([0.5, 0.5]);

    if (aboutFilter) {
      setExpandedCategories({ [aboutFilter.category]: true });
      initFilterParams(aboutFilter);
      scrollToTreeKey(`filter:${aboutFilter.id}`, 'smooth', 'start');
    } else {
      clearSelectedFilter(null);
      setFocusedTreeKey(null);
      setExpandedCategories({ [FAVES_CAT_KEY]: true });
      if (filterTreeRef.current) {
        filterTreeRef.current.scrollTop = 0;
      }
    }
  }, [categories, initFilterParams, clearSelectedFilter]);

  const selectFave = useCallback(
    async (fave: FaveEntry, baseFilter: GmicFilter) => {
      initialPreviewTriggeredRef.current = true;
      const seq = ++filterSelectionSeqRef.current;
      const { encodedParams } = parseFilterQuery(fave.query);
      const vals = await decodeFilterParams(baseFilter, encodedParams);
      if (seq !== filterSelectionSeqRef.current) return;

      const vis: Record<number, number> = {};
      baseFilter.widgets.forEach((w) => {
        if (w.kind === 'param') {
          vis[w.index] = w.visibility;
        }
      });
      setParamValues(vals);
      setVisibilities(vis);
      const defaultZoom: PreviewZoom = { kind: 'default' };
      if (debounceRef.current) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      if (wheelDebounceRef.current) {
        window.clearTimeout(wheelDebounceRef.current);
        wheelDebounceRef.current = null;
      }
      pendingServerRefreshRef.current = false;
      setRenderedPreviewMeta(null);
      if (!baseFilter.hasPreview || !previewEnabled) {
        abortRef.current?.abort();
        abortRef.current = null;
        setIsPreviewLoading(false);
        setPreviewOutputs([]);
      }
      setSelectedFilter(baseFilter);
      setActiveFaveId(fave.id);
      setSelectedCategory(null);
      setPreviewZoom(defaultZoom);
      setFocusedTreeKey(`fave:${fave.id}`);
      setExpandedCategories((prev) => ({ ...prev, [FAVES_CAT_KEY]: true }));
      setFinalJob(null);
        setSelectedOutIdx(0);
      previewNeedsRefreshRef.current = true;
      updateFilterUrl(baseFilter.slug, fave.query);
      triggerPreview(baseFilter, vals, selectedLayers, cropCenter, null, true, previewMaxDim, false, false, defaultZoom);
    },
    [selectedLayers, cropCenter, previewMaxDim, previewEnabled, triggerPreview]
  );

  const handleAddFave = async () => {
    if (!selectedFilter) return;
    const filterSnap = selectedFilter;
    const valuesSnap = paramValues;
    const query = await buildFilterQuery(filterSnap, valuesSnap);
    const newId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    setFaves((prev) => {
      const existingNames = new Set(prev.map((f) => f.name.toLowerCase()));
      let candidate = filterSnap.name;
      let suffix = 2;
      while (existingNames.has(candidate.toLowerCase())) {
        candidate = `${filterSnap.name} (${suffix})`;
        suffix++;
      }
      return [...prev, { id: newId, name: candidate, query }];
    });
    setSearch('');
    setActiveFaveId(newId);
    setFocusedTreeKey(`fave:${newId}`);
    setExpandedCategories((prev) => ({ ...prev, [FAVES_CAT_KEY]: true }));
    scrollToTreeKey(`fave:${newId}`, 'smooth');
  };

  const handleDeleteFave = (faveId: string) => {
    setFaves((prev) => prev.filter((f) => f.id !== faveId));
    if (activeFaveId === faveId) {
      setActiveFaveId(null);
    }
    if (focusedTreeKey === `fave:${faveId}`) {
      setFocusedTreeKey(null);
    }
  };

  const commitRenameFave = (faveId: string) => {
    const trimmed = renameDraft.trim();
    if (trimmed) {
      setFaves((prev) =>
        prev.map((f) => (f.id === faveId ? { ...f, name: trimmed } : f))
      );
    }
    setRenamingFaveId(null);
  };

  const hasSearch = search.trim().length > 0;

  const matchingFaves = useMemo(() => {
    const q = search.trim().toLowerCase();
    return faves
      .map((fave) => {
        const { filterSlug } = parseFilterQuery(fave.query);
        return { fave, filter: filtersBySlug.get(filterSlug.toLowerCase()) };
      })
      .filter((x): x is { fave: FaveEntry; filter: GmicFilter } => {
        if (!x.filter) return false;
        if (!q) return true;
        return (
          x.fave.name.toLowerCase().includes(q) ||
          x.filter.name.toLowerCase().includes(q) ||
          'faves'.includes(q)
        );
      });
  }, [faves, filtersBySlug, search]);

  const filteredCategories = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return categories;
    return categories
      .map((c) => {
        const catMatches = c.name.toLowerCase().includes(q);
        return {
          ...c,
          filters: catMatches
            ? c.filters
            : c.filters.filter((f) => f.name.toLowerCase().includes(q)),
        };
      })
      .filter((c) => c.filters.length > 0);
  }, [categories, search]);

  // Ordered list of visible tree rows for keyboard navigation (↑ / ↓ / Enter)
  const visibleTreeRows = useMemo(() => {
    const rows: TreeRow[] = [];
    if (matchingFaves.length > 0) {
      rows.push({ key: `cat:${FAVES_CAT_KEY}`, kind: 'faves-cat' });
      if (hasSearch || expandedCategories[FAVES_CAT_KEY] !== false) {
        matchingFaves.forEach(({ fave, filter }) => {
          rows.push({ key: `fave:${fave.id}`, kind: 'fave', fave, filter });
        });
      }
    }
    filteredCategories.forEach((cat) => {
      rows.push({ key: `cat:${cat.name}`, kind: 'cat', catName: cat.name });
      const isExpanded = hasSearch || Boolean(expandedCategories[cat.name]);
      if (isExpanded) {
        cat.filters.forEach((f) => {
          rows.push({ key: `filter:${f.id}`, kind: 'filter', filter: f });
        });
      }
    });
    return rows;
  }, [matchingFaves, filteredCategories, expandedCategories, hasSearch]);

  const handlePreviewZoomChange = useCallback(
    (nextZoom: PreviewZoom) => {
      if (!selectedFilter) return;
      const canZoomAny = selectedFilter.previewAccuracy >= 1;
      const canZoomInOnly =
        selectedFilter.previewAccuracy === 0 && selectedFilter.zoomFactor === 0;
      if (!canZoomAny && !canZoomInOnly) return;

      if (wheelDebounceRef.current) {
        window.clearTimeout(wheelDebounceRef.current);
        wheelDebounceRef.current = null;
      }

      const refW = selectedLayers[0]?.width ?? 640;
      const refH = selectedLayers[0]?.height ?? 480;
      const prevGeom = computePreviewGeometry(
        refW,
        refH,
        previewMaxDim,
        selectedFilter.zoomFactor,
        cropCenter,
        previewZoom
      );
      const nextGeom = computePreviewGeometry(
        refW,
        refH,
        previewMaxDim,
        selectedFilter.zoomFactor,
        cropCenter,
        nextZoom
      );

      if (canZoomInOnly && nextGeom.effectiveScale < 1 - 1e-4) return;

      setPreviewZoom(nextZoom);

      const sameServerScale =
        Math.abs(prevGeom.serverScale - nextGeom.serverScale) < 1e-4 &&
        (!renderedPreviewMeta || Math.abs(renderedPreviewMeta.scale - nextGeom.serverScale) < 1e-4);
      if (sameServerScale && !pendingServerRefreshRef.current && previewOutputs.length > 0 && previewEnabled) {
        return;
      }

      triggerPreview(
        selectedFilter,
        paramValues,
        selectedLayers,
        cropCenter,
        null,
        true,
        undefined,
        false,
        false,
        nextZoom
      );
    },
    [
      selectedFilter,
      selectedLayers,
      previewMaxDim,
      cropCenter,
      previewZoom,
      renderedPreviewMeta,
      previewOutputs.length,
      previewEnabled,
      paramValues,
      triggerPreview,
    ]
  );

  const handleWheelZoomChange = useCallback(
    (nextZoom: PreviewZoom) => {
      if (!selectedFilter) return;
      const canZoomAny = selectedFilter.previewAccuracy >= 1;
      const canZoomInOnly =
        selectedFilter.previewAccuracy === 0 && selectedFilter.zoomFactor === 0;
      if (!canZoomAny && !canZoomInOnly) return;

      const refW = selectedLayers[0]?.width ?? 640;
      const refH = selectedLayers[0]?.height ?? 480;
      const nextGeom = computePreviewGeometry(
        refW,
        refH,
        previewMaxDim,
        selectedFilter.zoomFactor,
        cropCenter,
        nextZoom
      );

      if (canZoomInOnly && nextGeom.effectiveScale < 1 - 1e-4) return;

      // Interrupt any pending or in-flight preview calculation on wheel movement
      if (debounceRef.current) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
        pendingServerRefreshRef.current = true;
      }
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
        setIsPreviewLoading(false);
        pendingServerRefreshRef.current = true;
      }
      if (wheelDebounceRef.current) {
        window.clearTimeout(wheelDebounceRef.current);
        wheelDebounceRef.current = null;
      }

      setPreviewZoom(nextZoom);

      if (!previewEnabled) {
        previewNeedsRefreshRef.current = true;
        return;
      }

      wheelDebounceRef.current = window.setTimeout(() => {
        wheelDebounceRef.current = null;
        const curRendered = renderedPreviewMetaRef.current;
        const needsServerForZoom =
          !curRendered ||
          Math.abs(curRendered.scale - nextGeom.serverScale) >= 1e-4 ||
          previewOutputsCountRef.current === 0;

        if (pendingServerRefreshRef.current || needsServerForZoom) {
          triggerPreview(
            selectedFilter,
            paramValues,
            selectedLayers,
            cropCenter,
            null,
            true,
            undefined,
            false,
            false,
            nextZoom
          );
        }
      }, 250);
    },
    [
      selectedFilter,
      selectedLayers,
      previewMaxDim,
      cropCenter,
      previewEnabled,
      paramValues,
      triggerPreview,
    ]
  );

  // Global keyboard shortcuts + filter tree navigation
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isApplying) return;
      if (isSamplesModalOpen) {
        if (e.key === 'Escape') setIsSamplesModalOpen(false);
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (renamingFaveId !== null) return;

      const target = e.target as HTMLElement | null;
      const isSearchFocused = target === searchInputRef.current;
      const isTreeFocused = Boolean(
        isMouseOverTreeRef.current ||
          (target && filterTreeRef.current?.contains(target))
      );

      // Up/down/left/right arrows & Enter on the tree (when hovered, focused, or from search)
      if (
        (isTreeFocused || isSearchFocused) &&
        (e.key === 'ArrowDown' ||
          e.key === 'ArrowUp' ||
          e.key === 'Enter' ||
          (!isSearchFocused && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')))
      ) {
        if (visibleTreeRows.length === 0) return;
        const currentKey =
          focusedTreeKey ||
          (activeFaveId ? `fave:${activeFaveId}` : selectedFilter ? `filter:${selectedFilter.id}` : null);
        const curIdx = currentKey ? visibleTreeRows.findIndex((r) => r.key === currentKey) : -1;

        if (e.key === 'ArrowDown') {
          e.preventDefault();
          const nextIdx = curIdx < visibleTreeRows.length - 1 ? curIdx + 1 : 0;
          const nextRow = visibleTreeRows[nextIdx];
          setFocusedTreeKey(nextRow.key);
          scrollToTreeKey(nextRow.key, 'auto', 'nearest');
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          const prevIdx = curIdx > 0 ? curIdx - 1 : visibleTreeRows.length - 1;
          const prevRow = visibleTreeRows[prevIdx];
          setFocusedTreeKey(prevRow.key);
          scrollToTreeKey(prevRow.key, 'auto', 'nearest');
          return;
        }
        if (e.key === 'ArrowRight' && curIdx >= 0) {
          const row = visibleTreeRows[curIdx];
          if (row.kind === 'faves-cat' || row.kind === 'cat') {
            e.preventDefault();
            const cName = row.kind === 'faves-cat' ? FAVES_CAT_KEY : row.catName;
            if (!expandedCategories[cName]) {
              setExpandedCategories((prev) => ({ ...prev, [cName]: true }));
            } else if (curIdx + 1 < visibleTreeRows.length) {
              const nextKey = visibleTreeRows[curIdx + 1].key;
              setFocusedTreeKey(nextKey);
              scrollToTreeKey(nextKey, 'auto', 'nearest');
            }
          }
          return;
        }
        if (e.key === 'ArrowLeft' && curIdx >= 0) {
          const row = visibleTreeRows[curIdx];
          if (row.kind === 'faves-cat' || row.kind === 'cat') {
            e.preventDefault();
            const cName = row.kind === 'faves-cat' ? FAVES_CAT_KEY : row.catName;
            setExpandedCategories((prev) => ({ ...prev, [cName]: false }));
          } else if (row.kind === 'fave') {
            e.preventDefault();
            const k = `cat:${FAVES_CAT_KEY}`;
            setFocusedTreeKey(k);
            scrollToTreeKey(k, 'auto', 'nearest');
          } else if (row.kind === 'filter') {
            e.preventDefault();
            const k = `cat:${row.filter.category}`;
            setFocusedTreeKey(k);
            scrollToTreeKey(k, 'auto', 'nearest');
          }
          return;
        }
        if (e.key === 'Enter' && curIdx >= 0) {
          e.preventDefault();
          const row = visibleTreeRows[curIdx];
          if (row.kind === 'faves-cat') {
            clearSelectedFilter(null);
            toggleCategory(FAVES_CAT_KEY);
          } else if (row.kind === 'cat') {
            clearSelectedFilter(row.catName);
            toggleCategory(row.catName);
          } else if (row.kind === 'fave') {
            selectFave(row.fave, row.filter);
          } else if (row.kind === 'filter') {
            initFilterParams(row.filter);
          }
          return;
        }
      }

      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.key === '/' || e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } else if (e.key === 'p' || e.key === 'P') {
        if (selectedFilter) {
          e.preventDefault();
          handleTogglePreview();
        }
      } else if (e.key === '+' || e.key === '=' || e.key === '-') {
        if (
          selectedFilter &&
          selectedFilter.hasPreview &&
          (selectedFilter.previewAccuracy >= 1 || selectedFilter.zoomFactor === 0) &&
          selectedLayers[0] &&
          !finalJob
        ) {
          const geom = computePreviewGeometry(
            selectedLayers[0].width,
            selectedLayers[0].height,
            previewMaxDim,
            selectedFilter.zoomFactor,
            cropCenter,
            previewZoom
          );
          const minScale = selectedFilter.previewAccuracy >= 1 ? geom.fitScale : 1;
          const next = stepZoom(
            geom.effectiveScale,
            e.key === '-' ? 'out' : 'in',
            geom.fitScale,
            minScale
          );
          if (next) {
            e.preventDefault();
            handlePreviewZoomChange(next);
          }
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isApplying,
    isSamplesModalOpen,
    renamingFaveId,
    visibleTreeRows,
    focusedTreeKey,
    activeFaveId,
    selectedFilter,
    expandedCategories,
    selectedLayers,
    finalJob,
    previewMaxDim,
    cropCenter,
    previewZoom,
    clearSelectedFilter,
    handleTogglePreview,
    handlePreviewZoomChange,
    initFilterParams,
    selectFave,
  ]);

  const handlePreviewDimChange = (dim: PreviewDim) => {
    setPreviewMaxDim(dim);
    setRenderedPreviewMeta(null);
    localStorage.setItem('gmic_preview_max_dim', String(dim));
    if (selectedFilter) {
      triggerPreview(selectedFilter, paramValues, selectedLayers, cropCenter, null, true, dim);
    }
  };

  const handleUpload = async (files: FileList | null) => {
    if (!files || !files.length || !sessionId) return;
    setUserError(null);
    const fileList = Array.from(files);
    if (fileList.length > MAX_FILES_PER_UPLOAD) {
      const msg = `Too many files selected at once (max ${MAX_FILES_PER_UPLOAD}).`;
      addLog('error', `[Upload] ${msg}`);
      if (!isDebugMode) setUserError(msg);
      return;
    }
    if (layers.length + fileList.length > MAX_LAYERS_PER_SESSION) {
      const msg = `Session layer limit reached (max ${MAX_LAYERS_PER_SESSION} input layers).`;
      addLog('error', `[Upload] ${msg}`);
      if (!isDebugMode) setUserError(msg);
      return;
    }
    for (const file of fileList) {
      if (file.size > MAX_UPLOAD_BYTES) {
        const msg = `File "${file.name}" exceeds the ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB limit.`;
        addLog('error', `[Upload] ${msg}`);
        if (!isDebugMode) setUserError(msg);
        return;
      }
      const dims = await readImageDimensions(file);
      if (dims && (dims.width > MAX_IMAGE_DIM || dims.height > MAX_IMAGE_DIM)) {
        const msg = `Image "${file.name}" (${dims.width}×${dims.height}) exceeds the ${MAX_IMAGE_DIM}×${MAX_IMAGE_DIM} px limit.`;
        addLog('error', `[Upload] ${msg}`);
        if (!isDebugMode) setUserError(msg);
        return;
      }
    }

    const fd = new FormData();
    fileList.forEach((f) => fd.append('files', f));
    const res = await fetch(`/api/upload/${sessionId}`, { method: 'POST', body: fd });
    if (!res.ok) {
      const err = await extractApiError(res);
      addLog('error', `[Upload] ${err}`);
      if (!isDebugMode) setUserError(err);
      return;
    }
    const data = await res.json();
    const added: LayerItem[] = (data.layers || []).map((l: Omit<LayerItem, 'selected'>) => ({
      ...l,
      selected: true,
    }));
    addLog(
      'info',
      `Uploaded ${added.length} layer(s): ${added.map((l) => `${l.name} (${l.width}×${l.height})`).join(', ')}`
    );
    initialPreviewTriggeredRef.current = true;
    const nextLayers = [...added, ...layers];
    const nextSelected = nextLayers.filter((l) => l.selected);
    setLayers(nextLayers);
    setFinalJob(null);
    setRenderedPreviewMeta(null);
    setSelectedOutIdx(0);
    if (selectedFilter) {
      previewNeedsRefreshRef.current = true;
      triggerPreview(selectedFilter, paramValues, nextSelected, cropCenter, null, true);
    }
  };

  const handleSelectDefaultImages = async (filenames: string[]) => {
    if (!sessionId || filenames.length === 0) return;
    if (layers.length + filenames.length > MAX_LAYERS_PER_SESSION) {
      const msg = `Session layer limit reached (max ${MAX_LAYERS_PER_SESSION} input layers).`;
      addLog('error', `[Sample] ${msg}`);
      if (!isDebugMode) setUserError(msg);
      return;
    }
    setUserError(null);
    setIsLoadingSamples(true);
    try {
      const addedAll: LayerItem[] = [];
      for (const filename of filenames) {
        const res = await fetch(
          `/api/use-default-image/${sessionId}/${encodeURIComponent(filename)}`,
          { method: 'POST' }
        );
        if (!res.ok) {
          const err = await extractApiError(res);
          addLog('error', `[Sample] ${err}`);
          if (!isDebugMode) setUserError(err);
          break;
        }
        const data = await res.json();
        const added: LayerItem[] = (data.layers || []).map(
          (l: Omit<LayerItem, 'selected'>) => ({ ...l, selected: true, sampleId: filename })
        );
        addedAll.push(...added);
      }
      if (addedAll.length > 0) {
        initialPreviewTriggeredRef.current = true;
        addLog('info', `Loaded ${addedAll.length} sample image(s): ${filenames.join(', ')}`);
        const nextLayers = [...addedAll, ...layers];
        const nextSelected = nextLayers.filter((l) => l.selected);
        setLayers(nextLayers);
        setFinalJob(null);
        setRenderedPreviewMeta(null);
        setSelectedOutIdx(0);
        if (selectedFilter) {
          previewNeedsRefreshRef.current = true;
          triggerPreview(selectedFilter, paramValues, nextSelected, cropCenter, null, true);
        }
      }
    } finally {
      setIsLoadingSamples(false);
    }
  };

  const handleSelectDefaultImage = (filename: string) => {
    void handleSelectDefaultImages([filename]);
  };

  const syncPreviewAfterLayerChange = (nextLayers: LayerItem[]) => {
    const nextSelected = nextLayers.filter((l) => l.selected);
    setFinalJob(null);
    setRenderedPreviewMeta(null);
    if (nextSelected.length === 0) {
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
      if (wheelDebounceRef.current) window.clearTimeout(wheelDebounceRef.current);
      pendingServerRefreshRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      setIsPreviewLoading(false);
      setPreviewOutputs([]);
      setSelectedOutIdx(0);
      previewNeedsRefreshRef.current = false;
    } else if (selectedFilter) {
      previewNeedsRefreshRef.current = true;
      triggerPreview(selectedFilter, paramValues, nextSelected, cropCenter, null, true);
    }
  };

  const toggleLayerSelected = (layerId: string) => {
    const next = layers.map((l) =>
      l.id === layerId ? { ...l, selected: !l.selected } : l
    );
    setLayers(next);
    syncPreviewAfterLayerChange(next);
  };

  const toggleAllLayersSelected = () => {
    if (layers.length === 0) return;
    const allSelected = selectedLayers.length === layers.length;
    const next = layers.map((l) => ({ ...l, selected: !allSelected }));
    setLayers(next);
    syncPreviewAfterLayerChange(next);
  };

  const handleDownloadSelectedLayers = async () => {
    if (selectedLayers.length === 0 || isDownloadingLayers) return;

    if (selectedLayers.length === 1) {
      const layer = selectedLayers[0];
      const a = document.createElement('a');
      a.href = layer.url;
      a.download = layer.name.toLowerCase().endsWith('.png') ? layer.name : `${layer.name}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }

    if (!sessionId) return;
    setIsDownloadingLayers(true);
    setUserError(null);
    try {
      const res = await fetch('/api/download-layers-zip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: sessionId,
          layers: selectedLayers.map((l) => ({ id: l.id, name: l.name })),
        }),
      });
      if (!res.ok) throw new Error(await extractApiError(res));
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = 'gmic_layers.zip';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    } catch (e: any) {
      addLog('error', `[Download Layers] ${e.message}`);
      if (!isDebugMode) setUserError(e.message);
    } finally {
      setIsDownloadingLayers(false);
    }
  };

  const handleRemoveLayer = (idx: number) => {
    const removed = layers[idx];
    if (removed && sessionId) {
      fetch(`/api/layer/${sessionId}/${removed.id}`, { method: 'DELETE' }).catch(() => {});
    }
    const next = layers.filter((_, i) => i !== idx);
    setLayers(next);
    if (next.length === 0) {
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
      if (wheelDebounceRef.current) {
        window.clearTimeout(wheelDebounceRef.current);
        wheelDebounceRef.current = null;
      }
      abortRef.current?.abort();
      abortRef.current = null;
      setIsPreviewLoading(false);
      setIsApplying(false);
      setPreviewZoom({ kind: 'default' });
      setPreviewOutputs([]);
      setRenderedPreviewMeta(null);
      pendingServerRefreshRef.current = false;
      setFinalJob(null);
      setSelectedOutIdx(0);
      setCropCenter([0.5, 0.5]);
      previewNeedsRefreshRef.current = Boolean(selectedFilter);
    } else {
      syncPreviewAfterLayerChange(next);
    }
  };

  const handleRemoveSelectedLayers = () => {
    if (selectedLayers.length === 0) return;
    if (sessionId) {
      selectedLayers.forEach((l) => {
        fetch(`/api/layer/${sessionId}/${l.id}`, { method: 'DELETE' }).catch(() => {});
      });
    }
    const next = layers.filter((l) => !l.selected);
    setLayers(next);
    if (next.length === 0) {
      if (debounceRef.current) window.clearTimeout(debounceRef.current);
      if (wheelDebounceRef.current) {
        window.clearTimeout(wheelDebounceRef.current);
        wheelDebounceRef.current = null;
      }
      abortRef.current?.abort();
      abortRef.current = null;
      setIsPreviewLoading(false);
      setIsApplying(false);
      setPreviewZoom({ kind: 'default' });
      setPreviewOutputs([]);
      setRenderedPreviewMeta(null);
      pendingServerRefreshRef.current = false;
      setFinalJob(null);
      setSelectedOutIdx(0);
      setCropCenter([0.5, 0.5]);
      previewNeedsRefreshRef.current = Boolean(selectedFilter);
    } else {
      syncPreviewAfterLayerChange(next);
    }
  };

  const moveLayer = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= layers.length) return;
    const next = [...layers];
    [next[idx], next[target]] = [next[target], next[idx]];
    setLayers(next);
    syncPreviewAfterLayerChange(next);
  };

  const handleApplyFull = async (mode: ApplyMode) => {
    if (!selectedFilter || !sessionId || selectedLayers.length === 0) return;
    setApplyMode(mode);
    setIsApplying(true);
    setUserError(null);
    addLog(
      'info',
      `[Apply:${mode}] Rendering "${selectedFilter.name}" at full resolution...`
    );
    try {
      const res = await fetch('/api/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session_id: sessionId,
          filter_id: selectedFilter.id,
          layer_ids: selectedLayers.map((l) => l.id),
          source_name: selectedLayers[0]?.name ?? null,
          params: paramValues,
          preview_area_size: stageSizeRef.current,
          debug: isDebugMode,
          apply_as_new_layer: mode === 'new_layer',
          apply_mode: mode,
        }),
      });
      if (!res.ok) throw new Error(await extractApiError(res));
      const data = await res.json();
      if (data.log?.command) addLog('cmd', `[Apply] ${data.log.command}`);
      if (data.log?.stdout) addLog('info', data.log.stdout);
      if (data.log?.stderr) addLog('warn', data.log.stderr);
      const outs: OutputImage[] = data.outputs || [];
      addLog('info', `[Apply] Done (${outs.length} output layer(s)).`);

      let nextParamValues = paramValues;
      if (data.status_updates?.values) {
        nextParamValues = { ...paramValues, ...data.status_updates.values };
        setParamValues(nextParamValues);
      }
      if (data.status_updates?.visibilities) {
        setVisibilities((prev) => ({ ...prev, ...data.status_updates.visibilities }));
      }

      if (mode === 'download') {
        if (outs.length > 0) {
          const isArchive = outs.length > 1;
          const targetUrl = isArchive
            ? `/api/download-zip/${sessionId}/${data.job_id}`
            : outs[0].url;
          window.open(targetUrl, '_blank', 'noopener,noreferrer');
        }
        return;
      }

      const createdLayers: LayerItem[] = (data.layers || []).map(
        (l: Omit<LayerItem, 'selected'>) => ({ ...l, selected: true })
      );

      let nextLayers = layers;
      if (createdLayers.length > 0) {
        if (mode === 'new_layer') {
          nextLayers = [...createdLayers, ...layers];
        } else {
          const firstSelIdx = layers.findIndex((l) => l.selected);
          if (firstSelIdx === -1) {
            nextLayers = createdLayers;
          } else {
            const before = layers.slice(0, firstSelIdx).filter((l) => !l.selected);
            const after = layers.slice(firstSelIdx + 1).filter((l) => !l.selected);
            nextLayers = [...before, ...createdLayers, ...after];
          }
        }
        setLayers(nextLayers);
        setCropCenter([0.5, 0.5]);
      }

      const nextSelected = nextLayers.filter((l) => l.selected);
      setPreviewOutputs([]);
      setSelectedOutIdx(0);
      setFinalJob(null);

      if (createdLayers.length > 0 && nextSelected.length > 0) {
        previewNeedsRefreshRef.current = true;
        triggerPreview(
          selectedFilter,
          nextParamValues,
          nextSelected,
          [0.5, 0.5],
          null,
          true
        );
      }
    } catch (e: any) {
      addLog('error', `[Apply] ${e.message}`);
      if (!isDebugMode) setUserError(e.message);
    } finally {
      setIsApplying(false);
    }
  };

  // Resizer Left Sidebar
  const handleLeftResizePointerDown = (e: React.PointerEvent) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    leftResizeRef.current = { startX: e.clientX, startWidth: leftSidebarWidth };
  };

  const handleLeftResizePointerMove = (e: React.PointerEvent) => {
    if (!leftResizeRef.current) return;
    const nextW = Math.max(
      240,
      Math.min(560, leftResizeRef.current.startWidth + (e.clientX - leftResizeRef.current.startX))
    );
    setLeftSidebarWidth(nextW);
  };

  const handleLeftResizePointerUp = (e: React.PointerEvent) => {
    if (!leftResizeRef.current) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    leftResizeRef.current = null;
    localStorage.setItem('gmic_left_sidebar_width', String(leftSidebarWidth));
  };

  // Resizer between Input Layers and Filters
  const handleLayersResizePointerDown = (e: React.PointerEvent) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    layersResizeRef.current = {
      startY: e.clientY,
      startHeight: layersSectionHeight,
      currentHeight: layersSectionHeight,
    };
  };

  const handleLayersResizePointerMove = (e: React.PointerEvent) => {
    if (!layersResizeRef.current) return;
    const asideH = asideRef.current?.clientHeight ?? 600;
    const maxH = Math.max(160, asideH - 220);
    const nextH = Math.max(
      96,
      Math.min(maxH, layersResizeRef.current.startHeight + (e.clientY - layersResizeRef.current.startY))
    );
    layersResizeRef.current.currentHeight = nextH;
    setLayersSectionHeight(nextH);
  };

  const handleLayersResizePointerUp = (e: React.PointerEvent) => {
    if (!layersResizeRef.current) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const finalH = layersResizeRef.current.currentHeight;
    layersResizeRef.current = null;
    localStorage.setItem('gmic_layers_section_height', String(finalH));
  };

  // Resizer Parameter Panel
  const handleResizePointerDown = (e: React.PointerEvent) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    resizeRef.current = { startX: e.clientX, startWidth: paramPanelWidth };
  };

  const handleResizePointerMove = (e: React.PointerEvent) => {
    if (!resizeRef.current) return;
    const delta = e.clientX - resizeRef.current.startX;
    const signedDelta = layoutMode === 'params-right' ? -delta : delta;
    const nextW = Math.max(240, Math.min(640, resizeRef.current.startWidth + signedDelta));
    setParamPanelWidth(nextW);
  };

  const handleResizePointerUp = (e: React.PointerEvent) => {
    if (!resizeRef.current) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    resizeRef.current = null;
    localStorage.setItem('gmic_param_panel_width', String(paramPanelWidth));
  };

  const handleFilterMouseEnter = useCallback((f: GmicFilter, el: HTMLElement, displayName?: string) => {
    if (hoverTimerRef.current) window.clearTimeout(hoverTimerRef.current);
    if (!f.thumbnail || !f.hasPreview || f.previewCommand === '_none_') {
      setHoveredTooltip(null);
      return;
    }
    const rect = el.getBoundingClientRect();
    hoverTimerRef.current = window.setTimeout(() => {
      const top = Math.min(window.innerHeight - 280, Math.max(12, rect.top - 24));
      const left = rect.right + 12;
      setHoveredTooltip({ filter: f, displayName, top, left });
    }, 300);
  }, []);

  const handleFilterMouseLeave = useCallback(() => {
    if (hoverTimerRef.current) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setHoveredTooltip(null);
  }, []);

  const handleSelectFavesHeader = useCallback(() => {
    setFocusedTreeKey(`cat:${FAVES_CAT_KEY}`);
    clearSelectedFilter(null);
    toggleCategory(FAVES_CAT_KEY);
  }, [clearSelectedFilter, toggleCategory]);

  const handleSelectCategoryItem = useCallback((catName: string) => {
    setFocusedTreeKey(`cat:${catName}`);
    clearSelectedFilter(catName);
    toggleCategory(catName);
  }, [clearSelectedFilter, toggleCategory]);

  const handleCopyCategoryLinkCb = useCallback((catName: string) => {
    void handleCopyCategoryLink(catName);
  }, []);

  const handleStartRenameFave = useCallback((faveId: string, name: string) => {
    setRenamingFaveId(faveId);
    setRenameDraft(name);
  }, []);

  const handleCancelRenameFave = useCallback(() => {
    setRenamingFaveId(null);
  }, []);

  const handleCommitRenameFaveCb = useCallback((faveId: string) => {
    commitRenameFave(faveId);
  }, [renameDraft]);

  const handleDeleteFaveCb = useCallback((faveId: string) => {
    handleDeleteFave(faveId);
  }, [activeFaveId, focusedTreeKey]);

  const totalFilterCount = useMemo(
    () => categories.reduce((acc, c) => acc + c.filters.length, 0),
    [categories]
  );

  const matchingFilterCount = useMemo(
    () => filteredCategories.reduce((acc, c) => acc + c.filters.length, 0),
    [filteredCategories]
  );


  const activeFave = useMemo(
    () => (activeFaveId ? faves.find((f) => f.id === activeFaveId) ?? null : null),
    [faves, activeFaveId]
  );
  const activeOutputs = finalJob ? finalJob.outputs : previewOutputs;
  const activePoints = useMemo(() => {
    if (!selectedFilter) return [];
    return selectedFilter.widgets
      .filter((w): w is ParamSchema => w.kind === 'param' && w.type === 'point')
      .map((schema) => ({
        schema,
        value: paramValues[schema.index] ?? schema.default,
        visibility: visibilities[schema.index] ?? schema.visibility,
      }));
  }, [selectedFilter, paramValues, visibilities]);

  const headerBtnClass =
    'p-1.5 rounded-md border bg-zinc-100 hover:bg-zinc-200 text-zinc-700 border-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 dark:text-zinc-300 dark:border-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 neutral:text-neutral-100 neutral:border-neutral-500/60';

  return (
    <div className="h-screen w-screen flex flex-col bg-zinc-100 dark:bg-zinc-950 neutral:bg-neutral-700 text-zinc-900 dark:text-zinc-100 neutral:text-neutral-100">
      <header className="px-4 py-1 min-h-[64px] grid grid-cols-[1fr_auto_1fr] items-end bg-white dark:bg-zinc-900 neutral:bg-neutral-600 border-b border-zinc-200 dark:border-zinc-800 neutral:border-neutral-700 shrink-0 gap-3">
        <div className="justify-self-start self-end flex items-end gap-3 min-w-0 bg-zinc-100/90 dark:bg-zinc-100 neutral:bg-zinc-100 border border-zinc-200 dark:border-zinc-300 neutral:border-neutral-400 px-2.5 py-0.5 rounded-md shadow-sm">
          {INSTITUTION_LINKS.map((inst) => (
            <a
              key={inst.id}
              href={inst.href}
              target="_blank"
              rel="noopener noreferrer"
              title={inst.name}
              aria-label={inst.name}
              className="opacity-90 hover:opacity-100 transition-opacity shrink-0 flex items-end"
            >
              <img
                src={inst.src}
                alt={inst.name}
                onError={(e) => {
                  const link = e.currentTarget.parentElement;
                  if (link) link.style.display = 'none';
                }}
                className="h-7 w-auto object-contain select-none"
              />
            </a>
          ))}
        </div>

        <button
          type="button"
          onClick={handleResetHome}
          title="G'MIC Studio — Home (About G'MIC)"
          aria-label="G'MIC Studio Home"
          className="justify-self-center self-end flex items-end cursor-pointer hover:opacity-90 transition-opacity focus:outline-none"
        >
          <img
            src="/api/logo-gmic-studio"
            alt="G'MIC Studio"
            onError={(e) => {
              const btn = e.currentTarget.parentElement;
              if (btn) btn.style.display = 'none';
            }}
            className="h-16 w-auto object-contain select-none"
          />
        </button>

        <div className="justify-self-end self-end flex items-center gap-2.5 shrink-0">
          <div className="flex items-center gap-2.5">
            <button
              onClick={() =>
                setLayoutMode((m) => (m === 'params-middle' ? 'params-right' : 'params-middle'))
              }
              title={
                layoutMode === 'params-middle'
                  ? 'Layout: Parameters in center (click to put Preview in center, Parameters on right)'
                  : 'Layout: Preview in center (click to put Parameters in center, Preview on right)'
              }
              className={headerBtnClass}
            >
              {layoutMode === 'params-middle' ? <PanelRight size={15} /> : <PanelLeft size={15} />}
            </button>

            <button
              onClick={() =>
                setTheme((t) => (t === 'dark' ? 'neutral' : t === 'neutral' ? 'light' : 'dark'))
              }
              title={
                theme === 'dark'
                  ? 'Theme: Dark (click to switch to Neutral)'
                  : theme === 'neutral'
                  ? 'Theme: Neutral (click to switch to Light)'
                  : 'Theme: Light (click to switch to Dark)'
              }
              className={headerBtnClass}
            >
              {theme === 'dark' ? (
                <Moon size={15} />
              ) : theme === 'neutral' ? (
                <Contrast size={15} />
              ) : (
                <Sun size={15} />
              )}
            </button>
          </div>
        </div>
      </header>

      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* Left Sidebar: Input Layers + Filter Tree (order-1) */}
        <aside
          ref={asideRef}
          style={{ width: `${leftSidebarWidth}px` }}
          className="order-1 shrink-0 flex flex-col min-h-0 bg-zinc-100 dark:bg-zinc-950 neutral:bg-neutral-700 border-r border-zinc-200 dark:border-zinc-800 neutral:border-neutral-700"
        >
          {/* Input Layers section */}
          <div
            style={{ height: `${layersSectionHeight}px` }}
            className="shrink-0 min-h-0 flex flex-col bg-white dark:bg-zinc-900 neutral:bg-neutral-600 border-b border-zinc-200 dark:border-zinc-800 neutral:border-neutral-700"
          >
            <div className="px-3 pt-3 pb-2 flex items-center justify-between gap-2 shrink-0">
              <label
                className="flex items-center gap-2 min-w-0 cursor-pointer"
                title={
                  layers.length === 0
                    ? 'No layers loaded'
                    : selectedLayers.length === layers.length
                    ? 'Deselect all layers'
                    : 'Select all layers'
                }
              >
                <input
                  ref={selectAllLayersRef}
                  type="checkbox"
                  disabled={layers.length === 0}
                  checked={layers.length > 0 && selectedLayers.length === layers.length}
                  onChange={toggleAllLayersSelected}
                  className="w-3.5 h-3.5 shrink-0 accent-sky-500 dark:accent-blue-600 neutral:accent-sky-400 cursor-pointer disabled:opacity-40 disabled:cursor-default"
                />
                <span className="text-[13px] font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400 neutral:text-neutral-300 truncate">
                  Input Layers (
                  {layers.length > 0 && selectedLayers.length !== layers.length
                    ? `${selectedLayers.length}/${layers.length}`
                    : layers.length}
                  )
                </span>
              </label>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={handleRemoveSelectedLayers}
                  disabled={selectedLayers.length === 0}
                  title={
                    layers.length === 0
                      ? 'No layers to remove'
                      : selectedLayers.length === 0
                      ? 'Select at least one layer to remove'
                      : selectedLayers.length === 1
                      ? 'Remove selected layer'
                      : `Remove ${selectedLayers.length} selected layers`
                  }
                  aria-label="Remove selected layers"
                  className="p-1.5 rounded bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 text-zinc-700 dark:text-zinc-200 neutral:text-neutral-100 hover:text-red-500 dark:hover:text-red-400 neutral:hover:text-red-400 disabled:opacity-40 disabled:pointer-events-none cursor-pointer"
                >
                  <Trash2 size={14} />
                </button>
                {defaultImages.length > 0 && (
                  <button
                    type="button"
                    disabled={layers.length >= MAX_LAYERS_PER_SESSION}
                    onClick={() => {
                      setSelectedSampleIds([]);
                      setIsSamplesModalOpen(true);
                    }}
                    title={
                      layers.length >= MAX_LAYERS_PER_SESSION
                        ? `Maximum ${MAX_LAYERS_PER_SESSION} input layers reached`
                        : 'Add one or more sample images as layers'
                    }
                    className="flex items-center gap-1 px-2 py-1 rounded bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 text-[13px] cursor-pointer disabled:opacity-40 disabled:pointer-events-none"
                  >
                    <ImageIcon size={12} /> Samples
                  </button>
                )}
                <label
                  title={
                    layers.length >= MAX_LAYERS_PER_SESSION
                      ? `Maximum ${MAX_LAYERS_PER_SESSION} input layers reached`
                      : 'Upload one or more image files as new layers'
                  }
                  className={`flex items-center gap-1 px-2 py-1 rounded bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 text-[13px] ${
                    layers.length >= MAX_LAYERS_PER_SESSION
                      ? 'opacity-40 pointer-events-none'
                      : 'cursor-pointer'
                  }`}
                >
                  <Upload size={12} /> Add
                  <input
                    type="file"
                    multiple
                    accept="image/*"
                    disabled={layers.length >= MAX_LAYERS_PER_SESSION}
                    className="hidden"
                    onChange={(e) => {
                      handleUpload(e.target.files);
                      e.currentTarget.value = '';
                    }}
                  />
                </label>
                <button
                  type="button"
                  onClick={handleDownloadSelectedLayers}
                  disabled={selectedLayers.length === 0 || isDownloadingLayers}
                  title={
                    layers.length === 0
                      ? 'No layers to download'
                      : selectedLayers.length === 0
                      ? 'Select at least one layer to download'
                      : selectedLayers.length === 1
                      ? `Download "${selectedLayers[0].name}"`
                      : `Download ${selectedLayers.length} selected layers (.zip)`
                  }
                  aria-label="Download selected layers"
                  className="p-1.5 rounded bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 text-zinc-700 dark:text-zinc-200 neutral:text-neutral-100 disabled:opacity-40 disabled:pointer-events-none cursor-pointer"
                >
                  <Download size={14} />
                </button>
              </div>
            </div>
            <div className="px-3 pb-3 space-y-2 flex-1 min-h-0 overflow-y-auto">
              {layers.length === 0 ? (
                <div className="text-xs text-zinc-400 dark:text-zinc-500 neutral:text-neutral-300 italic py-1">
                  No input layers loaded.
                </div>
              ) : (
                layers.map((l, idx) => (
                  <div
                    key={l.id}
                    className="flex items-center gap-2 p-1.5 rounded bg-zinc-100 dark:bg-zinc-800/70 neutral:bg-neutral-700/80 text-[13px]"
                  >
                    <input
                      type="checkbox"
                      checked={l.selected}
                      onChange={() => toggleLayerSelected(l.id)}
                      title={
                        l.selected
                          ? 'Exclude layer from filter input'
                          : 'Include layer in filter input'
                      }
                      className="w-3.5 h-3.5 shrink-0 accent-sky-500 dark:accent-blue-600 neutral:accent-sky-400 cursor-pointer"
                    />
                    <img
                      src={l.url}
                      alt=""
                      className={`w-8 h-8 object-cover rounded bg-zinc-200 dark:bg-zinc-950 neutral:bg-neutral-700 shrink-0 transition-opacity ${
                        l.selected ? '' : 'opacity-45'
                      }`}
                    />
                    <div className={`flex-1 min-w-0 transition-opacity ${l.selected ? '' : 'opacity-50'}`}>
                      <div className="truncate font-medium">
                        [{idx}] {l.name}
                      </div>
                      <div className="text-xs text-zinc-500 dark:text-zinc-400 neutral:text-neutral-300">
                        {l.width}×{l.height} {idx === 0 ? '(Top)' : ''}
                      </div>
                    </div>
                    <div className="flex items-center gap-0.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => moveLayer(idx, -1)}
                        title="Move layer up"
                        className="p-1 hover:text-sky-600 dark:hover:text-blue-400 neutral:hover:text-sky-300"
                      >
                        <ArrowUp size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveLayer(idx, 1)}
                        title="Move layer down"
                        className="p-1 hover:text-sky-600 dark:hover:text-blue-400 neutral:hover:text-sky-300"
                      >
                        <ArrowDown size={12} />
                      </button>
                      <a
                        href={l.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={`Open "${l.name}" in a new tab`}
                        aria-label={`Download ${l.name}`}
                        className="p-1 hover:text-sky-600 dark:hover:text-blue-400 neutral:hover:text-sky-300"
                      >
                        <Download size={12} />
                      </a>
                      <button
                        type="button"
                        onClick={() => handleRemoveLayer(idx)}
                        title="Remove layer"
                        className="p-1 hover:text-red-500"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Draggable horizontal splitter separating Input Layers and Filters */}
          <div
            title="Drag to resize Input Layers / Filters"
            onPointerDown={handleLayersResizePointerDown}
            onPointerMove={handleLayersResizePointerMove}
            onPointerUp={handleLayersResizePointerUp}
            onPointerCancel={handleLayersResizePointerUp}
            className="h-3 shrink-0 bg-zinc-100 dark:bg-zinc-950 neutral:bg-neutral-700 hover:bg-sky-400/25 dark:hover:bg-blue-600/25 neutral:hover:bg-sky-400/25 active:bg-sky-500/35 dark:active:bg-blue-600/35 cursor-row-resize flex items-center justify-center transition-colors group"
          >
            <div className="w-10 h-1 rounded-full bg-zinc-300 dark:bg-zinc-700 neutral:bg-neutral-500 group-hover:bg-sky-500 dark:group-hover:bg-blue-400 neutral:group-hover:bg-sky-300 transition-colors" />
          </div>

          {/* Filters section */}
          <FilterTree
            search={search}
            onSearchChange={setSearch}
            hasSearch={hasSearch}
            totalFilterCount={totalFilterCount}
            matchingFilterCount={matchingFilterCount}
            matchingFaves={matchingFaves}
            filteredCategories={filteredCategories}
            expandedCategories={expandedCategories}
            selectedFilterId={selectedFilter?.id ?? null}
            activeFaveId={activeFaveId}
            selectedCategory={selectedCategory}
            focusedTreeKey={focusedTreeKey}
            copiedCategoryName={copiedCategoryName}
            renamingFaveId={renamingFaveId}
            renameDraft={renameDraft}
            onRenameDraftChange={setRenameDraft}
            onCommitRenameFave={handleCommitRenameFaveCb}
            onCancelRenameFave={handleCancelRenameFave}
            onStartRenameFave={handleStartRenameFave}
            onSelectFilter={initFilterParams}
            onSelectFave={selectFave}
            onDeleteFave={handleDeleteFaveCb}
            onSelectFavesHeader={handleSelectFavesHeader}
            onSelectCategory={handleSelectCategoryItem}
            onCopyCategoryLink={handleCopyCategoryLinkCb}
            onExpandAll={expandAllCategories}
            onCollapseAll={collapseAllCategories}
            onFilterMouseEnter={handleFilterMouseEnter}
            onFilterMouseLeave={handleFilterMouseLeave}
            searchInputRef={searchInputRef}
            filterTreeRef={filterTreeRef}
            isMouseOverTreeRef={isMouseOverTreeRef}
          />
        </aside>

        {/* Left Sidebar Resizer (order-2) */}
        <div
          title="Drag to resize filter sidebar"
          onPointerDown={handleLeftResizePointerDown}
          onPointerMove={handleLeftResizePointerMove}
          onPointerUp={handleLeftResizePointerUp}
          className="order-2 w-1.5 shrink-0 bg-zinc-200 dark:bg-zinc-900 neutral:bg-neutral-700 hover:bg-sky-400/80 dark:hover:bg-blue-600/80 neutral:hover:bg-sky-500/80 active:bg-sky-500 dark:active:bg-blue-600 cursor-col-resize flex items-center justify-center transition-colors border-r border-zinc-300 dark:border-zinc-800 neutral:border-neutral-700"
        >
          <div className="w-0.5 h-8 rounded-full bg-zinc-400 dark:bg-zinc-600 neutral:bg-neutral-500" />
        </div>

        {/* Filter Parameters Panel + Resizer (order-3/4 in params-middle, order-5/4 in params-right) */}
        {selectedFilter && (
          <>
            <ParamPanel
              key={selectedFilter.id}
              filter={selectedFilter}
              activeFaveName={activeFave?.name ?? null}
              width={paramPanelWidth}
              side={layoutMode === 'params-right' ? 'right' : 'middle'}
              values={paramValues}
              visibilities={visibilities}
              onChange={(idx, val, responsivity) => {
                const next = { ...paramValues, [idx]: val };
                setParamValues(next);
                if (responsivity !== 0) {
                  triggerPreview(selectedFilter, next, selectedLayers, cropCenter, null);
                }
              }}
              onButtonClick={(idx) =>
                triggerPreview(selectedFilter, paramValues, selectedLayers, cropCenter, idx, true)
              }
              onAddFave={handleAddFave}
              onReset={() => initFilterParams(selectedFilter)}
              onRandomize={() => {
                const next = { ...paramValues };
                selectedFilter.widgets.forEach((w) => {
                  if (w.kind !== 'param' || !w.randomizable) return;
                  if (w.type === 'int') next[w.index] = Math.floor(Math.random() * (w.max! - w.min! + 1)) + w.min!;
                  if (w.type === 'float') next[w.index] = Number((Math.random() * (w.max! - w.min!) + w.min!).toFixed(2));
                  if (w.type === 'bool') next[w.index] = Math.random() > 0.5;
                  if (w.type === 'choice' && w.items) next[w.index] = Math.floor(Math.random() * w.items.length);
                });
                setParamValues(next);
                triggerPreview(selectedFilter, next, selectedLayers, cropCenter, null, true, undefined, false, true);
              }}
              onApply={(mode) => handleApplyFull(mode)}
              isApplying={isApplying}
              hasImage={selectedLayers.length > 0}
              hasLoadedLayers={layers.length > 0}
            />

            <div
              title="Drag to resize parameter panel"
              onPointerDown={handleResizePointerDown}
              onPointerMove={handleResizePointerMove}
              onPointerUp={handleResizePointerUp}
              className={`order-4 w-1.5 shrink-0 bg-zinc-200 dark:bg-zinc-900 neutral:bg-neutral-700 hover:bg-sky-400/80 dark:hover:bg-blue-600/80 neutral:hover:bg-sky-500/80 active:bg-sky-500 dark:active:bg-blue-600 cursor-col-resize flex items-center justify-center transition-colors border-zinc-300 dark:border-zinc-800 neutral:border-neutral-700 ${
                layoutMode === 'params-right' ? 'border-l' : 'border-r'
              }`}
            >
              <div className="w-0.5 h-8 rounded-full bg-zinc-400 dark:bg-zinc-600 neutral:bg-neutral-500" />
            </div>
          </>
        )}

        {/* Preview / Result Canvas + Log Widget (order-5 in params-middle, order-3 in params-right) */}
        <div
          className={`flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden ${
            layoutMode === 'params-right' ? 'order-3' : 'order-5'
          }`}
        >
          <CanvasViewport
            orderClass=""
            onStageResize={(sz) => {
              stageSizeRef.current = sz;
            }}
            onDownloadPreview={() => {
              if (isApplying) return;
              const currentLayer = selectedLayers[0];
              if (!currentLayer) return;
              if (
                selectedFilter &&
                selectedFilter.hasPreview &&
                selectedFilter.command !== '_none_' &&
                previewEnabled
              ) {
                void handleApplyFull('download');
              } else {
                window.open(currentLayer.url, '_blank', 'noopener,noreferrer');
              }
            }}
            activeInputLayer={selectedLayers[0] || null}
            hasLoadedLayers={layers.length > 0}
            selectedFilter={selectedFilter}
            defaultImages={defaultImages}
            onSelectDefaultImage={handleSelectDefaultImage}
            outputs={activeOutputs}
            selectedOutIdx={selectedOutIdx}
            onSelectOutIdx={setSelectedOutIdx}
            points={activePoints}
            onPointChange={(idx, x, y) => {
              const next = { ...paramValues, [idx]: { ...paramValues[idx], x, y, enabled: true } };
              setParamValues(next);
              triggerPreview(selectedFilter, next, selectedLayers, cropCenter, null);
            }}
            onUploadFiles={handleUpload}
            previewEnabled={previewEnabled}
            onTogglePreview={handleTogglePreview}
            isPreviewLoading={isPreviewLoading}
            previewZoom={previewZoom}
            onPreviewZoomChange={handlePreviewZoomChange}
            onWheelZoomChange={handleWheelZoomChange}
            renderedPreviewMeta={renderedPreviewMeta}
            paramsSide={layoutMode === 'params-right' ? 'right' : 'left'}
            isShowingFullResult={Boolean(finalJob)}
            previewMaxDim={previewMaxDim}
            onPreviewMaxDimChange={handlePreviewDimChange}
            cropCenter={cropCenter}
            onCropCenterChange={(c) => {
              setCropCenter(c);
              triggerPreview(selectedFilter, paramValues, selectedLayers, c, null, true);
            }}
          />
          {!isDebugMode && userError && (
            <div className="shrink-0 px-3 py-2 bg-red-500/10 neutral:bg-red-950/50 border-t border-red-500/30 neutral:border-red-400/40 text-red-700 dark:text-red-300 neutral:text-red-200 text-xs flex items-center justify-between gap-3">
              <span className="truncate" title={userError}>
                {userError}
              </span>
              <button
                type="button"
                onClick={() => setUserError(null)}
                title="Dismiss"
                className="p-0.5 rounded hover:bg-red-500/20 shrink-0"
              >
                <X size={14} />
              </button>
            </div>
          )}
          {isDebugMode && (
            <LogPanel
              logs={logs}
              onClear={() => setLogs([])}
              busyLabel={
                isApplying
                  ? 'Rendering full image...'
                  : isPreviewLoading
                  ? 'Computing preview...'
                  : null
              }
            />
          )}
        </div>
      </div>

      {isApplying && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Applying filter"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-[2px] select-none"
        >
          <div className="w-full max-w-sm mx-4 rounded-xl bg-white dark:bg-zinc-900 neutral:bg-neutral-600 border border-zinc-200 dark:border-zinc-700 neutral:border-neutral-500 shadow-2xl p-6 text-center space-y-4">
            <div className="space-y-1">
              <h3 className="text-base font-semibold text-zinc-900 dark:text-zinc-100 neutral:text-neutral-100">
                {applyMode === 'download'
                  ? 'Applying filter for download...'
                  : applyMode === 'new_layer'
                  ? 'Applying filter as new layer...'
                  : 'Applying filter on current layer...'}
              </h3>
              {selectedFilter && (
                <p className="text-sm font-medium text-sky-600 dark:text-blue-400 neutral:text-sky-300 truncate">
                  {selectedFilter.name}
                </p>
              )}
              <p className="text-xs text-zinc-500 dark:text-zinc-400 neutral:text-neutral-300">
                Rendering at full resolution, please wait.
              </p>
            </div>

            <div className="w-full h-2.5 bg-zinc-200 dark:bg-zinc-800 neutral:bg-neutral-700 rounded-full overflow-hidden relative">
              <div className="h-full rounded-full bg-sky-500 dark:bg-blue-500 neutral:bg-sky-400 animate-chenillard" />
            </div>

            <div className="text-xs text-zinc-400 dark:text-zinc-500 neutral:text-neutral-300 tabular-nums">
              Elapsed: {applyElapsedSec}s
            </div>
          </div>
        </div>
      )}

      {isSamplesModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Select sample images"
          onClick={() => !isLoadingSamples && setIsSamplesModalOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-[2px]"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl mx-4 rounded-xl bg-white dark:bg-zinc-900 neutral:bg-neutral-600 border border-zinc-200 dark:border-zinc-700 neutral:border-neutral-500 shadow-2xl flex flex-col max-h-[85vh] overflow-hidden"
          >
            <div className="px-4 py-3 border-b border-zinc-200 dark:border-zinc-800 neutral:border-neutral-700 flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold text-zinc-900 dark:text-zinc-100 neutral:text-neutral-100">
                  Add Sample Images
                </h3>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 neutral:text-neutral-300">
                  Select up to {Math.max(0, MAX_LAYERS_PER_SESSION - layers.length)} sample image(s) to append as input layers (max {MAX_LAYERS_PER_SESSION} total).
                </p>
              </div>
              <button
                type="button"
                disabled={isLoadingSamples}
                onClick={() => setIsSamplesModalOpen(false)}
                className="p-1 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 neutral:hover:bg-neutral-700/70 text-zinc-500"
              >
                <X size={16} />
              </button>
            </div>

            <div className="p-4 overflow-y-auto grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 gap-3">
              {defaultImages.map((img) => {
                const isChecked = selectedSampleIds.includes(img.id);
                const remainingSlots = Math.max(0, MAX_LAYERS_PER_SESSION - layers.length);
                const isLimitDisabled = !isChecked && selectedSampleIds.length >= remainingSlots;
                return (
                  <button
                    key={img.id}
                    type="button"
                    disabled={isLimitDisabled}
                    onClick={() =>
                      setSelectedSampleIds((prev) =>
                        prev.includes(img.id)
                          ? prev.filter((id) => id !== img.id)
                          : prev.length < remainingSlots
                          ? [...prev, img.id]
                          : prev
                      )
                    }
                    title={`${img.name} (${img.width}×${img.height})`}
                    className={`group relative rounded-lg overflow-hidden border-2 aspect-square bg-zinc-200 dark:bg-zinc-950 neutral:bg-neutral-700 transition-all text-left disabled:opacity-40 disabled:cursor-not-allowed ${
                      isChecked
                        ? 'border-sky-500 dark:border-blue-500 neutral:border-sky-400 ring-2 ring-sky-500/30 dark:ring-blue-500/30'
                        : 'border-zinc-300 dark:border-zinc-700 neutral:border-neutral-500 hover:border-zinc-400 dark:hover:border-zinc-500 neutral:hover:border-neutral-400'
                    }`}
                  >
                    <img
                      src={img.url}
                      alt={img.name}
                      loading="lazy"
                      className="w-full h-full object-cover"
                    />
                    <span
                      className={`absolute top-1.5 right-1.5 w-5 h-5 rounded flex items-center justify-center border shadow-sm ${
                        isChecked
                          ? 'bg-sky-500 dark:bg-blue-600 neutral:bg-blue-600 border-sky-600 dark:border-blue-500 neutral:border-sky-400 text-white'
                          : 'bg-black/50 border-white/70 text-transparent'
                      }`}
                    >
                      <Check size={12} />
                    </span>
                    <div className="absolute inset-x-0 bottom-0 bg-black/70 text-white text-[10px] py-0.5 px-1.5 truncate">
                      {img.name} ({img.width}×{img.height})
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="px-4 py-3 border-t border-zinc-200 dark:border-zinc-800 neutral:border-neutral-700 flex items-center justify-between gap-2 bg-zinc-50 dark:bg-zinc-900/70 neutral:bg-neutral-700/60">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    setSelectedSampleIds(
                      defaultImages
                        .slice(0, Math.max(0, MAX_LAYERS_PER_SESSION - layers.length))
                        .map((i) => i.id)
                    )
                  }
                  className="px-2.5 py-1 rounded text-xs font-medium bg-zinc-200 hover:bg-zinc-300 dark:bg-zinc-800 dark:hover:bg-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 text-zinc-700 dark:text-zinc-300 neutral:text-neutral-100"
                >
                  Select all
                </button>
                {selectedSampleIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setSelectedSampleIds([])}
                    className="px-2.5 py-1 rounded text-xs font-medium bg-zinc-200 hover:bg-zinc-300 dark:bg-zinc-800 dark:hover:bg-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 text-zinc-700 dark:text-zinc-300 neutral:text-neutral-100"
                  >
                    Clear
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={isLoadingSamples}
                  onClick={() => setIsSamplesModalOpen(false)}
                  className="px-3 py-1.5 rounded-lg text-sm font-medium bg-zinc-200 hover:bg-zinc-300 dark:bg-zinc-800 dark:hover:bg-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 text-zinc-800 dark:text-zinc-200 neutral:text-neutral-100"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={selectedSampleIds.length === 0 || isLoadingSamples}
                  onClick={async () => {
                    const ids = [...selectedSampleIds];
                    await handleSelectDefaultImages(ids);
                    setIsSamplesModalOpen(false);
                  }}
                  className="px-4 py-1.5 rounded-lg text-sm font-medium bg-sky-500 hover:bg-sky-600 dark:bg-blue-700 dark:hover:bg-blue-600 neutral:bg-blue-600 neutral:hover:bg-blue-500 disabled:opacity-40 text-white"
                >
                  {isLoadingSamples
                    ? 'Adding...'
                    : `Add selected (${selectedSampleIds.length})`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {hoveredTooltip && hoveredTooltip.filter.thumbnail && hoveredTooltip.filter.hasPreview && hoveredTooltip.filter.previewCommand !== '_none_' && (
        <div
          style={{ top: `${hoveredTooltip.top}px`, left: `${hoveredTooltip.left}px` }}
          className="fixed z-50 pointer-events-none rounded-lg shadow-2xl border border-zinc-300 dark:border-zinc-700 neutral:border-neutral-500 bg-white dark:bg-zinc-900 neutral:bg-neutral-600 p-2 w-60"
        >
          <img
            src={hoveredTooltip.filter.thumbnail}
            alt={hoveredTooltip.displayName || hoveredTooltip.filter.name}
            className="w-56 h-56 object-contain rounded bg-zinc-100 dark:bg-zinc-950 neutral:bg-neutral-700 mx-auto"
          />
          <div className="mt-1.5 text-center">
            <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 neutral:text-neutral-100 truncate">
              {hoveredTooltip.displayName || hoveredTooltip.filter.name}
            </div>
            <div className="text-xs text-zinc-500 dark:text-zinc-400 neutral:text-neutral-300">
              {hoveredTooltip.filter.category}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}



