import { useEffect, useState } from "react";
import { clearAccessToken, mfaCancelSetup, getSecurityEvents, getSessions, getVerificationStatus, mfaDisable, mfaSetup, mfaVerifyEnable, regenerateMfaRecoveryCodes, requestEmailChange, resendVerification, revokeOtherSessions, revokeSession, startGoogleReauth, updatePassword } from "./api";
import AuthPasswordField from "./AuthPasswordField";
function initialGoogleReauthProof() {
  if (typeof window === "undefined") return "";
  return window.location.hash.match(/^#google-reauth=([A-Za-z0-9_-]{32,200})$/)?.[1] || "";
}
function initialMfaProof() {
  if (typeof window === "undefined") return null;
  const match = window.location.hash.match(/^#mfa-reauth=([A-Za-z0-9_-]{32,200})&purpose=(mfa_setup|mfa_disable)$/);
  return match ? { proof: match[1], purpose: match[2] } : null;
}
function initialReauthMessage() {
  if (typeof window === "undefined") return "";
  const error = new URLSearchParams(window.location.search).get("error");
  if (error === "reauth_stale") return "Google did not confirm a recent sign-in. Sign in to your Google Account again, then immediately retry verification.";
  return error?.startsWith("reauth_")
    ? "Google verification did not complete. Please try again."
    : "";
}
export default function AccountSecurity() {
  const [status, setStatus] = useState(null);
  const [sessions, setSessions] = useState([]);
  const [events, setEvents] = useState([]);
  const [msg, setMsg] = useState(initialReauthMessage);
  const [newPassword, setNewPassword] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [mfaSetupPassword, setMfaSetupPassword] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [mfaCode, setMfaCode] = useState("");
  const [disableCode, setDisableCode] = useState("");
  const [disableWithRecovery, setDisableWithRecovery] = useState(false);
  const [mfaSecret, setMfaSecret] = useState("");
  const [mfaMessage, setMfaMessage] = useState("");
  const [mfaSetupBusy, setMfaSetupBusy] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState([]);
  const [googleReauthProof, setGoogleReauthProof] = useState(initialGoogleReauthProof);
  const [mfaProof, setMfaProof] = useState(initialMfaProof);
  const [signInRequired, setSignInRequired] = useState(false);
  const [regenerateCode, setRegenerateCode] = useState("");
  const [regenerateWithRecovery, setRegenerateWithRecovery] = useState(false);
  const [newRecoveryCodes, setNewRecoveryCodes] = useState([]);
  const [regenerating, setRegenerating] = useState(false);

  async function load() {
    try {
      const v = await getVerificationStatus();
      setStatus(v);
      setSessions((await getSessions()).sessions || []);
      setEvents((await getSecurityEvents()).events || []);
    } catch (e) { setMsg(e.message); }
  }
  useEffect(() => {
    if (initialGoogleReauthProof() || initialMfaProof()) {
      window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}`);
    }
    (async () => { await load(); })();
  }, []);

  async function changePassword(e) {
    e.preventDefault(); setMsg("");
    try {
      const body = { newPassword };
      if (status?.canSetPasswordWithGoogle) body.googleReauthProof = googleReauthProof;
      else body.currentPassword = currentPassword;
      await updatePassword(body);
      setMsg("Password changed."); setCurrentPassword(""); setNewPassword(""); setGoogleReauthProof(""); await load();
    }
    catch (err) { setMsg(err.message); }
  }
  async function changeEmail(e) {
    e.preventDefault(); setMsg("");
    try { await requestEmailChange({ newEmail, currentPassword }); setMsg("Verification sent to new email."); setNewEmail(""); await load(); }
    catch (err) { setMsg(err.message); }
  }
  async function setupMfa() {
    if (mfaSetupBusy || !status) return;
    setMfaMessage("");
    if (status.canSetPasswordWithGoogle && mfaProof?.purpose !== "mfa_setup") {
      setMfaMessage("Verify with Google before setting up MFA.");
      return;
    }
    if (!status.canSetPasswordWithGoogle && !mfaSetupPassword) {
      setMfaMessage("Enter your current password to set up MFA.");
      return;
    }
    setMfaSetupBusy(true);
    try {
      const d = await mfaSetup(status.canSetPasswordWithGoogle ? { googleReauthProof: mfaProof.proof } : { currentPassword: mfaSetupPassword });
      setMfaProof(null);
      setMfaSecret(d.secret);
      setMfaSetupPassword("");
      setMfaMessage("Add the setup secret to your authenticator, then confirm with a code.");
    } catch (e) { setMfaMessage(e.message || "MFA setup could not be started."); }
    finally { setMfaSetupBusy(false); }
  }
  async function cancelMfaSetup() {
    try { await mfaCancelSetup(); }
    catch (e) { setMfaMessage(e.message || "Unable to cancel setup."); return; }
    setMfaSecret("");
    setMfaSetupPassword("");
    setMfaCode("");
    setMfaMessage("");
  }
  async function confirmMfa(e) {
    e.preventDefault(); setMfaMessage("");
    try {
      const d = await mfaVerifyEnable({ code: mfaCode });
      setRecoveryCodes(d.recoveryCodes || []);
      setMfaSecret("");
      setMfaCode("");
      setMfaMessage("MFA enabled. Save your recovery codes, then sign in again with MFA.");
      setSignInRequired(true);
      clearAccessToken({ broadcast: false });
    } catch (e) { setMfaMessage(e.message || "MFA could not be enabled."); }
  }
  async function disableMfa(e) {
    e.preventDefault(); setMfaMessage("");
    try {
      const verification = disableWithRecovery ? { recoveryCode: disableCode } : { code: disableCode };
      await mfaDisable(status?.canSetPasswordWithGoogle
        ? { googleReauthProof: mfaProof?.purpose === "mfa_disable" ? mfaProof.proof : "", ...verification }
        : { currentPassword, ...verification });
      setMfaProof(null); setMfaMessage("MFA disabled."); setDisableCode(""); setCurrentPassword(""); await load();
    }
    catch (e) { setMfaMessage(e.message || "MFA could not be disabled."); }
  }
  async function regenerateCodes(e) {
    e.preventDefault();
    if (regenerating) return;
    setRegenerating(true);
    setNewRecoveryCodes([]);
    setMfaMessage("");
    try {
      const data = await regenerateMfaRecoveryCodes(regenerateWithRecovery
        ? { recoveryCode: regenerateCode } : { code: regenerateCode });
      if (!Array.isArray(data.recoveryCodes) || data.recoveryCodes.length === 0) {
        throw new Error("Recovery codes were not received.");
      }
      setNewRecoveryCodes(data.recoveryCodes);
      setMfaMessage("New recovery codes generated. Save them offline now.");
    } catch (error) {
      setMfaMessage(error.status >= 400 && error.status < 500 ? error.message
        : "Delivery could not be confirmed. Previous codes may be invalid. Verify again to generate a new set.");
    } finally {
      setRegenerateCode("");
      setRegenerating(false);
    }
  }

  return (
    <div className="content-page account-security-page">
      <h1>Account security</h1>
      {msg && <p role="status">{msg}</p>}
      <section>
        <h2>Verification</h2>
        <p>Email verified: {status?.emailVerified ? "Yes" : "No"}</p>
        <button onClick={() => resendVerification().then(() => setMsg("Verification email sent.")).catch(e => setMsg(e.message))}>Resend verification</button>
      </section>
      <section>
        <h2>Change password</h2>
        {status?.canSetPasswordWithGoogle && <>
          <p>This account uses Google sign-in. Verify with Google again before creating a password.</p>
          <button type="button" onClick={() => startGoogleReauth().catch(e => setMsg(e.message || "Google verification could not start"))}>Verify with Google</button>
          {googleReauthProof && <p role="status">Google verification complete. You can set a password now.</p>}
        </>}
        <form onSubmit={changePassword}>
          {!status?.canSetPasswordWithGoogle && <AuthPasswordField id="security-current-password" label="Current password" autoComplete="current-password" value={currentPassword} onChange={e => setCurrentPassword(e.target.value)} />}
          <AuthPasswordField id="security-new-password" label="New password" autoComplete="new-password" value={newPassword} onChange={e => setNewPassword(e.target.value)} />
          <button type="submit" disabled={Boolean(status?.canSetPasswordWithGoogle && !googleReauthProof)}>{status?.canSetPasswordWithGoogle ? "Set password" : "Change password"}</button>
        </form>
      </section>
      <section>
        <h2>Change email</h2>
        <form onSubmit={changeEmail}>
          <label>New email <input type="email" value={newEmail} onChange={e => setNewEmail(e.target.value)} /></label>
          <AuthPasswordField id="security-email-current-password" label="Current password" autoComplete="current-password" value={currentPassword} onChange={e => setCurrentPassword(e.target.value)} />
          <button type="submit">Change email</button>
        </form>
      </section>
      <section>
        <h2>Sessions</h2>
        <button onClick={() => revokeOtherSessions().then(load)}>Revoke other sessions</button>
        <ul>
          {sessions.map(s => (
            <li key={s.id}>{s.device} {s.isCurrent ? "(current session)" : ""} {s.revoked ? "(revoked)" : ""} {!s.isCurrent && !s.revoked && <button onClick={() => revokeSession(s.id).then(load)}>Revoke</button>}</li>
          ))}
        </ul>
      </section>
      <section>
        <h2>MFA</h2>
        {signInRequired ? <>
          <p role="status">{mfaMessage}</p>
          <p>Recovery codes (shown once):</p>
          <ul>{recoveryCodes.map(c => <li key={c}>{c}</li>)}</ul>
          <button type="button" onClick={() => {
            clearAccessToken();
            window.dispatchEvent(new Event("auth:expired"));
            window.location.assign("/login");
          }}>Continue to sign in</button>
        </> : <>
        {status?.canSetPasswordWithGoogle
          ? <div>
              <p>Verify your Google identity recently before setting up or disabling MFA. Google may reuse an existing sign-in. If verification fails, sign in to Google again and retry immediately.</p>
              <button type="button" onClick={() => startGoogleReauth(status.mfaEnabled ? "mfa_disable" : "mfa_setup").catch(e => setMfaMessage(e.message))}>Verify with Google for MFA</button>
              {mfaProof && <p role="status">Google verification complete.</p>}
            </div>
          : <AuthPasswordField id="security-mfa-setup-password" label="MFA setup current password" autoComplete="current-password" value={mfaSetupPassword} onChange={e => setMfaSetupPassword(e.target.value)} />}
        <button type="button" onClick={setupMfa} disabled={!status || status.mfaEnabled || mfaSetupBusy || Boolean(status.canSetPasswordWithGoogle && mfaProof?.purpose !== "mfa_setup")}>{mfaSetupBusy ? "Starting setup…" : "Setup MFA"}</button>
        {!status && <p>Account status is unavailable until security settings load. <button type="button" onClick={load}>Retry</button></p>}
        {mfaMessage && <p role="status">{mfaMessage}</p>}
        {mfaSecret && <p>Secret: {mfaSecret}</p>}
        {mfaSecret && <button type="button" onClick={cancelMfaSetup}>Cancel MFA setup</button>}
        <form onSubmit={confirmMfa}>
          <label>Code <input value={mfaCode} onChange={e => setMfaCode(e.target.value)} /></label>
          <button type="submit">Confirm enable</button>
        </form>
        <form onSubmit={disableMfa}>
          {!status?.canSetPasswordWithGoogle && <AuthPasswordField id="security-disable-password" label="Current password" autoComplete="current-password" value={currentPassword} onChange={e => setCurrentPassword(e.target.value)} />}
          <label>{disableWithRecovery ? "Recovery code" : "Authenticator code"} <input value={disableCode} onChange={e => setDisableCode(e.target.value)} /></label>
          <button type="button" onClick={() => { setDisableWithRecovery(!disableWithRecovery); setDisableCode(""); }}>
            {disableWithRecovery ? "Use authenticator code" : "Use recovery code"}
          </button>
          <button type="submit" disabled={Boolean(status?.canSetPasswordWithGoogle && mfaProof?.purpose !== "mfa_disable")}>Disable MFA</button>
        </form>
        {status?.mfaEnabled && <form onSubmit={regenerateCodes}>
          <h3>Regenerate recovery codes</h3>
          <p>Verify with an unused authenticator code or recovery code. Regeneration immediately invalidates all previous codes. If delivery fails, verify again with your authenticator to generate another set.</p>
          <p>If both your authenticator and recovery codes are lost, follow the documented account-recovery process.</p>
          <label>{regenerateWithRecovery ? "Recovery code" : "Authenticator code"}
            <input autoComplete="off" value={regenerateCode} onChange={e => setRegenerateCode(e.target.value)} required />
          </label>
          <button type="button" onClick={() => { setRegenerateWithRecovery(!regenerateWithRecovery); setRegenerateCode(""); }}>
            {regenerateWithRecovery ? "Use authenticator code" : "Use recovery code"}
          </button>
          <button type="submit" disabled={regenerating}>{regenerating ? "Generating…" : "Generate new codes"}</button>
          {newRecoveryCodes.length > 0 && <><p>Save these codes now. They cannot be retrieved later.</p>
            <ul>{newRecoveryCodes.map(code => <li key={code}>{code}</li>)}</ul></>}
        </form>}
        </>}
      </section>
      <section>
        <h2>Security events</h2>
        <ul>{events.map((e, i) => <li key={i}>{e.event_type} {e.created_at}</li>)}</ul>
      </section>
    </div>
  );
}
