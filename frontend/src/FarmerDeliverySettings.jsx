import { useEffect, useState } from "react";
import { getFarmerDeliverySettings, saveFarmerDeliverySettings } from "./api";

const blankSettings = {
  configured: false,
  deliveryEnabled: false,
  pickupEnabled: false,
  coverageMode: "radius",
  radiusMeters: "",
  supportedPinCodes: [],
  serviceLatitude: "",
  serviceLongitude: "",
  preparationMinMinutes: "",
  preparationMaxMinutes: "",
  pickupAddress: "",
  pickupInstructions: "",
  deliveryLocationConsent: false,
};

function displaySettings(value) {
  return {
    ...blankSettings,
    ...value,
    radiusMeters: value.radiusMeters ?? "",
    supportedPinCodes: Array.isArray(value.supportedPinCodes) ? value.supportedPinCodes : [],
    serviceLatitude: value.serviceLatitude ?? "",
    serviceLongitude: value.serviceLongitude ?? "",
    preparationMinMinutes: value.preparationMinMinutes ?? "",
    preparationMaxMinutes: value.preparationMaxMinutes ?? "",
  };
}

export default function FarmerDeliverySettings({ standalone = false } = {}) {
  const Heading = standalone ? "h1" : "h2";
  const [settings, setSettings] = useState(blankSettings);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [zeroConfirmed, setZeroConfirmed] = useState(false);
  const [pinsText, setPinsText] = useState("");
  const [pickupAttempted, setPickupAttempted] = useState(false);

  const pickupErrors = {};
  if (settings.pickupEnabled) {
    if (!String(settings.pickupAddress || "").trim()) pickupErrors.pickupAddress = "Pickup address is required when pickup is enabled.";
    if (!String(settings.pickupInstructions || "").trim()) pickupErrors.pickupInstructions = "Pickup instructions are required when pickup is enabled.";
  }

  useEffect(() => {
    let active = true;
    getFarmerDeliverySettings().then(result => {
      if (!active) return;
      setSettings(displaySettings(result.settings || blankSettings));
      setPinsText((result.settings?.supportedPinCodes || []).join("\n"));
    }).catch(err => {
      if (active) setError(err.message || "Unable to load delivery settings");
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  function change(event) {
    const { name, type, checked, value } = event.target;
    setSettings(current => ({ ...current, [name]: type === "checkbox" ? checked : value }));
    if (name === "serviceLatitude" || name === "serviceLongitude") setZeroConfirmed(false);
  }

  async function submit(event) {
    event.preventDefault();
    if (zeroCoordinates && !zeroConfirmed) {
      setError("Confirm that the 0,0 service-point coordinates are intentional.");
      return;
    }
    if (Object.keys(pickupErrors).length) {
      setPickupAttempted(true);
      setError(Object.values(pickupErrors)[0]);
      return;
    }
    setError("");
    setNotice("");
    setSaving(true);
    const pins = pinsText.split(/[\s,;]+/).filter(Boolean);
    const body = {
      deliveryEnabled: settings.deliveryEnabled,
      pickupEnabled: settings.pickupEnabled,
      coverageMode: settings.deliveryEnabled ? settings.coverageMode : null,
      radiusMeters: settings.deliveryEnabled && settings.coverageMode === "radius" ? Number(settings.radiusMeters) : null,
      supportedPinCodes: settings.deliveryEnabled && settings.coverageMode === "pincode" ? pins : [],
      serviceLatitude: settings.serviceLatitude === "" ? null : Number(settings.serviceLatitude),
      serviceLongitude: settings.serviceLongitude === "" ? null : Number(settings.serviceLongitude),
      preparationMinMinutes: Number(settings.preparationMinMinutes),
      preparationMaxMinutes: Number(settings.preparationMaxMinutes),
      pickupAddress: settings.pickupEnabled ? String(settings.pickupAddress).trim() : settings.pickupAddress,
      pickupInstructions: settings.pickupEnabled ? String(settings.pickupInstructions).trim() : settings.pickupInstructions,
      deliveryLocationConsent: settings.deliveryLocationConsent,
    };
    try {
      const result = await saveFarmerDeliverySettings(body);
      setSettings(current => ({ ...current, ...result.settings }));
      setNotice("Delivery settings saved.");
    } catch (err) {
      setError(err.message || "Unable to save delivery settings");
    } finally { setSaving(false); }
  }

  const zeroCoordinates = settings.serviceLatitude !== "" && settings.serviceLongitude !== ""
    && Number(settings.serviceLatitude) === 0 && Number(settings.serviceLongitude) === 0;

  return <section className={`tracking-section farmer-delivery-settings${standalone ? " farmer-delivery-settings--standalone" : ""}`}>
    <Heading>Delivery and pickup settings</Heading>
    <p>These private settings are used only to validate checkout and share the destination with your assigned orders. Existing farmers remain unconfigured until they save settings.</p>
    {loading ? <p className="page-state" role="status">Loading delivery settings…</p> : <form className="farmer-delivery-form" onSubmit={submit}>
      <label className="checkbox-row"><input type="checkbox" name="deliveryEnabled" checked={settings.deliveryEnabled} onChange={change} /> Offer delivery</label>
      <label className="checkbox-row"><input type="checkbox" name="pickupEnabled" checked={settings.pickupEnabled} onChange={change} /> Offer customer pickup</label>
      {settings.deliveryEnabled && <>
        <label>Coverage method<select name="coverageMode" value={settings.coverageMode} onChange={change}>
          <option value="radius">Service radius</option><option value="pincode">Supported PIN codes</option>
        </select></label>
        {settings.coverageMode === "radius" ? <>
          <label>Service radius (metres)<input type="number" min="1" max="500000" step="1" name="radiusMeters" value={settings.radiusMeters} onChange={change} required /></label>
          <label>Private service-point latitude<input type="number" min="-90" max="90" step="any" name="serviceLatitude" value={settings.serviceLatitude} onChange={change} required /></label>
          <label>Private service-point longitude<input type="number" min="-180" max="180" step="any" name="serviceLongitude" value={settings.serviceLongitude} onChange={change} required /></label>
        </> : <>
          <label>Supported six-digit PIN codes<textarea name="supportedPinCodes" value={pinsText} onChange={event => setPinsText(event.target.value)} placeholder="Enter PIN codes separated by lines or spaces" required /></label>
          <p className="muted">A private service point is optional for PIN coverage. Distance and ETA remain unavailable unless both locations are known.</p>
          <label>Optional private service-point latitude<input type="number" min="-90" max="90" step="any" name="serviceLatitude" value={settings.serviceLatitude} onChange={change} /></label>
          <label>Optional private service-point longitude<input type="number" min="-180" max="180" step="any" name="serviceLongitude" value={settings.serviceLongitude} onChange={change} /></label>
        </>}
      </>}
      {zeroCoordinates && <div className="state-warning">
        <p>The coordinates are 0,0. Confirm these are intentional before saving.</p>
        <label className="checkbox-row"><input type="checkbox" checked={zeroConfirmed} onChange={event => setZeroConfirmed(event.target.checked)} /> I confirm these coordinates are intentional.</label>
      </div>}
      <label>Minimum preparation time (minutes)<input type="number" min="1" max="10080" step="1" name="preparationMinMinutes" value={settings.preparationMinMinutes} onChange={change} required /></label>
      <label>Maximum preparation time (minutes)<input type="number" min="1" max="10080" step="1" name="preparationMaxMinutes" value={settings.preparationMaxMinutes} onChange={change} required /></label>
      {settings.pickupEnabled && <>
        <label>Private pickup location<input maxLength="240" name="pickupAddress" value={settings.pickupAddress} onChange={change} aria-required="true" aria-invalid={pickupAttempted && Boolean(pickupErrors.pickupAddress)} /></label>
        {pickupAttempted && pickupErrors.pickupAddress && <p className="state-error" role="alert">{pickupErrors.pickupAddress}</p>}
        <label>Pickup instructions<textarea maxLength="500" name="pickupInstructions" value={settings.pickupInstructions} onChange={change} aria-required="true" aria-invalid={pickupAttempted && Boolean(pickupErrors.pickupInstructions)} /></label>
        {pickupAttempted && pickupErrors.pickupInstructions && <p className="state-error" role="alert">{pickupErrors.pickupInstructions}</p>}
      </>}
      <label className="checkbox-row"><input type="checkbox" name="deliveryLocationConsent" checked={settings.deliveryLocationConsent} onChange={change} required />
        I consent to using this private location to validate delivery coverage and provide order estimates.
      </label>
      {error && <p className="state-error" role="alert">{error}</p>}
      {notice && <p className="state-success" role="status">{notice}</p>}
      <button className="primary-button" type="submit" disabled={saving || zeroCoordinates && !zeroConfirmed}>{saving ? "Saving…" : "Save delivery settings"}</button>
    </form>}
  </section>;
}
