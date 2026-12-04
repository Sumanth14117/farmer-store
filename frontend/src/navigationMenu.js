// Compact navigation state for small screens. Kept pure so its open/close behaviour can
// be tested without rendering the whole application.
export const initialNavigationMenu = Object.freeze({ open: false });

export function navigationMenuReducer(state, action) {
  switch (action?.type) {
    case "toggle": return { open: !state.open };
    case "open": return { open: true };
    case "close": return { open: false };
    default: return state;
  }
}

export function navigationMenuAfterKey(state, key) {
  return key === "Escape" && state.open ? { open: false } : state;
}

export function navigationMenuAfterRouteChange(state) {
  return state.open ? { open: false } : state;
}
