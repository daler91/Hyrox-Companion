import type { Food } from "@shared/schema";
import { Search, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";

import { Input } from "@/components/ui/input";
import { useSearchFoods } from "@/hooks/useNutrition";

import { FavoriteStarButton } from "./FavoriteStarButton";

const SEARCH_DEBOUNCE_MS = 300;
const MIN_QUERY_LENGTH = 2;

/** Food search box → results list (FR-1.1). Selecting a result opens the log dialog. */
export function FoodSearch({ onSelect }: { readonly onSelect: (food: Food) => void }) {
  const [term, setTerm] = useState("");
  const [debounced, setDebounced] = useState("");
  // Enter pressed before the results for the typed text arrived. Picked up once
  // they land; typing again cancels it.
  const enterQueued = useRef(false);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(term), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [term]);

  const { data, isFetching, isError, isPlaceholderData } = useSearchFoods(debounced);
  const results = data?.results ?? [];
  const showResults = debounced.trim().length >= MIN_QUERY_LENGTH;
  // Whether the list on screen answers the text in the box. Within the 300 ms
  // debounce it still answers the previous query, and Enter picked that query's
  // top hit, which the recipe builder appends with no confirmation step.
  // CL62 (CODEBASE_ANALYSIS_2026-10-03)
  const resultsAreCurrent = data !== undefined && !isPlaceholderData && debounced === term;
  const topResult = resultsAreCurrent ? results.at(0) : undefined;

  useEffect(() => {
    if (!enterQueued.current) return;
    if (resultsAreCurrent) {
      enterQueued.current = false;
      if (topResult) onSelect(topResult);
    } else if (isError) {
      // A failed search drops the Enter rather than acting on it after a retry.
      enterQueued.current = false;
    }
  }, [resultsAreCurrent, isError, topResult, onSelect]);

  const handleTermChange = (value: string) => {
    setTerm(value);
    enterQueued.current = false;
  };

  // Keyboard fast-path: Enter picks the top result (the same one a tap on the
  // first row would), but only from results for the text as typed. Mid-debounce
  // it runs the search now and picks once that answer is in.
  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Enter") return;
    if (topResult) {
      e.preventDefault();
      onSelect(topResult);
      return;
    }
    if (resultsAreCurrent || term.trim().length < MIN_QUERY_LENGTH) return;
    e.preventDefault();
    enterQueued.current = true;
    setDebounced(term);
  };

  const plural = results.length === 1 ? "" : "s";
  const resultsText =
    results.length === 0 ? "No foods found" : `${results.length} result${plural} found`;
  const statusText = showResults && !isFetching ? resultsText : "";

  return (
    <div className="space-y-2">
      <div className="relative">
        <Search
          className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
        <Input
          type="search"
          value={term}
          onChange={(e) => handleTermChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Search foods (e.g. banana, chicken breast)"
          autoComplete="off"
          className="pl-9 pr-9"
          enterKeyHint="search"
          aria-label="Search foods"
          data-testid="input-food-search"
        />
        {term && (
          <button
            type="button"
            onClick={() => handleTermChange("")}
            className="absolute right-3 top-1/2 -translate-y-1/2 rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label="Clear search"
            data-testid="food-search-clear"
          >
            <X className="size-4" aria-hidden />
          </button>
        )}
      </div>
      <span role="status" aria-live="polite" className="sr-only">
        {statusText}
      </span>

      {data?.apiDegraded && (
        <p className="text-xs text-muted-foreground" data-testid="text-search-degraded">
          Showing cached results — live food search is temporarily unavailable.
        </p>
      )}

      {showResults && (
        <div className="overflow-hidden rounded-md border">
          {isFetching && results.length === 0 && (
            <p className="p-3 text-sm text-muted-foreground">Searching…</p>
          )}
          {!isFetching && results.length === 0 && (
            <p className="p-3 text-sm text-muted-foreground" data-testid="text-search-empty">
              No foods found.
            </p>
          )}
          {/* The row is a flex container rather than one big button: a star
              cannot legally nest inside the button that picks the food. */}
          {results.map((food) => (
            <div
              key={food.id}
              className="flex items-center gap-1 border-b pr-1 transition-colors last:border-b-0 hover:bg-accent"
            >
              <button
                type="button"
                onClick={() => onSelect(food)}
                className="flex min-w-0 flex-1 items-center justify-between gap-2 px-3 py-2 text-left text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
                data-testid={`result-food-${food.id}`}
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium">{food.name}</span>
                  {food.brand && (
                    <span className="block truncate text-xs text-muted-foreground">
                      {food.brand}
                    </span>
                  )}
                </span>
                <span className="shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                  {/* kcal + protein per 100g: enough to pick between two
                      similar entries without a dialog round-trip each. */}
                  <span className="block">
                    {food.caloriesPer100g == null
                      ? "—"
                      : `${Math.round(food.caloriesPer100g)} kcal`}
                  </span>
                  {food.proteinPer100g != null && (
                    <span className="block">{Math.round(food.proteinPer100g)}g protein /100g</span>
                  )}
                </span>
              </button>
              <FavoriteStarButton foodId={food.id} foodName={food.name} size="sm" />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
