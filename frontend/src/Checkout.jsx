import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { placeOrder, validateCoupon } from "./api";
import { clearCheckoutAttempt, getOrCreateCheckoutAttempt, isDefinitiveCheckoutFailure } from "./checkoutAttempt";

const emptyAddress = { name: "", phone: "", street: "", city: "", pincode: "" };
export default function Checkout({ cart, setCart }) {
  const navigate = useNavigate();
  const [address, setAddress] = useState(emptyAddress);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [couponCode, setCouponCode] = useState("");
  const [couponQuote, setCouponQuote] = useState(null);
  const [couponBusy, setCouponBusy] = useState(false);
  const [couponError, setCouponError] = useState("");
  const estimate = cart.reduce((sum, item) => sum + Number(item.price || 0) * Number(item.qty || 0), 0);
  const items = useMemo(() => cart.map((item) => ({ productId: Number(item.productId ?? item.id), quantity: Number(item.qty) })), [cart]);
  const cartKey = JSON.stringify(items);
  useEffect(() => {
    setCouponQuote(null);
    setCouponError("");
  }, [cartKey]);
  function handleChange(event) { setAddress((current) => ({ ...current, [event.target.name]: event.target.value })); }
  async function applyCoupon(event) {
    event.preventDefault();
    setCouponBusy(true); setCouponError(""); setCouponQuote(null);
    try {
      const result = await validateCoupon({ code: couponCode, items });
      setCouponQuote(result.quote);
      setCouponCode(result.quote.code);
    } catch (err) {
      setCouponError(err.message || "Unable to validate this coupon.");
    } finally { setCouponBusy(false); }
  }
  function removeCoupon() {
    setCouponQuote(null); setCouponCode(""); setCouponError("");
  }
  async function submit(event) {
    event.preventDefault(); setError("");
    if (!cart.length) { setError("Your cart is empty."); return; }
    if (items.some((item) => !Number.isSafeInteger(item.productId) || item.productId <= 0)) { setError("Remove outdated saved items and add them again from the catalogue."); return; }
    let idempotencyKey;
    try { idempotencyKey = getOrCreateCheckoutAttempt(); }
    catch (err) { setError(err.message); return; }
    setBusy(true);
    try {
      const result = await placeOrder({ items, address, ...(couponQuote ? { couponCode: couponQuote.code } : {}) }, idempotencyKey);
      clearCheckoutAttempt();
      setCart([]);
      try { localStorage.removeItem("cart"); } catch { /* A confirmed order must still reach its success page. */ }
      navigate(`/success?id=${result.order.id}`, { replace: true, state: { order: result.order } });
    } catch (err) {
      if (isDefinitiveCheckoutFailure(err)) clearCheckoutAttempt();
      setError(err.message || "Unable to place order. Please try again. Retrying will reuse this checkout attempt.");
    }
    finally { setBusy(false); }
  }
  if (!cart.length) return <section className="content-page"><h1>Checkout</h1><p className="empty-state">Your cart is empty.</p></section>;
  return <section className="content-page checkout-page"><h1>Checkout</h1>
    <form onSubmit={submit}>
      <fieldset className="address-form"><legend>Delivery address</legend>
        <label>Full name<input name="name" autoComplete="name" value={address.name} onChange={handleChange} required maxLength={100} /></label>
        <label>Phone number<input name="phone" autoComplete="tel" inputMode="tel" value={address.phone} onChange={handleChange} required maxLength={20} /></label>
        <label>Street and house number<input name="street" autoComplete="street-address" value={address.street} onChange={handleChange} required maxLength={240} /></label>
        <label>City<input name="city" autoComplete="address-level2" value={address.city} onChange={handleChange} required maxLength={100} /></label>
        <label>Postal code<input name="pincode" autoComplete="postal-code" value={address.pincode} onChange={handleChange} required maxLength={12} /></label>
      </fieldset>
      <section className="coupon-entry" aria-labelledby="coupon-heading">
        <h2 id="coupon-heading">Coupon code</h2>
        <div className="coupon-entry-row"><label htmlFor="checkout-coupon">Enter a coupon code</label><input id="checkout-coupon" value={couponCode} onChange={(event) => { setCouponCode(event.target.value); setCouponQuote(null); setCouponError(""); }} maxLength={40} autoComplete="off" disabled={couponBusy || busy} /><button type="button" className="secondary-button" onClick={applyCoupon} disabled={couponBusy || busy || !couponCode.trim()}>{couponBusy ? "Checking…" : "Apply"}</button>{couponQuote && <button type="button" className="text-button" onClick={removeCoupon} disabled={busy}>Remove</button>}</div>
        <p className="muted">Coupons apply to eligible products only. Farmer-specific coupons exclude products from other farmers; final eligibility is checked again when you place the order.</p>
        {couponError && <p className="form-error" role="alert">{couponError}</p>}
        {couponQuote && <p className="farmer-notice" role="status">{couponQuote.code} applied. Eligible subtotal ₹{(couponQuote.eligibleSubtotalMinor / 100).toFixed(2)}; savings ₹{(couponQuote.discountMinor / 100).toFixed(2)}.</p>}
      </section>
      <div className="order-summary"><h2>Order summary</h2>{cart.map((item, index) => <div className="summary-line" key={`${item.productId ?? item.id ?? item.name}-${index}`}><span>{item.name} × {item.qty}</span><span>₹{(Number(item.price || 0) * Number(item.qty || 0)).toFixed(2)}</span></div>)}{couponQuote ? <><div className="summary-line"><span>Subtotal (server preview)</span><span>₹{(couponQuote.subtotalMinor / 100).toFixed(2)}</span></div><div className="summary-line"><span>Coupon discount</span><span>−₹{(couponQuote.discountMinor / 100).toFixed(2)}</span></div><div className="summary-line summary-total"><span>Estimated payable</span><strong>₹{(couponQuote.payableMinor / 100).toFixed(2)}</strong></div></> : <div className="summary-line summary-total"><span>Estimated total</span><strong>₹{estimate.toFixed(2)}</strong></div>}<p className="muted">Final prices and coupon eligibility are confirmed by the server when your order is placed.</p></div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <button className="primary-button" type="submit" disabled={busy}>{busy ? "Placing order…" : "Place order"}</button>
    </form>
  </section>;
}
