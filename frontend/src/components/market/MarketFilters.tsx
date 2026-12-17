"use client";

import React, { useState, useEffect, useRef } from "react";
import { FiSearch, FiChevronDown } from "react-icons/fi";
import type { MarketFilter, MarketSort } from "@/types";
import { t } from "@/i18n";

const STATUS_FILTERS: { value: MarketFilter; label: string }[] = [
  { value: "all", label: t.markets.all },
  { value: "active", label: t.status.active },
  { value: "ending_soon", label: t.markets.endingSoon },
  { value: "ended", label: t.status.ended },
  { value: "resolved", label: t.status.resolved },
  { value: "cancelled", label: t.status.cancelled },
];

const CATEGORY_FILTERS: { value: MarketFilter; label: string }[] = [
  { value: "crypto", label: t.categories.Crypto },
  { value: "sports", label: t.categories.Sports },
  { value: "politics", label: t.categories.Politics },
  { value: "entertainment", label: t.categories.Entertainment },
  { value: "science", label: t.categories.Science },
];

const SORTS: { value: MarketSort; label: string }[] = [
  { value: "newest", label: t.markets.newest },
  { value: "volume", label: t.markets.mostVolume },
  { value: "ending_soon", label: t.markets.endingSoon },
  { value: "bettors", label: t.markets.mostBettors },
];

interface MarketFiltersProps {
  activeFilter: MarketFilter;
  activeSort: MarketSort;
  onFilterChange: (filter: MarketFilter) => void;
  onSortChange: (sort: MarketSort) => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
}

export default function MarketFilters({
  activeFilter,
  activeSort,
  onFilterChange,
  onSortChange,
  searchQuery,
  onSearchChange,
}: MarketFiltersProps) {
  const [localSearch, setLocalSearch] = useState(searchQuery);
  const [sortOpen, setSortOpen] = useState(false);
  const sortRef = useRef<HTMLDivElement>(null);
  const sortButtonRef = useRef<HTMLButtonElement>(null);
  const sortMenuRef = useRef<HTMLDivElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      onSearchChange(localSearch);
    }, 300);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [localSearch, onSearchChange]);

  useEffect(() => {
    const handle = (e: MouseEvent) => {
      if (sortRef.current && !sortRef.current.contains(e.target as Node)) {
        setSortOpen(false);
      }
    };
    document.addEventListener("mousedown", handle);
    return () => document.removeEventListener("mousedown", handle);
  }, []);

  useEffect(() => {
    if (!sortOpen) return;
    const activeIndex = SORTS.findIndex((sort) => sort.value === activeSort);
    const options = sortMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]');
    options?.[activeIndex >= 0 ? activeIndex : 0]?.focus();
  }, [sortOpen, activeSort]);

  const openSortMenu = () => {
    setSortOpen(true);
    requestAnimationFrame(() => {
      const options = sortMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]');
      if (!options?.length) return;
      const activeIndex = SORTS.findIndex((sort) => sort.value === activeSort);
      const index = activeIndex >= 0 ? activeIndex : 0;
      options[index]?.focus();
    });
  };

  const handleSortMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const options = Array.from(
      sortMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? []
    );
    const currentIndex = options.indexOf(document.activeElement as HTMLButtonElement);

    if (event.key === "Escape") {
      event.preventDefault();
      setSortOpen(false);
      sortButtonRef.current?.focus();
      return;
    }

    let nextIndex: number | null = null;
    if (event.key === "ArrowDown") nextIndex = currentIndex < options.length - 1 ? currentIndex + 1 : 0;
    if (event.key === "ArrowUp") nextIndex = currentIndex > 0 ? currentIndex - 1 : options.length - 1;
    if (event.key === "Home") nextIndex = 0;
    if (event.key === "End") nextIndex = options.length - 1;

    if (nextIndex !== null) {
      event.preventDefault();
      options[nextIndex]?.focus();
    }
  };

  const activeSortLabel = SORTS.find((s) => s.value === activeSort)?.label ?? "Sort";

  return (
    <div className="space-y-3">
      {/* Status filter pills */}
      <div className="flex flex-wrap items-center gap-2">
        {STATUS_FILTERS.map((f) => (
          <button
            key={f.value}
            onClick={() => onFilterChange(f.value)}
            className={`px-4 py-2 rounded-xl text-sm font-medium transition-all duration-200 ${
              activeFilter === f.value
                ? "bg-primary-600 text-white shadow-md shadow-primary-600/25"
                : "bg-surface-card border border-surface-border text-slate-400 hover:text-white hover:border-primary-600/50"
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Category filter pills */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-slate-600 font-medium mr-1">{t.markets.categoryLabel}</span>
        {CATEGORY_FILTERS.map((f) => (
          <button
            key={f.value}
            onClick={() => onFilterChange(activeFilter === f.value ? "all" : f.value)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all duration-200 ${
              activeFilter === f.value
                ? "bg-primary-600/80 text-white border border-primary-600/50"
                : "bg-surface-card border border-surface-border text-slate-500 hover:text-white hover:border-primary-600/30"
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Search + Sort row */}
      <div className="flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1">
          <FiSearch className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-500" />
          <input
            type="text"
            value={localSearch}
            onChange={(e) => setLocalSearch(e.target.value)}
            placeholder={t.markets.searchPlaceholder}
            className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-surface-card border border-surface-border text-sm text-slate-200 placeholder-slate-600 focus:outline-none focus:border-primary-600/50 focus:ring-1 focus:ring-primary-600/25 transition-all"
          />
        </div>

        <div ref={sortRef} className="relative">
          <button
            ref={sortButtonRef}
            onClick={() => setSortOpen((p) => !p)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                openSortMenu();
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                openSortMenu();
              } else if (event.key === "Escape") {
                event.preventDefault();
                setSortOpen(false);
              }
            }}
            aria-haspopup="listbox"
            aria-expanded={sortOpen}
            aria-controls="sort-menu"
            aria-label={`Sort markets: ${activeSortLabel}`}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-surface-card border border-surface-border text-sm font-medium text-slate-300 hover:border-primary-600/50 transition-colors w-full sm:w-auto justify-between sm:justify-start"
          >
            {activeSortLabel}
            <FiChevronDown
              className={`w-4 h-4 text-slate-500 transition-transform duration-200 ${
                sortOpen ? "rotate-180" : ""
              }`}
            />
          </button>

          {sortOpen && (
            <div
              ref={sortMenuRef}
              id="sort-menu"
              role="listbox"
              aria-label="Sort markets"
              onKeyDown={handleSortMenuKeyDown}
              className="absolute right-0 mt-2 w-48 rounded-xl bg-surface-card border border-surface-border shadow-xl shadow-black/40 overflow-hidden z-20"
            >
              {SORTS.map((s) => (
                <button
                  key={s.value}
                  type="button"
                  role="option"
                  aria-selected={activeSort === s.value}
                  onClick={() => {
                    onSortChange(s.value);
                    setSortOpen(false);
                    sortButtonRef.current?.focus();
                  }}
                  className={`w-full text-left px-4 py-2.5 text-sm transition-colors ${
                    activeSort === s.value
                      ? "bg-primary-600/15 text-primary-400 font-medium"
                      : "text-slate-400 hover:bg-surface-hover hover:text-white"
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
