import React from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Link2,
  Pencil,
  Search,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import { FilterCategory, GmicFilter } from '../types';
import { FaveEntry } from '../faves';

export const FAVES_CAT_KEY = '__FAVES__';

interface MatchingFave {
  fave: FaveEntry;
  filter: GmicFilter;
}

interface Props {
  search: string;
  onSearchChange: (value: string) => void;
  hasSearch: boolean;
  totalFilterCount: number;
  matchingFilterCount: number;
  matchingFaves: MatchingFave[];
  filteredCategories: FilterCategory[];
  expandedCategories: Record<string, boolean>;
  selectedFilterId: string | null;
  activeFaveId: string | null;
  selectedCategory: string | null;
  focusedTreeKey: string | null;
  copiedCategoryName: string | null;
  renamingFaveId: string | null;
  renameDraft: string;
  onRenameDraftChange: (val: string) => void;
  onCommitRenameFave: (faveId: string) => void;
  onCancelRenameFave: () => void;
  onStartRenameFave: (faveId: string, name: string) => void;
  onSelectFilter: (filter: GmicFilter) => void;
  onSelectFave: (fave: FaveEntry, filter: GmicFilter) => void;
  onDeleteFave: (faveId: string) => void;
  onSelectFavesHeader: () => void;
  onSelectCategory: (catName: string) => void;
  onCopyCategoryLink: (catName: string) => void;
  onExpandAll: () => void;
  onCollapseAll: () => void;
  onFilterMouseEnter: (filter: GmicFilter, el: HTMLElement, displayName?: string) => void;
  onFilterMouseLeave: () => void;
  searchInputRef: React.RefObject<HTMLInputElement>;
  filterTreeRef: React.RefObject<HTMLDivElement>;
  isMouseOverTreeRef: React.MutableRefObject<boolean>;
}

export const FilterTree: React.FC<Props> = React.memo(({
  search,
  onSearchChange,
  hasSearch,
  totalFilterCount,
  matchingFilterCount,
  matchingFaves,
  filteredCategories,
  expandedCategories,
  selectedFilterId,
  activeFaveId,
  selectedCategory,
  focusedTreeKey,
  copiedCategoryName,
  renamingFaveId,
  renameDraft,
  onRenameDraftChange,
  onCommitRenameFave,
  onCancelRenameFave,
  onStartRenameFave,
  onSelectFilter,
  onSelectFave,
  onDeleteFave,
  onSelectFavesHeader,
  onSelectCategory,
  onCopyCategoryLink,
  onExpandAll,
  onCollapseAll,
  onFilterMouseEnter,
  onFilterMouseLeave,
  searchInputRef,
  filterTreeRef,
  isMouseOverTreeRef,
}) => {
  const isFavesExpanded = hasSearch || expandedCategories[FAVES_CAT_KEY] !== false;

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-white dark:bg-zinc-900 neutral:bg-neutral-600 border-t border-zinc-200 dark:border-zinc-800 neutral:border-neutral-700">
      <div className="px-2 pt-2.5 pb-1.5 shrink-0">
        <div className="flex items-center gap-2 bg-zinc-100 dark:bg-zinc-800 neutral:bg-neutral-700 rounded px-2 py-1.5 border border-zinc-200 dark:border-zinc-700 neutral:border-neutral-500/60">
          <Search size={14} className="text-zinc-400 shrink-0" />
          <input
            ref={searchInputRef}
            type="text"
            placeholder="Search filters... (/ or F)"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                onSearchChange('');
                e.currentTarget.blur();
              }
            }}
            className="bg-transparent text-sm w-full focus:outline-none"
          />
          {hasSearch && (
            <button
              onClick={() => onSearchChange('')}
              title="Clear search"
              className="text-zinc-400 neutral:text-neutral-300 hover:text-zinc-700 dark:hover:text-zinc-200 neutral:hover:text-white"
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>
      <div className="px-3 pt-1 pb-2 flex items-center justify-between shrink-0 border-b border-zinc-200 dark:border-zinc-800 neutral:border-neutral-700">
        <span className="text-[13px] font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400 neutral:text-neutral-300">
          {hasSearch ? `Matching filters (${matchingFilterCount}/${totalFilterCount})` : `Available filters (${totalFilterCount})`}
        </span>
      </div>

      <div
        ref={filterTreeRef}
        tabIndex={0}
        onMouseEnter={() => {
          isMouseOverTreeRef.current = true;
        }}
        onMouseLeave={() => {
          isMouseOverTreeRef.current = false;
          onFilterMouseLeave();
        }}
        onScroll={onFilterMouseLeave}
        className="flex-1 overflow-y-auto p-2 space-y-1 focus:outline-none"
      >
        {/* Faves Category (always first when non-empty) */}
        {matchingFaves.length > 0 && (
          <div className="space-y-0.5">
            <button
              data-tree-key={`cat:${FAVES_CAT_KEY}`}
              onClick={onSelectFavesHeader}
              className={`w-full flex items-center justify-between px-2 py-2 rounded-md bg-amber-500/10 hover:bg-amber-500/20 dark:bg-amber-500/10 dark:hover:bg-amber-500/20 neutral:bg-amber-400/15 neutral:hover:bg-amber-400/25 text-left transition-colors ${
                focusedTreeKey === `cat:${FAVES_CAT_KEY}`
                  ? 'ring-1 ring-sky-500 dark:ring-blue-400 neutral:ring-sky-300'
                  : ''
              }`}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                {isFavesExpanded ? (
                  <ChevronDown size={15} className="text-amber-500 shrink-0" />
                ) : (
                  <ChevronRight size={15} className="text-amber-500 shrink-0" />
                )}
                <Star size={14} className="text-amber-500 fill-amber-500 shrink-0" />
                <span className="text-[15px] font-semibold text-zinc-800 dark:text-zinc-100 neutral:text-neutral-100 truncate">
                  Faves
                </span>
              </div>
              <span className="text-xs font-medium text-zinc-600 dark:text-zinc-400 neutral:text-neutral-200 bg-white dark:bg-zinc-900/80 neutral:bg-neutral-600 px-1.5 py-0.5 rounded shrink-0">
                {matchingFaves.length}
              </span>
            </button>

            {isFavesExpanded && (
              <div className="pl-2 space-y-0.5 py-0.5">
                {matchingFaves.map(({ fave, filter }) => {
                  const treeKey = `fave:${fave.id}`;
                  const isSelected = activeFaveId === fave.id;
                  const isFocused = focusedTreeKey === treeKey;
                  const isRenaming = renamingFaveId === fave.id;

                  return (
                    <div
                      key={fave.id}
                      data-tree-key={treeKey}
                      onMouseEnter={(e) => onFilterMouseEnter(filter, e.currentTarget, fave.name)}
                      onMouseLeave={onFilterMouseLeave}
                      className={`group w-full flex items-center gap-1.5 px-2 py-1.5 rounded text-sm transition-colors ${
                        isSelected
                          ? 'bg-sky-500/15 dark:bg-blue-600/25 neutral:bg-sky-500/25 text-sky-700 dark:text-blue-300 neutral:text-neutral-100 border border-sky-400/60 dark:border-blue-600/60 neutral:border-sky-300/60 font-medium'
                          : 'hover:bg-zinc-100 dark:hover:bg-zinc-800 neutral:hover:bg-neutral-700/70 text-zinc-700 dark:text-zinc-300 neutral:text-neutral-100'
                      } ${isFocused ? 'ring-1 ring-sky-500 dark:ring-blue-400 neutral:ring-sky-300' : ''}`}
                    >
                      {isRenaming ? (
                        <input
                          type="text"
                          autoFocus
                          value={renameDraft}
                          onChange={(e) => onRenameDraftChange(e.target.value)}
                          onBlur={() => onCommitRenameFave(fave.id)}
                          onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.key === 'Enter') onCommitRenameFave(fave.id);
                            if (e.key === 'Escape') onCancelRenameFave();
                          }}
                          className="flex-1 min-w-0 bg-white dark:bg-zinc-950 neutral:bg-neutral-800 border border-sky-500 rounded px-1.5 py-0.5 text-sm focus:outline-none"
                        />
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              onFilterMouseLeave();
                              onSelectFave(fave, filter);
                            }}
                            className="flex-1 flex items-center gap-2 min-w-0 text-left"
                          >
                            {filter.thumbnail && (
                              <img
                                src={filter.thumbnail}
                                alt=""
                                loading="lazy"
                                className="w-7 h-7 rounded object-cover shrink-0 bg-zinc-200 dark:bg-zinc-950 neutral:bg-neutral-700"
                              />
                            )}
                            <span className="truncate">{fave.name}</span>
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onStartRenameFave(fave.id, fave.name);
                            }}
                            title="Rename favorite"
                            className="p-1 opacity-0 group-hover:opacity-100 hover:text-sky-600 dark:hover:text-blue-400 neutral:hover:text-sky-300 transition-opacity shrink-0"
                          >
                            <Pencil size={12} />
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onDeleteFave(fave.id);
                            }}
                            title="Remove from Faves"
                            className="p-1 opacity-0 group-hover:opacity-100 hover:text-red-500 transition-opacity shrink-0"
                          >
                            <Trash2 size={12} />
                          </button>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Standard Categories */}
        {filteredCategories.map((cat) => {
          const isExpanded = hasSearch || Boolean(expandedCategories[cat.name]);
          const catTreeKey = `cat:${cat.name}`;
          const isCatSelected = !selectedFilterId && selectedCategory === cat.name;
          const isCatCopied = copiedCategoryName === cat.name;
          return (
            <div key={cat.name} className="space-y-0.5">
              <div
                data-tree-key={catTreeKey}
                className={`group w-full flex items-center justify-between rounded-md transition-colors ${
                  isCatSelected
                    ? 'bg-sky-500/15 dark:bg-blue-600/25 neutral:bg-sky-500/25 border border-sky-400/60 dark:border-blue-600/60 neutral:border-sky-300/60'
                    : 'bg-zinc-100/80 hover:bg-zinc-200/80 dark:bg-zinc-800/40 dark:hover:bg-zinc-800 neutral:bg-neutral-700/70 neutral:hover:bg-neutral-700'
                } ${
                  focusedTreeKey === catTreeKey
                    ? 'ring-1 ring-sky-500 dark:ring-blue-400 neutral:ring-sky-300'
                    : ''
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSelectCategory(cat.name)}
                  className="flex-1 flex items-center gap-1.5 min-w-0 text-left px-2 py-2"
                >
                  {isExpanded ? (
                    <ChevronDown size={15} className="text-sky-500 dark:text-blue-400 neutral:text-sky-300 shrink-0" />
                  ) : (
                    <ChevronRight size={15} className="text-zinc-500 dark:text-zinc-400 neutral:text-neutral-300 shrink-0" />
                  )}
                  <span
                    className={`text-[15px] font-semibold truncate ${
                      isCatSelected
                        ? 'text-sky-700 dark:text-blue-300 neutral:text-neutral-100'
                        : 'text-zinc-800 dark:text-zinc-100 neutral:text-neutral-100'
                    }`}
                  >
                    {cat.name}
                  </span>
                </button>
                <div className="flex items-center gap-1 pr-2 shrink-0">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCopyCategoryLink(cat.name);
                    }}
                    title={`Copy direct link to category "${cat.name}"`}
                    className={`p-1 rounded transition-opacity ${
                      isCatCopied
                        ? 'opacity-100 text-emerald-500'
                        : isCatSelected
                        ? 'opacity-80 hover:opacity-100 text-sky-700 dark:text-blue-300 neutral:text-neutral-100'
                        : 'opacity-0 group-hover:opacity-100 text-zinc-500 hover:text-sky-600 dark:text-zinc-400 dark:hover:text-blue-400 neutral:text-neutral-300 neutral:hover:text-sky-300'
                    }`}
                  >
                    {isCatCopied ? <Check size={13} /> : <Link2 size={13} />}
                  </button>
                  <span className="text-xs font-medium text-zinc-600 dark:text-zinc-400 neutral:text-neutral-200 bg-white dark:bg-zinc-900/80 neutral:bg-neutral-600 px-1.5 py-0.5 rounded shrink-0">
                    {cat.filters.length}
                  </span>
                </div>
              </div>

              {isExpanded && (
                <div className="pl-2 space-y-0.5 py-0.5">
                  {cat.filters.map((f) => {
                    const fKey = `filter:${f.id}`;
                    const isSelected = !activeFaveId && selectedFilterId === f.id;
                    const isFocused = focusedTreeKey === fKey;
                    return (
                      <button
                        key={f.id}
                        data-tree-key={fKey}
                        onClick={() => {
                          onFilterMouseLeave();
                          onSelectFilter(f);
                        }}
                        onMouseEnter={(e) => onFilterMouseEnter(f, e.currentTarget)}
                        onMouseLeave={onFilterMouseLeave}
                        className={`w-full flex items-center gap-2 px-2 py-1.5 rounded text-left text-sm transition-colors ${
                          isSelected
                            ? 'bg-sky-500/15 dark:bg-blue-600/25 neutral:bg-sky-500/25 text-sky-700 dark:text-blue-300 neutral:text-neutral-100 border border-sky-400/60 dark:border-blue-600/60 neutral:border-sky-300/60 font-medium'
                            : 'hover:bg-zinc-100 dark:hover:bg-zinc-800 neutral:hover:bg-neutral-700/70 text-zinc-700 dark:text-zinc-300 neutral:text-neutral-100'
                        } ${isFocused ? 'ring-1 ring-sky-500 dark:ring-blue-400 neutral:ring-sky-300' : ''}`}
                      >
                        {f.thumbnail && (
                          <img
                            src={f.thumbnail}
                            alt=""
                            loading="lazy"
                            className="w-7 h-7 rounded object-cover shrink-0 bg-zinc-200 dark:bg-zinc-950 neutral:bg-neutral-700"
                          />
                        )}
                        <span className="truncate">{f.name}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="p-2 border-t border-zinc-200 dark:border-zinc-800 neutral:border-neutral-700 flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onExpandAll}
          className="flex-1 flex items-center justify-center gap-1.5 py-1.5 px-2 rounded bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 text-zinc-700 dark:text-zinc-300 neutral:text-neutral-100 text-[13px] font-medium transition-colors"
        >
          <ChevronsUpDown size={13} />
          Expand all
        </button>
        <button
          type="button"
          onClick={onCollapseAll}
          className="flex-1 flex items-center justify-center gap-1.5 py-1.5 px-2 rounded bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 neutral:bg-neutral-700 neutral:hover:bg-neutral-800 text-zinc-700 dark:text-zinc-300 neutral:text-neutral-100 text-[13px] font-medium transition-colors"
        >
          <ChevronsDownUp size={13} />
          Collapse all
        </button>
      </div>
    </div>
  );
});
