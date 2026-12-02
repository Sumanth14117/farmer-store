import { useEffect, useRef, useState } from "react";
import { getSearchSuggestions } from "./api";
import { flattenSearchSuggestions, nextSuggestionIndex } from "./searchSuggestionModel";

export default function SearchAutocomplete({ value, onChange, onChoose }) {
  const [suggestions, setSuggestions] = useState({ products: [], categories: [], farmers: [] });
  const [active, setActive] = useState(-1);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const input = useRef(null);
  const flat = flattenSearchSuggestions(suggestions);
  useEffect(() => {
    const query = value.trim();
    if (query.length < 2) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setLoading(true); setError("");
      getSearchSuggestions(query, { signal: controller.signal }).then(data => { if (!controller.signal.aborted) { setSuggestions(data); setActive(-1); } }).catch(requestError => { if (!controller.signal.aborted && requestError.name !== "AbortError") { setSuggestions({ products: [], categories: [], farmers: [] }); setError(requestError.message || "Search suggestions are unavailable"); } }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [value]);
  function choose(item) { onChoose(item); setOpen(false); setActive(-1); input.current?.blur(); }
  function keyDown(event) {
    if (event.key === "Escape") { setOpen(false); setActive(-1); return; }
    if (event.key === "ArrowDown" && flat.length) { event.preventDefault(); setOpen(true); setActive(current => nextSuggestionIndex(current, 1, flat.length)); }
    if (event.key === "ArrowUp" && flat.length) { event.preventDefault(); setOpen(true); setActive(current => nextSuggestionIndex(current, -1, flat.length)); }
    if (event.key === "Enter" && open && active >= 0 && flat[active]) { event.preventDefault(); choose(flat[active]); }
  }
  const hasResults = flat.length > 0;
  return <div className="search-autocomplete">
    <input ref={input} id="market-search" role="combobox" aria-autocomplete="list" aria-expanded={open && hasResults} aria-controls="market-search-options" aria-activedescendant={active >= 0 ? `market-search-option-${active}` : undefined} autoComplete="off" value={value} onChange={event => { const next = event.target.value; onChange(next); setOpen(true); if (next.trim().length < 2) { setSuggestions({ products: [], categories: [], farmers: [] }); setLoading(false); setError(""); setActive(-1); } }} onFocus={() => setOpen(true)} onKeyDown={keyDown} placeholder="Tomatoes, grains…" maxLength={100} />
    {value && <button className="search-clear" type="button" aria-label="Clear search" onClick={() => { onChange(""); setSuggestions({ products: [], categories: [], farmers: [] }); setLoading(false); setError(""); setOpen(false); input.current?.focus(); }}>×</button>}
    {open && value.trim().length >= 2 && <div className="search-suggestions">
      {loading && <p role="status">Finding suggestions…</p>}{error && <p role="alert">{error}</p>}
      {!loading && !error && hasResults && <ul id="market-search-options" role="listbox">{flat.map((item, index) => <li key={`${item.kind}-${item.suggestionKey}`}><button id={`market-search-option-${index}`} type="button" role="option" aria-selected={index === active} className={index === active ? "active" : ""} onMouseEnter={() => setActive(index)} onClick={() => choose(item)}><span>{item.label}</span><small>{item.kind}</small></button></li>)}</ul>}
      {!loading && !error && !hasResults && <p>No suggestions found. Press Enter to search all products.</p>}
    </div>}
    <span className="sr-only" aria-live="polite">{loading ? "Loading search suggestions" : hasResults ? `${flat.length} suggestions available` : ""}</span>
  </div>;
}
