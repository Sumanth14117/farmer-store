import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { pluralize } from "./pluralize.js";
import { API_BASE, getProduct } from "./api.js";
import { validOfferPrice } from "./cartFeedback.js";
import { FALLBACK_IMAGE, cartItemImage } from "./imageUrlModel.js";
import { cartUnitLabel } from "./marketplaceModel";
import { farmerProfilePath } from "./farmerProfileModel";
import { cartLineTotal, cartQuantity, cartTotals, mergeCartProductLines } from "./offlineModel.js";
import DeliveryCoveragePanel from "./DeliveryCoveragePanel";

const origin = typeof window !== "undefined" ? window.location.origin : undefined;

const legacyRowKeys = new WeakMap();
let nextLegacyRowKey = 0;
function rowKey(item) {
  const productId = Number(item.productId ?? item.id);
  if (Number.isSafeInteger(productId) && productId > 0) return `product:${productId}`;
  if (!legacyRowKeys.has(item)) legacyRowKeys.set(item, `legacy:${++nextLegacyRowKey}`);
  return legacyRowKeys.get(item);
}
function productIdOf(item) {
  const productId = Number(item.productId ?? item.id);
  return Number.isSafeInteger(productId) && productId > 0 ? productId : null;
}
function stockLimit(item) {
  const raw = item.quantity ?? item.stock;
  if (raw === undefined || raw === null || raw === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}
function combinedCartQuantity(cart, productId) {
  return (Array.isArray(cart) ? cart : [])
    .filter((entry) => Number(entry.productId ?? entry.id) === productId)
    .reduce((sum, entry) => sum + cartQuantity(entry.qty), 0);
}
function stockErrorMessage(entry) {
  return typeof entry === "string" ? entry : entry?.message || "";
}

function groupItems(cart) {
  const groups = new Map();
  for (const item of cart) {
    const key = item.farmer_name ? String(item.farmer_name) : "Other sellers";
    if (!groups.has(key)) groups.set(key, { name: key, items: [], farmerPublicId: item.farmer_public_id || null });
    groups.get(key).items.push(item);
  }
  return [...groups.values()];
}

export default function Cart({ cart, setCart, notice = "", user = null, unverified = false }) {
  const navigate = useNavigate();
  const [removingKeys, setRemovingKeys] = useState(() => new Set());
  const [stockBusyKeys, setStockBusyKeys] = useState(() => new Set());
  const [stockErrors, setStockErrors] = useState({});
  const [stockChecks, setStockChecks] = useState([]);
  const stockBusyRef = useRef(new Set());
  const removalTimersRef = useRef(new Map());
  const pendingFocusRef = useRef(new Map());
  const cartPageRef = useRef(null);
  const cartHeadingRef = useRef(null);
  const setCartRef = useRef(setCart);
  const { itemCount, subtotal, total } = cartTotals(cart);

  useEffect(() => {
    setCartRef.current = setCart;
  }, [setCart]);

  useEffect(() => {
    if (!stockChecks.length) return;
    const [check, ...rest] = stockChecks;
    setStockChecks(rest);
    const { key, productId, freshMax, freshPrice, name, unit } = check;
    const liveQty = combinedCartQuantity(cart, productId);
    setStockErrors((currentErrors) => {
      const currentEntry = currentErrors[key];
      const currentMessage = stockErrorMessage(currentEntry);
      if (liveQty < freshMax) {
        return currentMessage ? { ...currentErrors, [key]: "" } : currentErrors;
      }
      const message = `Only ${freshMax} ${unit} of ${name} available. Your cart already has ${liveQty}.`;
      if (currentEntry && typeof currentEntry === "object"
        && currentEntry.message === message
        && currentEntry.productId === productId
        && currentEntry.freshMax === freshMax) return currentErrors;
      return { ...currentErrors, [key]: { message, productId, freshMax } };
    });
    setCart((current) => {
      const currentQty = combinedCartQuantity(current, productId);
      return mergeCartProductLines(current, productId, Math.min(freshMax, currentQty + 1), { price: freshPrice, quantity: freshMax });
    });
  }, [stockChecks, cart, setCart]);

  useEffect(() => {
    setStockErrors((currentErrors) => {
      let changed = false;
      const next = {};
      for (const [key, entry] of Object.entries(currentErrors)) {
        if (entry && typeof entry === "object"
          && combinedCartQuantity(cart, entry.productId) < entry.freshMax) {
          changed = true;
          continue;
        }
        next[key] = entry;
      }
      return changed ? next : currentErrors;
    });
  }, [cart]);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending.size) return;
    const completedTargets = [];
    for (const [key, target] of [...pending]) {
      if (cart.some((item) => rowKey(item) === key)) continue;
      pending.delete(key);
      completedTargets.push(target);
    }
    if (!completedTargets.length) return;
    const page = cartPageRef.current;
    let focusTarget = null;
    for (let index = completedTargets.length - 1; index >= 0; index -= 1) {
      const target = completedTargets[index];
      const validTarget = target && target.isConnected && !target.disabled
        && !target.closest?.(".cart-row")?.classList.contains("is-removing")
        && page?.contains(target);
      if (validTarget) {
        focusTarget = target;
        break;
      }
    }
    (focusTarget || cartHeadingRef.current)?.focus();
  }, [cart, removingKeys]);

  // If the page unmounts mid-removal, commit pending removals instead of leaving
  // items that the user already confirmed as removed in the saved cart.
  useEffect(() => () => {
    const timers = removalTimersRef.current;
    const keys = [...timers.keys()];
    timers.forEach((timer) => window.clearTimeout(timer));
    timers.clear();
    if (keys.length) {
      setCartRef.current?.((current) => current.filter((item) => !keys.includes(rowKey(item))));
    }
  }, []);

  async function change(productId, item, key, delta) {
    if (productId === null) return;
    if (delta < 0) {
      setCart((current) => {
        const matching = current.filter((entry) => Number(entry.productId ?? entry.id) === productId);
        if (!matching.length) return current;
        const currentQty = matching.reduce((sum, entry) => sum + cartQuantity(entry.qty), 0);
        const nextQty = Math.max(1, currentQty + delta);
        if (matching.length === 1 && nextQty === Number(matching[0].qty)) return current;
        return mergeCartProductLines(current, productId, nextQty);
      });
      return;
    }
    if (stockBusyRef.current.has(key)) return;
    stockBusyRef.current.add(key);
    setStockBusyKeys((current) => new Set(current).add(key));
    setStockErrors((current) => ({ ...current, [key]: "" }));
    try {
      const result = await getProduct(productId);
      const fresh = result?.product;
      const invalid = (message) => {
        const validationError = new Error(message);
        validationError.cartValidation = true;
        return validationError;
      };
      if (!fresh || fresh.approved === false || fresh.available === false) {
        throw invalid("This offer is no longer available.");
      }
      if (Number(fresh.id) !== productId) {
        throw invalid("This offer is no longer available.");
      }
      const freshMax = stockLimit({ quantity: fresh.quantity, stock: fresh.stock });
      if (freshMax === null) throw invalid("Current stock could not be checked. Try again.");
      const freshPrice = validOfferPrice(fresh.price);
      if (freshPrice === null) throw invalid(`${fresh.name || item.name || "This item"} has no valid price right now.`);
      const name = fresh.name || item.name || "this item";
      const unit = fresh.unit || item.unit || "unit";
      if (freshMax <= 0) throw invalid(`${name} is out of stock.`);
      setStockChecks((current) => [...current, { key, productId, freshMax, freshPrice, name, unit }]);
    } catch (error) {
      setStockErrors((current) => ({
        ...current,
        [key]: error?.cartValidation || error?.status
          ? (error.message || "Unable to check current stock. Try again.")
          : "Could not check current stock. Try again.",
      }));
    } finally {
      stockBusyRef.current.delete(key);
      setStockBusyKeys((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }

  function remove(key, button) {
    if (removalTimersRef.current.has(key)) return;
    const page = cartPageRef.current;
    const removeButtons = page
      ? [...page.querySelectorAll(".cart-remove")].filter((candidate) => (
        !candidate.closest(".cart-row")?.classList.contains("is-removing")
      ))
      : [];
    const index = removeButtons.indexOf(button);
    const focusTarget = index === -1
      ? null
      : removeButtons[index + 1] || removeButtons[index - 1] || null;
    setRemovingKeys((current) => {
      const next = new Set(current);
      next.add(key);
      return next;
    });
    const timer = window.setTimeout(() => {
      removalTimersRef.current.delete(key);
      pendingFocusRef.current.delete(key);
      pendingFocusRef.current.set(key, focusTarget);
      setCart((current) => current.filter((item) => rowKey(item) !== key));
      setRemovingKeys((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }, 180);
    removalTimersRef.current.set(key, timer);
  }

  const groups = groupItems(cart);
  return <section ref={cartPageRef} className="content-page cart-page">
    <div className="store-heading"><div><p className="eyebrow">Your basket</p><h1 ref={cartHeadingRef} tabIndex={-1}>Your cart</h1><p>Review quantities, then continue to checkout.</p></div></div>
    {notice && <p className="state-warning" role="status">{notice}</p>}
    {cart.length === 0 ? <div className="empty-state empty-state--centered"><p>Your cart is empty. Browse products to start your order.</p><Link className="button-link" to="/store">Browse products</Link></div> : <>
      <div className="cart-layout">
        <div className="cart-list">
          {groups.map((group) => <section className="cart-group" key={group.name}>
            <div className="cart-group-heading"><strong>{group.name}</strong><span>{pluralize(cartTotals(group.items).itemCount, "item")}</span></div>
            {group.items.map((item) => {
              const productId = productIdOf(item);
              const key = rowKey(item);
              const invalid = productId === null;
              const unitPrice = cartUnitLabel(item);
              const profileHref = item.farmer_public_id ? farmerProfilePath(item.farmer_public_id) : "";
              const max = stockLimit(item);
              const quantity = cartQuantity(item.qty);
              const atMax = max !== null && quantity >= max;
              const stockBusy = stockBusyKeys.has(key);
              const stockError = stockErrorMessage(stockErrors[key]);
              const decreaseDisabled = invalid || quantity <= 1 || stockBusy;
              const increaseDisabled = invalid || atMax || stockBusy;
              return <article className={`cart-row${removingKeys.has(key) ? " is-removing" : ""}`} key={key} data-product-id={productId ?? ""}>
                <img className="cart-thumb" src={cartItemImage(item, API_BASE, origin)} alt="" width="64" height="64" loading="lazy" onError={(event) => { if (event.currentTarget.src !== FALLBACK_IMAGE) event.currentTarget.src = FALLBACK_IMAGE; }} />
                <div className="cart-row-info">
                  <h2>{profileHref && item.farmer_name ? <Link to={profileHref}>{item.name}</Link> : item.name}</h2>
                  <p className="cart-unit-price">{unitPrice || `₹${Number(item.price || 0).toFixed(2)} each`}</p>
                  {invalid && <p className="form-error">This saved item is no longer linked to a product. Remove it and add the current listing again.</p>}
                </div>
                <div className="cart-row-controls">
                  <div className="quantity-control-wrap">
                    <div className="quantity-control" role="group" aria-label={`Quantity for ${item.name}`}>
                      <button type="button" className="quantity-button quantity-button--decrease" aria-label={`Decrease quantity for ${item.name}`} onClick={() => change(productId, item, key, -1)} disabled={decreaseDisabled}>−</button>
                      <span className="quantity-value" key={`${key}-${quantity}`} aria-live="polite" aria-atomic="true">{quantity}</span>
                      <button type="button" className="quantity-button quantity-button--increase" aria-label={`Increase quantity for ${item.name}`} onClick={() => change(productId, item, key, 1)} disabled={increaseDisabled} aria-busy={stockBusy}>{stockBusy ? "…" : "+"}</button>
                    </div>
                    {max !== null && atMax && <span className="quantity-limit" role="status">{max === 0 ? "Out of stock" : `Max ${max} available`}</span>}
                    {stockError && <span className="form-error" role="alert">{stockError}</span>}
                  </div>
                  <strong>₹{cartLineTotal(item).toFixed(2)}</strong>
                  <button type="button" className="cart-remove" aria-label={`Remove ${item.name} from cart`} onClick={(event) => remove(key, event.currentTarget)}>Remove</button>
                </div>
              </article>;
            })}
          </section>)}
        </div>
        <aside className="cart-summary">
          <h2>Order summary</h2>
          <div className="summary-line"><span>Items</span><span>{itemCount}</span></div>
          <div className="summary-line"><span>Subtotal</span><span>₹{subtotal.toFixed(2)}</span></div>
          <div className="summary-line summary-total"><span>Estimated total</span><strong>₹{total.toFixed(2)}</strong></div>
          <p className="cart-summary-note">Final prices and delivery costs are confirmed at checkout.</p>
          <button className="primary-button" onClick={() => navigate("/checkout")}>Continue to checkout</button>
          <Link className="cart-summary-link text-link" to="/store">Continue shopping</Link>
        </aside>
      </div>
      <DeliveryCoveragePanel cart={cart} user={user} unverified={unverified} />
    </>}
  </section>;
}
