import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { API_BASE } from "./api.js";
import { FALLBACK_IMAGE, cartItemImage } from "./imageUrlModel.js";

const origin = typeof window !== "undefined" ? window.location.origin : undefined;

// Legacy cart rows may predate product-backed line items and carry no usable
// product ID. Give every row a stable identity so removal animation and React
// keys never depend on the (possibly missing) product ID.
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
  return <section className="content-page"><h1>Your cart</h1>
    {notice && <p className="state-warning" role="status">{notice}</p>}
    {cart.length === 0 ? <div className="empty-state">Your cart is empty. <Link to="/store">Browse products</Link></div> : <>
      <div className="cart-list">{cart.map((item) => {
        const productId = productIdOf(item);
        const key = rowKey(item);
        const invalid = productId === null;
        return <article className={`cart-row${removing === key ? " is-removing" : ""}`} key={key}>
          <img className="cart-thumb" src={cartItemImage(item, API_BASE, origin)} alt="" width="64" height="64" loading="lazy" onError={(event) => { if (event.currentTarget.src !== FALLBACK_IMAGE) event.currentTarget.src = FALLBACK_IMAGE; }} />
          <div><h2>{item.name}</h2><p>₹{Number(item.price || 0).toFixed(2)} each</p>{invalid && <p className="form-error">This saved item is no longer linked to a product. Remove it and add the current listing again.</p>}</div>
          <div className="quantity-control"><button aria-label={`Decrease ${item.name}`} onClick={() => change(productId, item, key, -1)} disabled={invalid}>−</button><span>{item.qty}</span><button aria-label={`Increase ${item.name}`} onClick={() => change(productId, item, key, 1)} disabled={invalid}>+</button></div>
          <strong>₹{(Number(item.price || 0) * Number(item.qty || 0)).toFixed(2)}</strong>
          <button type="button" className="cart-remove" aria-label={`Remove ${item.name} from cart`} onClick={() => remove(key)}>Remove</button>
        </article>;
      })}</div>
      <div className="cart-total"><span>Estimated total</span><strong>₹{total.toFixed(2)}</strong></div>
      <button className="primary-button" onClick={() => navigate("/checkout")}>Continue to checkout</button>
    </>}
  </section>;
}
