const TYPES = [["products", "product"], ["categories", "category"], ["farmers", "farmer"]];

export function flattenSearchSuggestions(suggestions = {}) {
  return TYPES.flatMap(([key, kind]) => (Array.isArray(suggestions[key]) ? suggestions[key] : []).map(item => ({
    ...item,
    kind,
    label: String(item?.name || ""),
    suggestionKey: item?.id ?? item?.name
  })).filter(item => item.label));
}

export function nextSuggestionIndex(current, direction, length) {
  if (!Number.isInteger(length) || length < 1 || ![-1, 1].includes(direction)) return -1;
  if (!Number.isInteger(current) || current < 0 || current >= length) return direction > 0 ? 0 : length - 1;
  return (current + direction + length) % length;
}
