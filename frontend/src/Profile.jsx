import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  clearAccessToken,
  getProfile,
  resendVerification,
  startGoogleLink,
  unlinkGoogle,
  updatePassword,
  updateProfile,
} from "./api";
import AuthPasswordField from "./AuthPasswordField";
import AccountLayout from "./AccountLayout";
import { validateProfile } from "./accountModel";
import { useAuth } from "./useAuth";

const EMPTY_FORM = { name: "", phone: "", image: "" };

function formFromUser(user) {
  return {
    name: user?.name || "",
    phone: user?.phone || "",
    image: user?.profile_image_url || "",
  };
}

function roleLabel(role) {
  if (role === "farmer") return "Farmer";
  if (role === "admin") return "Administrator";
  if (role === "customer") return "Customer";
  return role || "Customer";
}

function memberSince(value) {
  if (!value) return "Not available";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Not available";
  return date.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
}

function initials(name) {
  return String(name || "Account").trim().split(/\s+/).slice(0, 2).map((part) => part.charAt(0).toUpperCase()).join("") || "A";
}

export default function Profile() {
  const { setUser } = useAuth();
  const [profile, setProfile] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [form, setForm] = useState(EMPTY_FORM);
  const [savedForm, setSavedForm] = useState(EMPTY_FORM);
  const [fieldErrors, setFieldErrors] = useState({});
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileError, setProfileError] = useState("");
  const [profileMessage, setProfileMessage] = useState("");
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordError, setPasswordError] = useState("");
  const [passwordMessage, setPasswordMessage] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [googleBusy, setGoogleBusy] = useState(false);
  const [googleError, setGoogleError] = useState("");
  const [googleMessage, setGoogleMessage] = useState("");
  const [googleLinkPassword, setGoogleLinkPassword] = useState("");
  const [showGoogleLinkForm, setShowGoogleLinkForm] = useState(false);
  const [verificationBusy, setVerificationBusy] = useState(false);
  const [verificationError, setVerificationError] = useState("");
  const [verificationMessage, setVerificationMessage] = useState("");
  const [imageBroken, setImageBroken] = useState(false);
  const mounted = useRef(true);

  const applyProfile = useCallback((next) => {
    setProfile(next);
    const nextForm = formFromUser(next);
    setForm(nextForm);
    setSavedForm(nextForm);
    setFieldErrors({});
    setImageBroken(false);
  }, []);

  const loadProfile = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const data = await getProfile();
      if (!mounted.current) return;
      setUser(data.user);
      applyProfile(data.user);
    } catch (error) {
      if (mounted.current) setLoadError(error.message || "Unable to load your profile.");
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [applyProfile, setUser]);

  useEffect(() => {
    mounted.current = true;
    loadProfile();
    return () => { mounted.current = false; };
  }, [loadProfile]);

  const dirty = useMemo(() => (
    form.name !== savedForm.name || form.phone !== savedForm.phone || form.image !== savedForm.image
  ), [form, savedForm]);

  function changeField(field, value) {
    setForm((current) => ({ ...current, [field]: value }));
    setFieldErrors((current) => {
      if (!current[field]) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
    setProfileError("");
    setProfileMessage("");
  }

  function cancelProfileEdit() {
    setForm(savedForm);
    setFieldErrors({});
    setProfileError("");
    setProfileMessage("Unsaved profile changes were discarded.");
  }

  async function saveProfile(event) {
    event.preventDefault();
    if (profileBusy || !dirty) return;
    const errors = validateProfile(form);
    setFieldErrors(errors);
    if (Object.keys(errors).length) {
      setProfileError("Fix the highlighted fields, then save again.");
      setProfileMessage("");
      return;
    }
    setProfileBusy(true);
    setProfileError("");
    setProfileMessage("");
    try {
      const data = await updateProfile({
        name: form.name.trim(),
        phone: form.phone.trim(),
        profile_image_url: form.image.trim(),
      });
      setUser(data.user);
      applyProfile(data.user);
      setProfileMessage("Profile saved.");
    } catch (error) {
      setProfileError(error.message || "Unable to save profile.");
    } finally {
      setProfileBusy(false);
    }
  }

  async function savePassword(event) {
    event.preventDefault();
    if (passwordBusy) return;
    if (!newPassword) {
      setPasswordError("Enter a new password.");
      return;
    }
    setPasswordBusy(true);
    setPasswordError("");
    setPasswordMessage("");
    try {
      await updatePassword({
        ...(profile?.has_password ? { currentPassword } : {}),
        newPassword,
      });
      setCurrentPassword("");
      setNewPassword("");
      const data = await getProfile();
      setUser(data.user);
      setProfile(data.user);
      // Refresh only the overview flags; unsaved profile edits in the other form stay intact.
      setPasswordMessage(profile?.has_password
        ? "Password changed. Other sessions were signed out."
        : "Password added. You can now sign in with your email and password.");
    } catch (error) {
      setPasswordError(error.message || "Unable to update password.");
    } finally {
      setPasswordBusy(false);
    }
  }

  async function toggleGoogle() {
    if (googleBusy) return;
    setGoogleBusy(true);
    setGoogleError("");
    setGoogleMessage("");
    if (profile?.google_linked) {
      try {
        await unlinkGoogle();
        clearAccessToken();
        setUser(null);
        window.location.assign("/login");
      } catch (error) {
        setGoogleError(error.message || "Unable to unlink Google account.");
      } finally {
        setGoogleBusy(false);
      }
      return;
    }
    try {
      await startGoogleLink(googleLinkPassword);
      setGoogleLinkPassword("");
    } catch (error) {
      setGoogleError(error.message || "Google account linking could not start.");
    } finally {
      setGoogleBusy(false);
    }
  }

  async function sendVerification() {
    if (verificationBusy) return;
    setVerificationBusy(true);
    setVerificationError("");
    setVerificationMessage("");
    try {
      await resendVerification();
      setVerificationMessage("Verification email sent. Check your inbox for the link.");
    } catch (error) {
      setVerificationError(error.message || "Unable to resend the verification email.");
    } finally {
      setVerificationBusy(false);
    }
  }

  const displayImage = profile?.profile_image_url && !imageBroken;

  return (
    <AccountLayout title="Your profile" description="Review your account details and update the information used for orders.">
      {loading && !profile ? (
        <div className="account-loading-skeleton" role="status" aria-live="polite">
          <span aria-hidden="true" />
          <span aria-hidden="true" />
          <span aria-hidden="true" />
          <span className="sr-only">Loading your profile…</span>
        </div>
      ) : loadError && !profile ? (
        <div className="account-error" role="alert">
          <p>{loadError}</p>
          <div className="account-actions">
            <button type="button" className="secondary-button" onClick={loadProfile}>Retry</button>
          </div>
        </div>
      ) : profile && (
        <div className="account-grid account-grid--profile">
          <div className="account-grid">
            <section className="account-card account-overview" aria-labelledby="account-overview-heading">
              <div className="account-identity">
                <span className="account-avatar" aria-hidden="true">
                  {displayImage ? (
                    <img src={profile.profile_image_url} alt="" onError={() => setImageBroken(true)} />
                  ) : initials(profile.name)}
                </span>
                <div>
                  <h2 id="account-overview-heading">{profile.name || "Farmer Store customer"}</h2>
                  <span className="account-badge">{roleLabel(profile.role)}</span>
                </div>
              </div>
              <dl className="account-facts">
                <div>
                  <dt>Email address</dt>
                  <dd>
                    <span>{profile.email}</span>
                    <span className={`account-badge ${profile.email_verified ? "is-verified" : "is-warning"}`}>
                      {profile.email_verified ? "Verified" : "Not verified"}
                    </span>
                    {!profile.email_verified && (
                      <small>Verify your email to unlock checkout and saved addresses.</small>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Phone number</dt>
                  <dd>
                    <span>{profile.phone || "Not added"}</span>
                    <span className="account-badge">{profile.phone ? "Added" : "Not added"}</span>
                    <small>Phone verification is not available yet. We use this number only on delivery addresses.</small>
                  </dd>
                </div>
                <div>
                  <dt>Member since</dt>
                  <dd>{memberSince(profile.created_at)}</dd>
                </div>
              </dl>
              {!profile.email_verified && (
                <>
                  <div className="account-actions">
                    <button type="button" className="secondary-button" disabled={verificationBusy} onClick={sendVerification}>
                      {verificationBusy ? "Sending…" : "Resend verification email"}
                    </button>
                  </div>
                  {verificationMessage && <p className="account-status is-success" role="status">{verificationMessage}</p>}
                  {verificationError && <p className="account-error" role="alert">{verificationError}</p>}
                </>
              )}
              <p className="account-muted">
                Email changes, two-factor authentication, active sessions and sign-in history are managed in{" "}
                <Link to="/account-security">Account security</Link>.
              </p>
            </section>

            <section className="account-card" aria-labelledby="profile-edit-heading">
              <h2 id="profile-edit-heading">Edit profile</h2>
              <p className="account-muted">Name and phone are shown to the farmer on your orders. Your email address and role cannot be changed here.</p>
              <form className="account-form" onSubmit={saveProfile} noValidate>
                <div className="account-form-row">
                  <div className="account-form">
                    <label htmlFor="profile-name">Display name</label>
                    <input
                      id="profile-name"
                      value={form.name}
                      onChange={(event) => changeField("name", event.target.value)}
                      autoComplete="name"
                      maxLength={100}
                      aria-invalid={Boolean(fieldErrors.name) || undefined}
                      aria-describedby={fieldErrors.name ? "profile-name-error" : undefined}
                      disabled={profileBusy}
                      required
                    />
                    {fieldErrors.name && <p id="profile-name-error" className="account-field-error" role="alert">{fieldErrors.name}</p>}
                  </div>
                  <div className="account-form">
                    <label htmlFor="profile-phone">Phone number</label>
                    <input
                      id="profile-phone"
                      type="tel"
                      inputMode="tel"
                      value={form.phone}
                      onChange={(event) => changeField("phone", event.target.value)}
                      autoComplete="tel"
                      maxLength={30}
                      aria-invalid={Boolean(fieldErrors.phone) || undefined}
                      aria-describedby={fieldErrors.phone ? "profile-phone-error" : "profile-phone-hint"}
                      disabled={profileBusy}
                    />
                    {fieldErrors.phone
                      ? <p id="profile-phone-error" className="account-field-error" role="alert">{fieldErrors.phone}</p>
                      : <p id="profile-phone-hint" className="field-hint">Optional. Digits, spaces, +, -, ( ) and . are accepted.</p>}
                  </div>
                </div>
                <label htmlFor="profile-image">Profile image URL (HTTPS)</label>
                <input
                  id="profile-image"
                  type="url"
                  value={form.image}
                  onChange={(event) => changeField("image", event.target.value)}
                  autoComplete="photo"
                  maxLength={2048}
                  placeholder="https://example.com/photo.jpg"
                  aria-invalid={Boolean(fieldErrors.image) || undefined}
                  aria-describedby={fieldErrors.image ? "profile-image-error" : "profile-image-hint"}
                  disabled={profileBusy}
                />
                {fieldErrors.image
                  ? <p id="profile-image-error" className="account-field-error" role="alert">{fieldErrors.image}</p>
                  : <p id="profile-image-hint" className="field-hint">Leave blank to use your initials. Only secure HTTPS links are accepted.</p>}
                {profileError && <p className="account-error" role="alert">{profileError}</p>}
                {profileMessage && <p className="account-status is-success" role="status">{profileMessage}</p>}
                <div className="account-actions">
                  <button type="submit" className="primary-button" disabled={profileBusy || !dirty}>
                    {profileBusy ? "Saving…" : "Save profile"}
                  </button>
                  <button type="button" className="text-button" disabled={profileBusy || !dirty} onClick={cancelProfileEdit}>
                    Cancel
                  </button>
                </div>
              </form>
            </section>
          </div>

          <div className="account-grid">
            <section className="account-card" aria-labelledby="profile-password-heading">
              <h2 id="profile-password-heading">{profile.has_password ? "Change password" : "Email password"}</h2>
              {!profile.has_password && profile.google_linked ? (
                <>
                  <p className="account-muted">This account signs in with Google. Verify with Google again in Account security before adding an email password.</p>
                  <div className="account-link-row"><Link to="/account-security">Go to Account security</Link></div>
                </>
              ) : (
                <form className="account-form" onSubmit={savePassword} noValidate>
                  {profile.has_password && (
                    <AuthPasswordField
                      id="profile-current-password"
                      label="Current password"
                      autoComplete="current-password"
                      value={currentPassword}
                      onChange={(event) => setCurrentPassword(event.target.value)}
                    />
                  )}
                  <AuthPasswordField
                    id="profile-new-password"
                    label={profile.has_password ? "New password" : "New password"}
                    autoComplete="new-password"
                    value={newPassword}
                    onChange={(event) => setNewPassword(event.target.value)}
                    minLength={15}
                    hint="Use at least 15 characters. Common passwords are blocked."
                  />
                  {passwordError && <p className="account-error" role="alert">{passwordError}</p>}
                  {passwordMessage && <p className="account-status is-success" role="status">{passwordMessage}</p>}
                  <div className="account-actions">
                    <button type="submit" className="primary-button" disabled={passwordBusy}>
                      {passwordBusy ? "Saving…" : profile.has_password ? "Change password" : "Add password"}
                    </button>
                  </div>
                </form>
              )}
            </section>

            <section className="account-card" aria-labelledby="profile-google-heading">
              <h2 id="profile-google-heading">Google sign-in</h2>
              <p className="account-muted">
                {profile.google_linked
                  ? "Google is linked to this account. You can use it to sign in."
                  : "Verify your current password before linking Google. Linking signs out existing sessions."}
              </p>
              {googleError && <p className="account-error" role="alert">{googleError}</p>}
              {googleMessage && <p className="account-status is-success" role="status">{googleMessage}</p>}
              {showGoogleLinkForm && !profile.google_linked ? (
                <form onSubmit={(event) => { event.preventDefault(); void toggleGoogle(); }}>
                  <AuthPasswordField label="Current password" autoComplete="current-password" value={googleLinkPassword}
                    onChange={(event) => setGoogleLinkPassword(event.target.value)} />
                  <div className="account-actions">
                    <button type="submit" className="secondary-button" disabled={googleBusy || !googleLinkPassword}>Continue to Google</button>
                    <button type="button" className="secondary-button" onClick={() => { setShowGoogleLinkForm(false); setGoogleLinkPassword(""); }}>Cancel</button>
                  </div>
                </form>
              ) : <div className="account-actions">
                <button type="button" className="secondary-button" disabled={googleBusy} onClick={() => profile.google_linked ? void toggleGoogle() : setShowGoogleLinkForm(true)}>
                  {googleBusy ? (profile.google_linked ? "Unlinking…" : "Opening Google…") : profile.google_linked ? "Unlink Google" : "Link Google"}
                </button>
              </div>}
            </section>

            <section className="account-card" aria-labelledby="profile-security-heading">
              <h2 id="profile-security-heading">Account protection</h2>
              <p className="account-muted">
                Two-factor authentication: <strong>{profile.mfa_enabled ? "Enabled" : "Not enabled"}</strong>
              </p>
              <div className="account-link-row">
                <Link to="/account-security">Manage security, sessions and email</Link>
              </div>
            </section>
          </div>
        </div>
      )}
    </AccountLayout>
  );
}
