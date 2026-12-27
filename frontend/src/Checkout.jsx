import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  createCustomerAddress,
  deleteCustomerAddress,
  getCustomerAddresses,
  getDeliveryOptions,
  placeOrder,
  updateCustomerAddress,
  validateCoupon,
} from "./api";
import { clearCheckoutAttempt, getOrCreateCheckoutAttempt, isDefinitiveCheckoutFailure } from "./checkoutAttempt";
import { offlineCheckoutError } from "./checkoutOnline.js";
import { coverageStatus, farmerNameForGroup } from "./coverageModel.js";

const emptyAddress = { name: "", phone: "", street: "", city: "", pincode: "", latitude: "", longitude: "" };
export default function Checkout({ cart, setCart }) {
  const navigate = useNavigate();
  const [address, setAddress] = useState(emptyAddress);
  const [savedAddresses, setSavedAddresses] = useState([]);
  const [selectedAddressId, setSelectedAddressId] = useState("");
  const [addressDirty, setAddressDirty] = useState(false);
  const [defaultAddress, setDefaultAddress] = useState(false);
  const [addressBookError, setAddressBookError] = useState("");
  const [addressBusy, setAddressBusy] = useState(false);
  const [deliveryGroups, setDeliveryGroups] = useState(null);
  const [deliveryChoices, setDeliveryChoices] = useState({});
  const [deliveryBusy, setDeliveryBusy] = useState(false);
  const [zeroConfirmed, setZeroConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [couponCode, setCouponCode] = useState("");
  const [couponQuote, setCouponQuote] = useState(null);
  const [couponBusy, setCouponBusy] = useState(false);
  const [couponError, setCouponError] = useState("");
  const [online, setOnline] = useState(() => typeof navigator === "undefined" || navigator.onLine);
  const deliveryCheckRef = useRef(0);
  function applyDeliveryGroups(list) {
    setDeliveryGroups(list || []);
    const initialChoices = {};
    for (const group of list || []) {
      if (group.selectedMethod) for (const productId of group.productIds) initialChoices[productId] = group.selectedMethod;
    }
    setDeliveryChoices(initialChoices);
  }
  useEffect(() => {
    const goOnline = () => setOnline(true);
    const goOffline = () => setOnline(false);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    return () => { window.removeEventListener("online", goOnline); window.removeEventListener("offline", goOffline); };
  }, []);
  const estimate = cart.reduce((sum, item) => sum + Number(item.price || 0) * Number(item.qty || 0), 0);
  const items = useMemo(() => cart.map((item) => ({ productId: Number(item.productId ?? item.id), quantity: Number(item.qty) })), [cart]);
  const cartKey = JSON.stringify(items);
  const zeroCoordinates = address.latitude !== "" && address.longitude !== ""
    && Number(address.latitude) === 0 && Number(address.longitude) === 0;
  const choicesReady = deliveryGroups?.every(group => group.productIds.every(productId => deliveryChoices[productId])) || false;
  const isDemoCart = cart.some((item) => item?.is_demo || item?.farmer_is_demo);
  useEffect(() => {
    let active = true;
    getCustomerAddresses().then(result => {
      if (!active) return;
      const addresses = result.addresses || [];
      setSavedAddresses(addresses);
      const preferred = addresses.find(item => item.isDefault) || addresses[0];
      if (preferred) {
        setSelectedAddressId(String(preferred.id));
        setAddress({ ...preferred, latitude: preferred.latitude ?? "", longitude: preferred.longitude ?? "" });
        setAddressDirty(false);
      }
    }).catch(err => {
      if (active) setAddressBookError(err.message || "Saved addresses are unavailable; you can still enter a one-off address.");
    });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    setCouponQuote(null);
    setCouponError("");
    setDeliveryGroups(null);
    setDeliveryChoices({});
  }, [cartKey]);
  // Refresh coverage automatically for a saved address. Changing the address or
  // cart cancels older responses so stale coverage is never shown as current.
  useEffect(() => {
    if (!selectedAddressId || addressDirty || !cart.length) return undefined;
    const seq = deliveryCheckRef.current + 1;
    deliveryCheckRef.current = seq;
    let active = true;
    setDeliveryGroups(null);
    setDeliveryChoices({});
    setError("");
    setDeliveryBusy(true);
    getDeliveryOptions({ items, addressId: Number(selectedAddressId), demo: isDemoCart }).then((result) => {
      if (!active || deliveryCheckRef.current !== seq) return;
      applyDeliveryGroups(result.groups || []);
    }).catch((err) => {
      if (!active || deliveryCheckRef.current !== seq) return;
      setDeliveryGroups(null);
      setError(err.message || "Unable to check delivery options");
    }).finally(() => {
      if (active && deliveryCheckRef.current === seq) setDeliveryBusy(false);
    });
    return () => {
      active = false;
      if (deliveryCheckRef.current === seq) deliveryCheckRef.current += 1;
    };
  }, [cartKey, selectedAddressId, addressDirty, cart.length, items]);
  function handleChange(event) {
    setAddress((current) => ({ ...current, [event.target.name]: event.target.value }));
    setAddressDirty(true);
    setDeliveryGroups(null);
    setZeroConfirmed(false);
  }
  function selectedAddress(event) {
    const id = event.target.value;
    setSelectedAddressId(id);
    setDeliveryGroups(null);
    setDeliveryChoices({});
    setAddressDirty(false);
    setZeroConfirmed(false);
    const chosen = savedAddresses.find(item => String(item.id) === id);
    if (chosen) {
      setAddress({ ...chosen, latitude: chosen.latitude ?? "", longitude: chosen.longitude ?? "" });
      setDefaultAddress(Boolean(chosen.isDefault));
    } else {
      setAddress(emptyAddress);
      setDefaultAddress(false);
    }
  }
  function addressPayload() {
    return {
      name: address.name, phone: address.phone, street: address.street, city: address.city, pincode: address.pincode,
      ...(address.latitude !== "" ? { latitude: Number(address.latitude) } : {}),
      ...(address.longitude !== "" ? { longitude: Number(address.longitude) } : {}),
    };
  }
  async function saveAddress() {
    setAddressBusy(true);
    setAddressBookError("");
    try {
      const payload = { ...addressPayload(), isDefault: defaultAddress };
      const result = selectedAddressId
        ? await updateCustomerAddress(Number(selectedAddressId), payload)
        : await createCustomerAddress(payload);
      const refreshed = await getCustomerAddresses();
      setSavedAddresses(refreshed.addresses || []);
      setSelectedAddressId(String(result.address.id));
      setAddress({ ...result.address, latitude: result.address.latitude ?? "", longitude: result.address.longitude ?? "" });
      setAddressDirty(false);
      setDefaultAddress(Boolean(result.address.isDefault));
      setDeliveryGroups(null);
      setAddressBookError("Address saved securely.");
    } catch (err) {
      setAddressBookError(err.message || "Unable to save this address.");
    } finally { setAddressBusy(false); }
  }
  async function removeAddress() {
    if (!selectedAddressId) return;
    setAddressBusy(true);
    setAddressBookError("");
    try {
      await deleteCustomerAddress(Number(selectedAddressId));
      const refreshed = await getCustomerAddresses();
      const addresses = refreshed.addresses || [];
      setSavedAddresses(addresses);
      const preferred = addresses.find(item => item.isDefault);
      setSelectedAddressId(preferred ? String(preferred.id) : "");
      setAddress(preferred ? { ...preferred, latitude: preferred.latitude ?? "", longitude: preferred.longitude ?? "" } : emptyAddress);
      setAddressDirty(false);
      setDeliveryGroups(null);
      setDeliveryChoices({});
    } catch (err) {
      setAddressBookError(err.message || "Unable to delete this address.");
    } finally { setAddressBusy(false); }
  }
    async function checkDeliveryOptions(event) {
    event.preventDefault();
    const seq = deliveryCheckRef.current + 1;
    deliveryCheckRef.current = seq;
    setError("");
    setDeliveryBusy(true);
    try {
      const addressData = addressPayload();
      const result = await getDeliveryOptions({
        items,
        ...(selectedAddressId && !addressDirty ? { addressId: Number(selectedAddressId) } : { address: addressData }),
        demo: isDemoCart,
      });
      if (deliveryCheckRef.current !== seq) return;
      applyDeliveryGroups(result.groups || []);
    } catch (err) {
      if (deliveryCheckRef.current !== seq) return;
      setError(err.message || "Unable to check delivery options");
      setDeliveryGroups(null);
    } finally {
      if (deliveryCheckRef.current === seq) setDeliveryBusy(false);
    }
  }
  function chooseMethod(group, method) {
    setDeliveryChoices(current => {
      const next = { ...current };
      for (const productId of group.productIds) next[productId] = method;
      return next;
    });
  }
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
    const offlineError = offlineCheckoutError(online);
    if (offlineError) { setError(offlineError); return; }
    if (!cart.length) { setError("Your cart is empty."); return; }
    if (items.some((item) => !Number.isSafeInteger(item.productId) || item.productId <= 0)) { setError("Remove outdated saved items and add them again from the catalogue."); return; }
    if (!deliveryGroups || !choicesReady) { setError("Check delivery options and choose a method for each farmer group."); return; }
    if (zeroCoordinates && !zeroConfirmed) { setError("Confirm that the 0,0 coordinates are intentional before continuing."); return; }
    let idempotencyKey;
    try { idempotencyKey = getOrCreateCheckoutAttempt(); }
    catch (err) { setError(err.message); return; }
    setBusy(true);
    try {
      const result = await placeOrder({
        items,
        ...(selectedAddressId && !addressDirty ? { addressId: Number(selectedAddressId) } : { address: addressPayload() }),
        deliveryChoices,
        ...(couponQuote ? { couponCode: couponQuote.code } : {}),
      }, idempotencyKey, isDemoCart);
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
  const checkoutStep = deliveryGroups ? (choicesReady ? 3 : 2) : (selectedAddressId || address.street ? 2 : 1);
  return <section className="content-page checkout-page"><div className="store-heading"><div><p className="eyebrow">Secure checkout</p><h1>Checkout</h1><p>Confirm your address, choose delivery for each farmer, then place your order.</p></div></div>
    <form onSubmit={submit}>
      <div className="checkout-layout">
        <div className="checkout-main">
          <nav aria-label="Checkout steps"><ol className="checkout-steps"><li className={checkoutStep >= 1 ? "is-complete" : "is-current"}>Address</li><li className={checkoutStep === 2 ? "is-current" : checkoutStep > 2 ? "is-complete" : ""}>Delivery</li><li className={checkoutStep >= 3 ? "is-current" : ""}>Review and place order</li></ol></nav>
          <section className="checkout-card" aria-labelledby="address-heading">
            <div className="checkout-card-heading"><h2 id="address-heading">Delivery address</h2></div>
            <label>Saved delivery address<select value={selectedAddressId} onChange={selectedAddress}>
              <option value="">Enter a one-off address</option>
              {savedAddresses.map(saved => <option key={saved.id} value={saved.id}>{saved.name} — {saved.street}, {saved.city}{saved.isDefault ? " (default)" : ""}</option>)}
            </select></label>
            <fieldset className="address-form"><legend>Address details</legend>
              <label>Full name<input name="name" autoComplete="name" value={address.name} onChange={handleChange} required maxLength={100} /></label>
              <label>Phone number<input name="phone" autoComplete="tel" inputMode="tel" value={address.phone} onChange={handleChange} required maxLength={20} /></label>
              <label>Street and house number<input name="street" autoComplete="street-address" value={address.street} onChange={handleChange} required maxLength={240} /></label>
              <label>City<input name="city" autoComplete="address-level2" value={address.city} onChange={handleChange} required maxLength={100} /></label>
              <label>Postal code<input name="pincode" autoComplete="postal-code" value={address.pincode} onChange={handleChange} required maxLength={12} /></label>
              <details className="checkout-advanced"><summary>Coordinates and advanced details</summary><div className="checkout-advanced-body">
                <label>Latitude (optional)<input type="number" step="any" min="-90" max="90" name="latitude" value={address.latitude} onChange={handleChange} /></label>
                <label>Longitude (optional)<input type="number" step="any" min="-180" max="180" name="longitude" value={address.longitude} onChange={handleChange} /></label>
                <p className="muted">Coordinates are optional and are only used for delivery distance estimates.</p>
              </div></details>
            </fieldset>
            {zeroCoordinates && <div className="state-warning">
              <p>These coordinates are exactly 0,0. Confirm they are intentional; this location can be far from your actual address.</p>
              <label><input type="checkbox" checked={zeroConfirmed} onChange={event => setZeroConfirmed(event.target.checked)} /> I confirm these coordinates are intentional.</label>
            </div>}
            <div className="checkout-address-actions">
              <label><input type="checkbox" checked={defaultAddress} onChange={event => setDefaultAddress(event.target.checked)} /> Set as my default address</label>
              <button type="button" className="secondary-button" disabled={addressBusy} onClick={saveAddress}>{selectedAddressId ? "Save changes to address" : "Save address securely"}</button>
              {selectedAddressId && <button type="button" className="text-button" disabled={addressBusy} onClick={removeAddress}>Delete saved address</button>}
            </div>
            {addressBookError && <p className="muted" role="status">{addressBookError}</p>}
            <button type="button" className="secondary-button checkout-delivery-cta" disabled={deliveryBusy || (zeroCoordinates && !zeroConfirmed)} onClick={checkDeliveryOptions}>{deliveryBusy ? "Checking delivery…" : "Check delivery and pickup options"}</button>
          </section>

          {deliveryGroups && <section className="checkout-card delivery-results" aria-labelledby="delivery-heading">
            <div className="checkout-card-heading"><h2 id="delivery-heading">Delivery options by farmer</h2></div>
            {deliveryGroups.length > 1 && <p className="muted">Your cart has items from more than one farmer. Choose a fulfilment method for each farmer; delivery and pickup restrictions apply separately.</p>}
            {deliveryGroups.map((group, index) => {
              const status = coverageStatus(group);
              const activeMethod = deliveryChoices[group.productIds[0]] || group.selectedMethod;
              return <fieldset className="delivery-group" key={`group-${index}`}>
              <legend>{farmerNameForGroup(group, cart)} — {group.productIds.map((productId) => cart.find((item) => Number(item.productId ?? item.id) === Number(productId))?.name || "Product").join(", ")}</legend>
              <ul className="delivery-group-items">{group.productIds.map((productId) => { const item = cart.find((entry) => Number(entry.productId ?? entry.id) === Number(productId)); return <li key={productId}>{item?.name || "Product"}{item?.qty ? ` × ${item.qty}` : ""}</li>; })}</ul>
              {group.legacyUnconfigured && <p className="state-warning">Coverage is unknown for this existing farmer. You can still choose pickup if it is offered. Delivery distance and arrival time are not available.</p>}
              {!group.legacyUnconfigured && status.tone === "success" && <p className="state-success">Delivery is available to this address.{status.pickupAvailable ? " Pickup is also available." : ""}</p>}
              {!group.legacyUnconfigured && group.coverage === "outside" && <p className="state-warning">This address is outside delivery coverage. {status.pickupAvailable ? "Pickup is available from this farmer instead. " : "Pickup is not offered by this farmer. "}Select pickup if offered.</p>}
              {!group.legacyUnconfigured && !status.deliveryAvailable && group.coverage !== "outside" && <p className="state-warning">{status.title}. {status.pickupAvailable ? "Pickup is available from this farmer instead." : "Pickup is not offered by this farmer."}</p>}
              {status.availableMethods.length === 0 && <p className="state-error">No delivery or pickup method is available for this farmer at this address.</p>}
              <div className="delivery-methods">{group.availableMethods.map(method => <label className="delivery-method-option" key={method}>
                <input type="radio" name={`delivery-method-${index}`} checked={group.productIds.every(productId => deliveryChoices[productId] === method)} onChange={() => chooseMethod(group, method)} />
                {method === "delivery" ? "Delivery" : "Pickup"}
              </label>)}</div>
              {group.distanceMeters !== null && activeMethod === "delivery" && <p className="delivery-fact">{(group.distanceMeters / 1000).toFixed(1)} km straight-line distance; this is not road distance.</p>}
              {group.eta && activeMethod !== "pickup" && <p className="delivery-fact">Approximate delivery window (not guaranteed): {new Date(group.eta.earliestAt).toLocaleString()} – {new Date(group.eta.latestAt).toLocaleString()}</p>}
              {!group.eta && activeMethod === "delivery" && <p className="delivery-fact delivery-fact--muted">Estimated delivery time is unavailable for this address.</p>}
              {activeMethod === "pickup" && <p className="delivery-fact delivery-fact--muted">Pickup location and collection instructions will be shown on your order after you place it.</p>}
            </fieldset>;
            })}
          </section>}

          <section className="checkout-card" aria-labelledby="coupon-heading">
            <h2 id="coupon-heading">Coupon code</h2>
            <div className="coupon-entry-row"><label htmlFor="checkout-coupon">Enter a coupon code</label><input id="checkout-coupon" value={couponCode} onChange={(event) => { setCouponCode(event.target.value); setCouponQuote(null); setCouponError(""); }} maxLength={40} autoComplete="off" disabled={couponBusy || busy} /><button type="button" className="secondary-button" onClick={applyCoupon} disabled={couponBusy || busy || !couponCode.trim()}>{couponBusy ? "Checking…" : "Apply"}</button>{couponQuote && <button type="button" className="text-button" onClick={removeCoupon} disabled={busy}>Remove</button>}</div>
            <p className="muted">Coupons apply to eligible products only. Farmer-specific coupons exclude products from other farmers; final eligibility is checked again when you place the order.</p>
            {couponError && <p className="form-error" role="alert">{couponError}</p>}
            {couponQuote && <p className="farmer-notice" role="status">{couponQuote.code} applied. Eligible subtotal ₹{(couponQuote.eligibleSubtotalMinor / 100).toFixed(2)}; savings ₹{(couponQuote.discountMinor / 100).toFixed(2)}.</p>}
          </section>
        </div>

        <aside className="checkout-summary">
          <h2>Order summary</h2>
          <ul className="checkout-summary-list">{cart.map((item, index) => <li key={`${item.productId ?? item.id ?? item.name}-${index}`}><span>{item.name} × {item.qty}</span><span>₹{(Number(item.price || 0) * Number(item.qty || 0)).toFixed(2)}</span></li>)}</ul>
          {couponQuote ? <>
            <div className="summary-line"><span>Subtotal (server preview)</span><span>₹{(couponQuote.subtotalMinor / 100).toFixed(2)}</span></div>
            <div className="summary-line"><span>Coupon discount</span><span>−₹{(couponQuote.discountMinor / 100).toFixed(2)}</span></div>
            <div className="summary-line summary-total"><span>Estimated payable</span><strong>₹{(couponQuote.payableMinor / 100).toFixed(2)}</strong></div>
          </> : <div className="summary-line summary-total"><span>Estimated total</span><strong>₹{estimate.toFixed(2)}</strong></div>}
          <p className="cart-summary-note">Final prices and coupon eligibility are confirmed by the server when your order is placed.</p>
          <div className="payment-note"><strong>Payment</strong><span>Online payment is not available yet. No money is taken now; your order is saved and you can track it from your account.</span></div>
          {error && <p className="form-error" role="alert">{error}</p>}
          {!online && <p className="form-error" role="alert">You are offline. An order cannot be placed until the connection returns.</p>}
          <button className="primary-button" type="submit" disabled={busy || !online}>{busy ? "Placing order…" : "Place order"}</button>
        </aside>
      </div>
    </form>
  </section>;
}
