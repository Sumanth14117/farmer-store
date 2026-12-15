import { useEffect, useState } from "react";

export const MOBILE_DRAWER_QUERY = "(max-width: 900px)";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

export function useIsMobileDrawer() {
  const read = () => {
    try {
      return typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia(MOBILE_DRAWER_QUERY).matches
        : false;
    } catch {
      return false;
    }
  };
  const [isMobile, setIsMobile] = useState(read);

  useEffect(() => {
    let media;
    try {
      media = window.matchMedia(MOBILE_DRAWER_QUERY);
    } catch {
      return undefined;
    }
    const update = (event) => setIsMobile(event.matches);
    if (media.addEventListener) {
      media.addEventListener("change", update);
      return () => media.removeEventListener("change", update);
    }
    if (media.addListener) {
      media.addListener(update);
      return () => media.removeListener(update);
    }
    return undefined;
  }, []);

  return isMobile;
}

export function drawerAccessibilityProps(isMobile, open) {
  const closedMobileDrawer = Boolean(isMobile) && !open;
  return closedMobileDrawer
    ? { inert: true, "aria-hidden": "true" }
    : {};
}

export function focusableWithin(container) {
  if (!container) return [];
  return [...container.querySelectorAll(FOCUSABLE_SELECTOR)].filter((element) => {
    if (element.disabled || element.hidden) return false;
    if (element.closest("[inert]") || element.getAttribute("aria-hidden") === "true") return false;
    return true;
  });
}

export function focusFirstInDrawer(container, closeSelector) {
  const target = (closeSelector && container?.querySelector(closeSelector)) || focusableWithin(container)[0] || null;
  target?.focus?.();
  return target;
}

export function trapDrawerTab(event, container) {
  if (event.key !== "Tab" || !container) return false;
  const items = focusableWithin(container);
  if (items.length === 0) return false;
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (event.shiftKey) {
    if (active === first || !container.contains(active)) {
      event.preventDefault();
      last.focus();
      return true;
    }
    return false;
  }
  if (active === last || !container.contains(active)) {
    event.preventDefault();
    first.focus();
    return true;
  }
  return false;
}

export function lockDocumentScroll(doc = document) {
  const body = doc?.body;
  if (!body) return () => {};
  const previous = body.style.overflow;
  body.style.overflow = "hidden";
  return () => { body.style.overflow = previous; };
}
