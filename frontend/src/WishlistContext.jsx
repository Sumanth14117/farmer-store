import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { addWishlistProduct, getWishlist, removeWishlistProduct } from "./api";
import { useAuth } from "./useAuth";
import { WishlistContext } from "./wishlistContextValue";

function wishlistErrorMessage(error, fallback) {
  if (error?.status === 409) return "Your wishlist is full. Remove a saved item before adding another.";
  if (error?.status === 429) return "Too many wishlist changes. Wait a moment and try again.";
  if (error?.status === 404) return "This product is no longer available to save.";
  return error?.message || fallback;
}

export function WishlistProvider({ children }) {
  const { user } = useAuth();
  const [products, setProducts] = useState([]);
  const [unavailableCount, setUnavailableCount] = useState(0);
  const [unavailableProductIds, setUnavailableProductIds] = useState([]);
  const [ownerId, setOwnerId] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [mutationError, setMutationError] = useState("");
  const [mutationErrors, setMutationErrors] = useState({});
  const [notice, setNotice] = useState(null);
  const [pending, setPending] = useState(() => new Set());
  const requestVersion = useRef(0);
  const ownerRef = useRef(null);
  const epochRef = useRef(0);
  const pendingRef = useRef(new Map());

  const clearAccountState = useCallback(() => {
    setProducts([]); setUnavailableCount(0); setUnavailableProductIds([]); setOwnerId(null);
    setPending(new Set()); pendingRef.current.clear();
    setMutationError(""); setMutationErrors({}); setNotice(null);
  }, []);

  const reload = useCallback(async () => {
    const version = ++requestVersion.current;
    const accountId = user?.id;
    if (user?.role !== "customer" || !accountId) {
      epochRef.current += 1;
      ownerRef.current = null;
      clearAccountState();
      setLoadError(""); setLoading(false);
      return false;
    }
    // Clear account-specific rows before a different account is loaded. This keeps a
    // failed request from exposing the previous account's cached wishlist.
    if (ownerRef.current !== accountId) {
      epochRef.current += 1;
      ownerRef.current = accountId;
      clearAccountState();
    }
    setLoading(true);
    setLoadError("");
    try {
      const result = await getWishlist();
      if (version !== requestVersion.current || ownerRef.current !== accountId) return false;
      setProducts(result.products || []);
      setUnavailableCount(Number(result.unavailable_count || 0));
      setUnavailableProductIds(result.unavailable_product_ids || []);
      setOwnerId(accountId);
      setLoadError("");
      return true;
    } catch (requestError) {
      if (version === requestVersion.current && ownerRef.current === accountId) {
        setLoadError(wishlistErrorMessage(requestError, "Unable to load wishlist"));
      }
      return false;
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }, [user?.id, user?.role, clearAccountState]);

  useEffect(() => { reload(); }, [reload]);

  const beginPending = useCallback(id => {
    if (pendingRef.current.has(id)) return null;
    const token = Symbol("wishlist-pending");
    pendingRef.current.set(id, token);
    setPending(current => new Set(current).add(id));
    return token;
  }, []);

  const endPending = useCallback((id, token) => {
    if (pendingRef.current.get(id) !== token) return;
    pendingRef.current.delete(id);
    setPending(current => { const next = new Set(current); next.delete(id); return next; });
  }, []);

  const clearProductFeedback = useCallback(id => {
    setMutationError("");
    setMutationErrors(current => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  }, []);

  const setProductError = useCallback((id, message, epoch, accountId) => {
    if (epochRef.current !== epoch || ownerRef.current !== accountId) return;
    setMutationError(message);
    if (id) setMutationErrors(current => ({ ...current, [id]: message }));
  }, []);

  const toggle = useCallback(async product => {
    const id = Number(product?.id);
    if (!Number.isSafeInteger(id) || id < 1) return;
    const accountId = user?.id;
    if (user?.role !== "customer" || !accountId || ownerId !== accountId) return;
    const saved = products.some(item => Number(item.id) === id);
    const token = beginPending(id);
    if (!token) return;
    const epoch = epochRef.current;
    clearProductFeedback(id);
    setNotice(null);
    try {
      if (saved) await removeWishlistProduct(id); else await addWishlistProduct(id);
      if (epochRef.current !== epoch || ownerRef.current !== accountId) return;
      const refreshed = await reload();
      if (epochRef.current !== epoch || ownerRef.current !== accountId) return;
      if (refreshed) setNotice({ productId: id, message: saved ? "Removed from wishlist" : "Saved to wishlist" });
      else setProductError(id, "Wishlist updated, but it could not refresh. Use Retry to load the latest items.", epoch, accountId);
    } catch (requestError) {
      setProductError(id, wishlistErrorMessage(requestError, saved ? "Unable to remove this saved product" : "Unable to save this product"), epoch, accountId);
    } finally {
      endPending(id, token);
    }
  }, [products, reload, user?.id, user?.role, ownerId, beginPending, endPending, clearProductFeedback, setProductError]);

  const removeById = useCallback(async value => {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id < 1) return;
    const accountId = user?.id;
    if (user?.role !== "customer" || !accountId || ownerId !== accountId) return;
    const token = beginPending(id);
    if (!token) return;
    const epoch = epochRef.current;
    clearProductFeedback(id);
    setNotice(null);
    try {
      await removeWishlistProduct(id);
      if (epochRef.current !== epoch || ownerRef.current !== accountId) return;
      const refreshed = await reload();
      if (epochRef.current !== epoch || ownerRef.current !== accountId) return;
      if (refreshed) setNotice({ productId: id, message: "Removed from wishlist" });
      else setProductError(id, "Item removed, but the wishlist could not refresh. Use Retry to load the latest items.", epoch, accountId);
    } catch (requestError) {
      setProductError(id, wishlistErrorMessage(requestError, "Unable to remove saved product"), epoch, accountId);
    } finally {
      endPending(id, token);
    }
  }, [reload, user?.id, user?.role, ownerId, beginPending, endPending, clearProductFeedback, setProductError]);

  const removeUnavailable = useCallback(async () => {
    const accountId = user?.id;
    if (user?.role !== "customer" || !accountId || ownerId !== accountId) return;
    const ids = unavailableProductIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0 && !pendingRef.current.has(id));
    if (!ids.length) return;
    const tokens = ids.map(id => [id, beginPending(id)]).filter(([, token]) => token);
    if (!tokens.length) return;
    const epoch = epochRef.current;
    setMutationError(""); setNotice(null);
    try {
      const results = await Promise.allSettled(tokens.map(([id]) => removeWishlistProduct(id)));
      if (epochRef.current !== epoch || ownerRef.current !== accountId) return;
      const failedCount = results.filter(result => result.status === "rejected").length;
      if (failedCount === results.length) {
        setProductError(null, "Unable to remove unavailable saved items. Try again.", epoch, accountId);
        return;
      }
      const refreshed = await reload();
      if (epochRef.current !== epoch || ownerRef.current !== accountId) return;
      if (failedCount > 0) setProductError(null, failedCount === 1 ? "1 unavailable item could not be removed. Try again." : `${failedCount} unavailable items could not be removed. Try again.`, epoch, accountId);
      else if (refreshed) setNotice({ productId: null, message: "Unavailable saved items removed" });
    } finally {
      for (const [id, token] of tokens) endPending(id, token);
    }
  }, [unavailableProductIds, user?.id, user?.role, ownerId, beginPending, endPending, setProductError, reload]);

  const value = useMemo(() => {
    const matchesOwner = ownerId === user?.id && !!user?.id && user?.role === "customer";
    const visibleProducts = matchesOwner ? products : [];
    const hiddenIds = matchesOwner ? unavailableProductIds : [];
    const isCustomerAccount = user?.role === "customer" && !!user?.id;
    return {
      products: visibleProducts,
      unavailableCount: matchesOwner ? unavailableCount : 0,
      unavailableProductIds: hiddenIds,
      loading,
      ready: isCustomerAccount ? matchesOwner : true,
      loadError,
      error: loadError,
      mutationError,
      mutationErrors,
      notice,
      pending,
      reload,
      toggle,
      removeById,
      removeUnavailable,
      savedIds: new Set(visibleProducts.map(item => Number(item.id)))
    };
  }, [products, unavailableCount, unavailableProductIds, ownerId, user?.id, user?.role, loading, loadError, mutationError, mutationErrors, notice, pending, reload, toggle, removeById, removeUnavailable]);
  return <WishlistContext.Provider value={value}>{children}</WishlistContext.Provider>;
}
