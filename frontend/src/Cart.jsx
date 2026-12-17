import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { pluralize } from "./pluralize.js";
import { API_BASE } from "./api.js";
import { FALLBACK_IMAGE, cartItemImage } from "./imageUrlModel.js";
import { cartUnitLabel } from "./marketplaceModel";
import { farmerProfilePath } from "./farmerProfileModel";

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

function groupItems(cart) {
  const groups = new Map();
  for (const item of cart) {
    const key = item.farmer_name ? String(item.farmer_name) : "Other sellers";
    if (!groups.has(key)) groups.set(key, { name: key, items: [], farmerPublicId: item.farmer_public_id || null });
    groups.get(key).items.push(item);
  }
  return [...groups.values()];
}

export default function Cart({ cart, setCart, notice = "" }) {
  const navigate = useNavigate();
  const [removing, setRemoving] = useState(null);
  const total = cart.reduce((sum, item) => sum + Number(item.price || 0) * Number(item.qty || 0), 0);
  function change(productId, item, key, delta) {
    if (productId === null) return;
    if (delta < 0) {
      if (Number(item.qty) <= 1) return remove(key);
    }
    setCart((current) => current.map((entry) => Number(entry.productId ?? entry.id) === productId ? { ...entry, qty: Number(entry.qty) + delta } : entry).filter((entry) => entry.qty > 0));
  }
  function remove(key) {
    setRemoving(key);
    window.setTimeout(() => {
      setCart((current) => current.filter((item) => rowKey(item) !== key));
      setRemoving(null);
    }, 180);
  }
  const groups = groupItems(cart);
  return <section className="content-page cart-page">
    <div className="store-heading"><div><p className="eyebrow">Your basket</p><h1>Your cart</h1><p>Review quantities, then continue to checkout.</p></div></div>
    {notice && <p className="state-warning" role="status">{notice}</p>}
    {cart.length === 0 ? <div className="empty-state empty-state--centered"><p>Your cart is empty. Browse products to start your order.</p><Link className="button-link" to="/store">Browse products</Link></div> : <>
      <div className="cart-layout">
        <div className="cart-list">
          {groups.map((group) => <section className="cart-group" key={group.name}>
            <div className="cart-group-heading"><strong>{group.name}</strong><span>{pluralize(group.items.reduce((count, item) => count + (Number(item.qty) || 0), 0), "item")}</span></div>
            {group.items.map((item) => {
              const productId = productIdOf(item);
              const key = rowKey(item);
              const invalid = productId === null;
              const unitPrice = cartUnitLabel(item);
              const profileHref = item.farmer_public_id ? farmerProfilePath(item.farmer_public_id) : "";
              return <article className={`cart-row${removing === key ? " is-removing" : ""}`} key={key}>
                <img className="cart-thumb" src={cartItemImage(item, API_BASE, origin)} alt="" width="64" height="64" loading="lazy" onError={(event) => { if (event.currentTarget.src !== FALLBACK_IMAGE) event.currentTarget.src = FALLBACK_IMAGE; }} />
                <div className="cart-row-info">
                  <h2>{profileHref && item.farmer_name ? <Link to={profileHref}>{item.name}</Link> : item.name}</h2>
                  <p className="cart-unit-price">{unitPrice || `₹${Number(item.price || 0).toFixed(2)} each`}</p>
                  {invalid && <p className="form-error">This saved item is no longer linked to a product. Remove it and add the current listing again.</p>}
                </div>
                <div className="cart-row-controls">
                  <div className="quantity-control"><button aria-label={`Decrease ${item.name}`} onClick={() => change(productId, item, key, -1)} disabled={invalid}>−</button><span>{item.qty}</span><button aria-label={`Increase ${item.name}`} onClick={() => change(productId, item, key, 1)} disabled={invalid}>+</button></div>
                  <strong>₹{(Number(item.price || 0) * Number(item.qty || 0)).toFixed(2)}</strong>
                  <button type="button" className="cart-remove" aria-label={`Remove ${item.name} from cart`} onClick={() => remove(key)}>Remove</button>
                </div>
              </article>;
            })}
          </section>)}
        </div>
        <aside className="cart-summary">
          <h2>Order summary</h2>
          <div className="summary-line"><span>Subtotal</span><span>₹{total.toFixed(2)}</span></div>
          <div className="summary-line summary-total"><span>Estimated total</span><strong>₹{total.toFixed(2)}</strong></div>
          <p className="cart-summary-note">Final prices and delivery costs are confirmed at checkout.</p>
          <button className="primary-button" onClick={() => navigate("/checkout")}>Continue to checkout</button>
          <Link className="cart-summary-link text-link" to="/store">Continue shopping</Link>
        </aside>
      </div>
    </>}
  </section>;
}
