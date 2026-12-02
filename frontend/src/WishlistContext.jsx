import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { addWishlistProduct, getWishlist, removeWishlistProduct } from "./api";
import { useAuth } from "./useAuth";
import { WishlistContext } from "./wishlistContextValue";

export function WishlistProvider({ children }) {
  const { user } = useAuth();
  const [products, setProducts] = useState([]);
  const [unavailableCount, setUnavailableCount] = useState(0);
  const [unavailableProductIds, setUnavailableProductIds] = useState([]);
  const [ownerId, setOwnerId] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(() => new Set());
  const requestVersion = useRef(0);
  const ownerRef = useRef(null);
  const reload = useCallback(async () => {
    const version = ++requestVersion.current;
    const accountId = user?.id;
    if (user?.role !== "customer" || !accountId) {
      ownerRef.current = null;
      setProducts([]); setUnavailableCount(0); setUnavailableProductIds([]); setOwnerId(null);
      setError(""); setLoading(false); setPending(new Set());
      return;
    }
    // Clear account-specific rows before a new account is loaded. This keeps a
    // failed request from exposing the previous account's cached wishlist.
    if (ownerRef.current !== accountId) {
      ownerRef.current = accountId;
      setProducts([]); setUnavailableCount(0); setUnavailableProductIds([]); setOwnerId(null);
      setPending(new Set());
    }
    setLoading(true);
    setError("");
    try {
      const result = await getWishlist();
      if (version !== requestVersion.current) return;
      setProducts(result.products || []);
      setUnavailableCount(Number(result.unavailable_count || 0));
      setUnavailableProductIds(result.unavailable_product_ids || []);
      setOwnerId(accountId);
      setError("");
    } catch (requestError) {
      // The explicit loading flag is cleared in finally. Keeping ownerId null on
      // failure is intentional: the page can show the error and Retry button
      // without rendering another account's rows.
      if (version === requestVersion.current) setError(requestError.message || "Unable to load wishlist");
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }, [user?.id, user?.role]);
  useEffect(() => { reload(); }, [reload]);
  const toggle = useCallback(async product => {
    const id = Number(product?.id);
    if (!Number.isSafeInteger(id) || id < 1) return;
    const saved = products.some(item => Number(item.id) === id);
    setPending(current => new Set(current).add(id));
    try {
      if (saved) await removeWishlistProduct(id); else await addWishlistProduct(id);
      await reload();
    } catch (requestError) { setError(requestError.message || "Unable to update wishlist"); }
    finally { setPending(current => { const next = new Set(current); next.delete(id); return next; }); }
  }, [products, reload]);
  const removeById = useCallback(async value => {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id < 1) return;
    setPending(current => new Set(current).add(id));
    try { await removeWishlistProduct(id); await reload(); }
    catch (requestError) { setError(requestError.message || "Unable to remove saved product"); }
    finally { setPending(current => { const next = new Set(current); next.delete(id); return next; }); }
  }, [reload]);
  const value = useMemo(() => {
    const visibleProducts = ownerId === user?.id ? products : [];
    const hiddenIds = ownerId === user?.id ? unavailableProductIds : [];
    return { products: visibleProducts, unavailableCount: ownerId === user?.id ? unavailableCount : 0, unavailableProductIds: hiddenIds, loading, error, pending, reload, toggle, removeById, savedIds: new Set(visibleProducts.map(item => Number(item.id))) };
  }, [products, unavailableCount, unavailableProductIds, ownerId, user?.id, loading, error, pending, reload, toggle, removeById]);
  return <WishlistContext.Provider value={value}>{children}</WishlistContext.Provider>;
}
