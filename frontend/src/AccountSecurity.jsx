import { useEffect, useState } from "react";
import { getSecurityEvents, getSessions, getVerificationStatus, mfaDisable, mfaSetup, mfaVerifyEnable, requestEmailChange, resendVerification, revokeOtherSessions, revokeSession, startGoogleReauth, updatePassword } from "./api";
import AuthPasswordField from "./AuthPasswordField";
function initialGoogleReauthProof() {
  if (typeof window === "undefined") return "";
  return window.location.hash.match(/^#google-reauth=([A-Za-z0-9_-]{32,200})$/)?.[1] || "";
}
function initialReauthMessage() {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.search).get("error")?.startsWith("reauth_")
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
  const [mfaSecret, setMfaSecret] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState([]);
  const [googleReauthProof, setGoogleReauthProof] = useState(initialGoogleReauthProof);

  async function load() {
    try {
      const v = await getVerificationStatus();
      setStatus(v);
      setSessions((await getSessions()).sessions || []);
      setEvents((await getSecurityEvents()).events || []);
    } catch (e) { setMsg(e.message); }
  }
  useEffect(() => {
    if (initialGoogleReauthProof()) {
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
    setMsg("");
    if (!mfaSetupPassword) {
      setMsg("Enter your current password to set up MFA.");
      return;
    }
    try {
      const d = await mfaSetup({ currentPassword: mfaSetupPassword });
      setMfaSecret(d.secret);
      setMfaSetupPassword("");
      setMsg("Scan secret then confirm with code.");
    } catch (e) { setMsg(e.message); }
  }
  function cancelMfaSetup() {
    setMfaSecret("");
    setMfaSetupPassword("");
    setMfaCode("");
    setMsg("");
  }
  async function confirmMfa(e) {
    e.preventDefault(); setMsg("");
    try {
      const d = await mfaVerifyEnable({ code: mfaCode });
      setRecoveryCodes(d.recoveryCodes || []);
      setMfaSecret("");
      setMfaCode("");
      setMsg("MFA enabled.");
      await load();
    } catch (e) { setMsg(e.message); }
  }
  async function disableMfa(e) {
    e.preventDefault(); setMsg("");
    try { await mfaDisable({ currentPassword, code: mfaCode }); setMsg("MFA disabled."); setMfaCode(""); await load(); }
    catch (e) { setMsg(e.message); }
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
        <AuthPasswordField id="security-mfa-setup-password" label="MFA setup current password" autoComplete="current-password" value={mfaSetupPassword} onChange={e => setMfaSetupPassword(e.target.value)} />
        <button onClick={setupMfa}>Setup MFA</button>
        {mfaSecret && <p>Secret: {mfaSecret}</p>}
        {mfaSecret && <button type="button" onClick={cancelMfaSetup}>Cancel MFA setup</button>}
        <form onSubmit={confirmMfa}>
          <label>Code <input value={mfaCode} onChange={e => setMfaCode(e.target.value)} /></label>
          <button type="submit">Confirm enable</button>
        </form>
        <form onSubmit={disableMfa}>
          <AuthPasswordField id="security-disable-password" label="Current password" autoComplete="current-password" value={currentPassword} onChange={e => setCurrentPassword(e.target.value)} />
          <label>Code <input value={mfaCode} onChange={e => setMfaCode(e.target.value)} /></label>
          <button type="submit">Disable MFA</button>
        </form>
        {recoveryCodes.length > 0 && <div><p>Recovery codes (shown once):</p><ul>{recoveryCodes.map(c => <li key={c}>{c}</li>)}</ul></div>}
      </section>
      <section>
        <h2>Security events</h2>
        <ul>{events.map((e, i) => <li key={i}>{e.event_type} {e.created_at}</li>)}</ul>
      </section>
    </div>
  );
}
