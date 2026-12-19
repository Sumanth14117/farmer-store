import { useEffect, useRef, useState } from "react";
import {
  createCustomerAddress,
  deleteCustomerAddress,
  getCustomerAddresses,
  updateCustomerAddress,
} from "./api";
import AccountLayout from "./AccountLayout";
import { validateAddress } from "./accountModel";
import { useAuth } from "./useAuth";

function emptyForm(user) {
  return {
    name: user?.name || "",
    phone: user?.phone || "",
    street: "",
    city: "",
    pincode: "",
    latitude: "",
    longitude: "",
    isDefault: false,
  };
}

function formFromAddress(address) {
  return {
    name: address.name || "",
    phone: address.phone || "",
    street: address.street || "",
    city: address.city || "",
    pincode: address.pincode || "",
    latitude: address.latitude ?? "",
    longitude: address.longitude ?? "",
    isDefault: Boolean(address.isDefault),
  };
}

function statusLabel(error, fallback) {
  return error?.message || fallback;
}

export default function AccountAddresses() {
  const { user } = useAuth();
  const [addresses, setAddresses] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(() => emptyForm(user));
  const [fieldErrors, setFieldErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [rowBusy, setRowBusy] = useState(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [deleteId, setDeleteId] = useState(null);
  const formRef = useRef(null);
  const mounted = useRef(true);

  async function loadAddresses() {
    setLoading(true);
    setLoadError("");
    try {
      const result = await getCustomerAddresses();
      if (!mounted.current) return;
      setAddresses(result.addresses || []);
    } catch (requestError) {
      if (mounted.current) setLoadError(statusLabel(requestError, "Unable to load your saved addresses."));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }

  async function reloadAddresses() {
    const result = await getCustomerAddresses();
    const next = result.addresses || [];
    if (!mounted.current) return next;
    setAddresses(next);
    return next;
  }

  useEffect(() => {
    mounted.current = true;
    loadAddresses();
    return () => { mounted.current = false; };
    // Address data is loaded for the signed-in session once on mount.
  }, []);

  function focusFirstField() {
    window.setTimeout(() => {
      formRef.current?.querySelector("input")?.focus();
    }, 0);
  }

  function openAddForm() {
    setEditingId(null);
    setForm(emptyForm(user));
    setFieldErrors({});
    setError("");
    setMessage("");
    setDeleteId(null);
    setFormOpen(true);
    focusFirstField();
  }

  function openEditForm(address) {
    setEditingId(address.id);
    setForm(formFromAddress(address));
    setFieldErrors({});
    setError("");
    setMessage("");
    setDeleteId(null);
    setFormOpen(true);
    focusFirstField();
  }

  function closeForm() {
    setFormOpen(false);
    setEditingId(null);
    setForm(emptyForm(user));
    setFieldErrors({});
    setError("");
  }

  function changeField(field, value) {
    setForm((current) => ({ ...current, [field]: value }));
    setFieldErrors((current) => {
      if (!current[field]) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
    setError("");
    setMessage("");
  }

  function payloadFromForm() {
    const payload = {
      name: form.name.trim(),
      phone: form.phone.trim(),
      street: form.street.trim(),
      city: form.city.trim(),
      pincode: form.pincode.trim(),
      isDefault: Boolean(form.isDefault),
    };
    const latitude = String(form.latitude ?? "").trim();
    const longitude = String(form.longitude ?? "").trim();
    if (latitude && longitude) {
      payload.latitude = Number(latitude);
      payload.longitude = Number(longitude);
    }
    return payload;
  }

  async function saveAddress(event) {
    event.preventDefault();
    if (busy) return;
    const errors = validateAddress(form);
    setFieldErrors(errors);
    if (Object.keys(errors).length) {
      setError("Check the highlighted address fields, then save again.");
      setMessage("");
      return;
    }
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const payload = payloadFromForm();
      const wasEditing = Boolean(editingId);
      if (wasEditing) await updateCustomerAddress(editingId, payload);
      else await createCustomerAddress(payload);
      await reloadAddresses();
      if (!mounted.current) return;
      setFormOpen(false);
      setEditingId(null);
      setForm(emptyForm(user));
      setFieldErrors({});
      setMessage(wasEditing ? "Address updated." : "Address saved.");
      setDeleteId(null);
    } catch (requestError) {
      setError(statusLabel(requestError, "Unable to save this address."));
    } finally {
      setBusy(false);
    }
  }

  async function makeDefault(address) {
    if (rowBusy) return;
    setRowBusy(address.id);
    setError("");
    setMessage("");
    try {
      await updateCustomerAddress(address.id, { isDefault: true });
      await reloadAddresses();
      if (!mounted.current) return;
      if (editingId === address.id) setForm((current) => ({ ...current, isDefault: true }));
      setMessage("Default address updated.");
    } catch (requestError) {
      setError(statusLabel(requestError, "Unable to update the default address."));
    } finally {
      if (mounted.current) setRowBusy(null);
    }
  }

  async function confirmDelete(address) {
    if (rowBusy) return;
    setRowBusy(address.id);
    setError("");
    setMessage("");
    try {
      await deleteCustomerAddress(address.id);
      await reloadAddresses();
      if (!mounted.current) return;
      if (editingId === address.id) closeForm();
      setDeleteId(null);
      setMessage("Address deleted.");
    } catch (requestError) {
      setError(statusLabel(requestError, "Unable to delete this address."));
    } finally {
      if (mounted.current) setRowBusy(null);
    }
  }

  const editingAddress = editingId ? addresses.find((address) => address.id === editingId) : null;

  return (
    <AccountLayout title="Saved addresses" description="Manage the delivery addresses saved to your account for faster checkout.">
      <div className="account-grid">
        <section className="account-card" aria-labelledby="address-list-heading">
          <div className="account-actions">
            <h2 id="address-list-heading">Your addresses</h2>
            <button type="button" className="primary-button" onClick={openAddForm} disabled={busy || loading}>
              Add address
            </button>
          </div>
          <aside className="address-coverage-note" aria-label="Delivery coverage information">
            <strong>Delivery coverage is checked for each farmer at checkout.</strong>
            <p>
              Your PIN or postal code format is validated here. Whether a farmer delivers to this address depends on their
              own delivery radius or supported PIN codes, and is confirmed against your cart at checkout. Pickup is shown
              there when delivery is not available.
            </p>
          </aside>
          {message && <p className="account-status is-success" role="status">{message}</p>}
          {error && !formOpen && <p className="account-error" role="alert">{error}</p>}

          {loading ? (
            <div className="account-loading-skeleton" role="status" aria-live="polite">
              <span aria-hidden="true" />
              <span aria-hidden="true" />
              <span className="sr-only">Loading saved addresses…</span>
            </div>
          ) : loadError ? (
            <div className="account-error" role="alert">
              <p>{loadError}</p>
              <div className="account-actions">
                <button type="button" className="secondary-button" onClick={loadAddresses}>Retry</button>
              </div>
            </div>
          ) : addresses.length === 0 ? (
            <div className="account-empty">
              <h2>No saved addresses yet</h2>
              <p>Add a delivery address now, and it will be ready when you check out.</p>
              <div className="account-actions">
                <button type="button" className="primary-button" onClick={openAddForm}>Add your first address</button>
              </div>
            </div>
          ) : (
            <ul className="address-list">
              {addresses.map((address) => (
                <li key={address.id}>
                  <article className={`address-card${address.isDefault ? " is-default" : ""}`} aria-labelledby={`address-name-${address.id}`}>
                    <div className="address-card-header">
                      <h3 id={`address-name-${address.id}`}>{address.name}</h3>
                      {address.isDefault && <span className="account-badge is-default">Default address</span>}
                    </div>
                    <p>{address.street}</p>
                    <p>{address.city} — {address.pincode}</p>
                    <p className="address-phone">{address.phone}</p>
                    {address.latitude !== null && address.longitude !== null && (
                      <p className="account-muted">Location coordinates saved for distance estimates.</p>
                    )}
                    {deleteId === address.id ? (
                      <div className="address-delete-confirm" role="group" aria-label={`Confirm deleting address for ${address.name}`}>
                        <p>Delete this address? Past orders keep their own delivery snapshot.</p>
                        <button type="button" className="danger-button" disabled={rowBusy === address.id} onClick={() => confirmDelete(address)}>
                          {rowBusy === address.id ? "Deleting…" : "Confirm delete"}
                        </button>
                        <button type="button" className="secondary-button" disabled={rowBusy === address.id} onClick={() => setDeleteId(null)}>
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <div className="address-card-actions">
                        <button type="button" className="secondary-button" onClick={() => openEditForm(address)} disabled={rowBusy !== null || busy}>
                          Edit
                        </button>
                        {!address.isDefault && (
                          <button type="button" className="secondary-button" onClick={() => makeDefault(address)} disabled={rowBusy !== null || busy}>
                            {rowBusy === address.id ? "Saving…" : "Set as default"}
                          </button>
                        )}
                        <button type="button" className="text-button" onClick={() => setDeleteId(address.id)} disabled={rowBusy !== null || busy}>
                          Delete
                        </button>
                      </div>
                    )}
                  </article>
                </li>
              ))}
            </ul>
          )}
        </section>

        {formOpen && (
          <section className="account-card" aria-labelledby="address-form-heading" ref={formRef}>
            <h2 id="address-form-heading">{editingId ? "Edit address" : "Add a new address"}</h2>
            <form className="account-form" onSubmit={saveAddress} noValidate>
              <div className="account-form-row">
                <div className="account-form">
                  <label htmlFor="address-name">Recipient name</label>
                  <input
                    id="address-name"
                    value={form.name}
                    onChange={(event) => changeField("name", event.target.value)}
                    autoComplete="name"
                    maxLength={100}
                    aria-invalid={Boolean(fieldErrors.name) || undefined}
                    aria-describedby={fieldErrors.name ? "address-name-error" : undefined}
                    disabled={busy}
                    required
                  />
                  {fieldErrors.name && <p id="address-name-error" className="account-field-error" role="alert">{fieldErrors.name}</p>}
                </div>
                <div className="account-form">
                  <label htmlFor="address-phone">Phone number</label>
                  <input
                    id="address-phone"
                    type="tel"
                    inputMode="tel"
                    value={form.phone}
                    onChange={(event) => changeField("phone", event.target.value)}
                    autoComplete="tel"
                    maxLength={20}
                    aria-invalid={Boolean(fieldErrors.phone) || undefined}
                    aria-describedby={fieldErrors.phone ? "address-phone-error" : "address-phone-hint"}
                    disabled={busy}
                    required
                  />
                  {fieldErrors.phone
                    ? <p id="address-phone-error" className="account-field-error" role="alert">{fieldErrors.phone}</p>
                    : <p id="address-phone-hint" className="field-hint">8–20 characters; spaces, +, -, ( ) are allowed.</p>}
                </div>
              </div>
              <div className="account-form">
                <label htmlFor="address-street">Street and house number</label>
                <input
                  id="address-street"
                  value={form.street}
                  onChange={(event) => changeField("street", event.target.value)}
                  autoComplete="street-address"
                  maxLength={240}
                  aria-invalid={Boolean(fieldErrors.street) || undefined}
                  aria-describedby={fieldErrors.street ? "address-street-error" : undefined}
                  disabled={busy}
                  required
                />
                {fieldErrors.street && <p id="address-street-error" className="account-field-error" role="alert">{fieldErrors.street}</p>}
              </div>
              <div className="account-form-row">
                <div className="account-form">
                  <label htmlFor="address-city">City</label>
                  <input
                    id="address-city"
                    value={form.city}
                    onChange={(event) => changeField("city", event.target.value)}
                    autoComplete="address-level2"
                    maxLength={100}
                    aria-invalid={Boolean(fieldErrors.city) || undefined}
                    aria-describedby={fieldErrors.city ? "address-city-error" : undefined}
                    disabled={busy}
                    required
                  />
                  {fieldErrors.city && <p id="address-city-error" className="account-field-error" role="alert">{fieldErrors.city}</p>}
                </div>
                <div className="account-form">
                  <label htmlFor="address-pincode">PIN / postal code</label>
                  <input
                    id="address-pincode"
                    value={form.pincode}
                    onChange={(event) => changeField("pincode", event.target.value)}
                    autoComplete="postal-code"
                    inputMode="text"
                    maxLength={12}
                    aria-invalid={Boolean(fieldErrors.pincode) || undefined}
                    aria-describedby={fieldErrors.pincode ? "address-pincode-error" : "address-pincode-hint"}
                    disabled={busy}
                    required
                  />
                  {fieldErrors.pincode
                    ? <p id="address-pincode-error" className="account-field-error" role="alert">{fieldErrors.pincode}</p>
                    : <p id="address-pincode-hint" className="field-hint">4–12 letters, digits, spaces or hyphens.</p>}
                </div>
              </div>
              <details>
                <summary>Coordinates (optional)</summary>
                <div className="account-form-row account-form-row--coords">
                  <div className="account-form">
                    <label htmlFor="address-latitude">Latitude</label>
                    <input
                      id="address-latitude"
                      type="number"
                      step="any"
                      min="-90"
                      max="90"
                      value={form.latitude}
                      onChange={(event) => changeField("latitude", event.target.value)}
                      aria-invalid={Boolean(fieldErrors.latitude) || undefined}
                      aria-describedby={fieldErrors.latitude ? "address-latitude-error" : undefined}
                      disabled={busy}
                    />
                    {fieldErrors.latitude && <p id="address-latitude-error" className="account-field-error" role="alert">{fieldErrors.latitude}</p>}
                  </div>
                  <div className="account-form">
                    <label htmlFor="address-longitude">Longitude</label>
                    <input
                      id="address-longitude"
                      type="number"
                      step="any"
                      min="-180"
                      max="180"
                      value={form.longitude}
                      onChange={(event) => changeField("longitude", event.target.value)}
                      aria-invalid={Boolean(fieldErrors.longitude) || undefined}
                      aria-describedby={fieldErrors.longitude ? "address-longitude-error" : undefined}
                      disabled={busy}
                    />
                    {fieldErrors.longitude && <p id="address-longitude-error" className="account-field-error" role="alert">{fieldErrors.longitude}</p>}
                  </div>
                </div>
                <p className="field-hint">Both values are required together. They are used only for delivery distance estimates.</p>
              </details>
              <label className="account-checkbox" htmlFor="address-default">
                <input
                  id="address-default"
                  type="checkbox"
                  checked={Boolean(form.isDefault) || Boolean(editingAddress?.isDefault)}
                  disabled={busy || Boolean(editingAddress?.isDefault)}
                  onChange={(event) => changeField("isDefault", event.target.checked)}
                />
                <span>
                  Set as default address
                  {editingAddress?.isDefault && <small className="account-muted"> Choose another address as default before removing this one.</small>}
                </span>
              </label>
              {error && <p className="account-error" role="alert">{error}</p>}
              <div className="account-actions">
                <button type="submit" className="primary-button" disabled={busy}>
                  {busy ? "Saving…" : "Save address"}
                </button>
                <button type="button" className="text-button" onClick={closeForm} disabled={busy}>
                  Cancel
                </button>
              </div>
            </form>
          </section>
        )}
      </div>
    </AccountLayout>
  );
}
