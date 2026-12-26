/* eslint-disable react-hooks/set-state-in-effect */
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { getCustomerAddresses, getDeliveryOptions } from "./api";
import { COVERAGE_AUTHORITY_NOTE, coverageStatus, farmerNameForGroup } from "./coverageModel";

export default function DeliveryCoveragePanel({ cart, user, unverified = false }) {
  const cartKey = useMemo(
    () => JSON.stringify((cart || []).map((item) => ({ productId: Number(item.productId ?? item.id), quantity: Number(item.qty) }))),
    [cart],
  );
  const eligibleCustomer = Boolean(user && user.role === "customer" && !unverified);
  const [addresses, setAddresses] = useState([]);
  const [addressesLoaded, setAddressesLoaded] = useState(false);
  const [addressBookError, setAddressBookError] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [groups, setGroups] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const requestRef = useRef(0);
  const cartRef = useRef(cart);
  useEffect(() => {
    cartRef.current = cart;
  }, [cart]);

  useEffect(() => {
    if (!eligibleCustomer) return undefined;
    let active = true;
    getCustomerAddresses().then((result) => {
      if (!active) return;
      const list = Array.isArray(result.addresses) ? result.addresses : [];
      setAddresses(list);
      setAddressesLoaded(true);
      const preferred = list.find((entry) => entry.isDefault) || list[0];
      setSelectedId(preferred ? String(preferred.id) : "");
    }).catch((err) => {
      if (!active) return;
      setAddressBookError(err.message || "Saved addresses are unavailable.");
      setAddressesLoaded(true);
    });
    return () => { active = false; };
  }, [eligibleCustomer]);

  useEffect(() => {
    const currentCart = cartRef.current || [];
    if (!eligibleCustomer || !selectedId || currentCart.length === 0) {
      setGroups(null);
      setLoading(false);
      return undefined;
    }
    const seq = requestRef.current + 1;
    requestRef.current = seq;
    let active = true;
    setGroups(null);
    setError("");
    setLoading(true);
    const items = currentCart.map((item) => ({ productId: Number(item.productId ?? item.id), quantity: Number(item.qty) }));
    getDeliveryOptions({ items, addressId: Number(selectedId) }).then((result) => {
      if (!active || requestRef.current !== seq) return;
      setGroups(Array.isArray(result.groups) ? result.groups : []);
    }).catch((err) => {
      if (!active || requestRef.current !== seq) return;
      setGroups(null);
      setError(err.message || "Unable to check delivery and pickup availability.");
    }).finally(() => {
      if (active && requestRef.current === seq) setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [eligibleCustomer, selectedId, cartKey, reloadKey]);

  function changeAddress(event) {
    if (event.target.value === selectedId) return;
    requestRef.current += 1;
    setGroups(null);
    setError("");
    setSelectedId(event.target.value);
  }

  if (!user) {
    return <section className="tracking-section delivery-coverage-panel" aria-labelledby="coverage-heading">
      <h2 id="coverage-heading">Delivery and pickup availability</h2>
      <p className="muted">Sign in as a customer and save an address to check delivery and pickup availability before checkout. <Link to="/login?returnTo=%2Fcart">Sign in</Link></p>
    </section>;
  }
  if (user.role !== "customer") {
    return null;
  }
  if (unverified) {
    return <section className="tracking-section delivery-coverage-panel" aria-labelledby="coverage-heading">
      <h2 id="coverage-heading">Delivery and pickup availability</h2>
      <p className="state-warning">Verify your email address to check delivery and pickup availability for your saved addresses.</p>
    </section>;
  }

  const statuses = Array.isArray(groups) ? groups.map((group) => ({ group, name: farmerNameForGroup(group, cart), status: coverageStatus(group) })) : [];
  return <section className="tracking-section delivery-coverage-panel" aria-labelledby="coverage-heading">
    <h2 id="coverage-heading">Delivery and pickup availability</h2>
    <p className="muted">Choose a saved address to preview which fulfilment methods each farmer offers. The server confirms eligibility again at checkout.</p>
    {addressBookError && <p className="state-error" role="alert">{addressBookError}</p>}
    {!addressesLoaded && !addressBookError && <p className="page-state" role="status">Loading saved addresses…</p>}
    {addressesLoaded && addresses.length === 0 && <div className="empty-state">
      <p>Save a delivery address to check delivery and pickup availability before checkout.</p>
      <Link className="button-link" to="/account/addresses">Add an address</Link>
    </div>}
    {addresses.length > 0 && <>
      <label className="coverage-address-field">Check coverage for saved address
        <select value={selectedId} onChange={changeAddress}>
          {addresses.map((entry) => <option key={entry.id} value={entry.id}>{entry.name} — {entry.street}, {entry.city} {entry.pincode}{entry.isDefault ? " (default)" : ""}</option>)}
        </select>
      </label>
      <Link className="text-link coverage-address-link" to="/account/addresses">Choose another address</Link>
      {loading && <p className="page-state" role="status">Checking delivery and pickup availability…</p>}
      {error && <div className="state-error" role="alert"><p>{error}</p><button type="button" className="secondary-button" onClick={() => setReloadKey((value) => value + 1)}>Try again</button></div>}
      {groups && statuses.length === 0 && <p className="empty-state">No delivery or pickup options are available for this cart at the selected address.</p>}
      {statuses.length > 0 && <div className="coverage-groups">{statuses.map(({ name, status }, index) => <article className={`coverage-group coverage-group--${status.tone}`} key={`coverage-${index}`}>
        <h3>{name}</h3>
        <p className="coverage-group-title"><strong>{status.title}</strong></p>
        <ul className="coverage-group-details">{status.details.map((detail) => <li key={detail}>{detail}</li>)}</ul>
      </article>)}</div>}
      {statuses.length > 1 && <p className="muted">This cart has items from more than one farmer. Delivery and pickup availability is checked separately for each farmer.</p>}
      <p className="muted coverage-authority-note">{COVERAGE_AUTHORITY_NOTE}</p>
    </>}
  </section>;
}
