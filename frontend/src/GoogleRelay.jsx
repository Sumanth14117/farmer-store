import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { API_BASE } from "./api";
import { buildRelayCallbackEndpoint, buildRelayRequestBody, parseRelayFragment, safeRelayRedirect } from "./googleRelayModel";

// Google returns to the backend host. That host sends the browser here with the
// OAuth result in the URL fragment. This page removes the fragment, then POSTs
// the values through the same-origin /api proxy so session cookies stay on the
// frontend origin and code/state never appear in a request URL.
export default function GoogleRelay() {
  const [relay] = useState(() => parseRelayFragment(window.location.hash));
  const [failed, setFailed] = useState(() => !relay);
  const submitted = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    const cleanUrl = `${window.location.pathname}${window.location.search}`;
    if (!window.location.hash) return;
    // Clear any sensitive fragment from browser history before any request,
    // including malformed fragments that may still contain a code.
    window.history.replaceState(null, "", cleanUrl);
    if (!relay || submitted.current) return;
    submitted.current = true;
    fetch(buildRelayCallbackEndpoint(API_BASE), {
      method: "POST",
      credentials: "include",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: buildRelayRequestBody(relay)
    }).then(async (response) => {
      if (!response.ok) throw new Error("relay failed");
      const data = await response.json();
      const next = safeRelayRedirect(data?.redirect);
      if (!next) throw new Error("invalid relay redirect");
      if (mounted.current) window.location.replace(next);
    }).catch(() => {
      if (mounted.current) setFailed(true);
    });
  }, [relay]);

  return (
    <main className="page-state" role={failed ? "alert" : "status"} data-google-relay={failed ? "error" : "loading"}>
      <p>{failed ? "Google sign-in could not be completed. Please try again." : "Completing your Google sign-in..."}</p>
      {failed && <p><Link to="/login">Return to sign in</Link></p>}
    </main>
  );
}
