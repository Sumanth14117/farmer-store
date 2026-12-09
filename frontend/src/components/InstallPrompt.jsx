import { useEffect, useState } from "react";

// Captures the browser install prompt. It stays hidden when installation is not
// offered or when the application is already running in standalone mode.
export default function InstallPrompt() {
  const [event, setEvent] = useState(null);
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    const onPrompt = (promptEvent) => {
      promptEvent.preventDefault();
      setEvent(promptEvent);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    return () => window.removeEventListener("beforeinstallprompt", onPrompt);
  }, []);
  const standalone = typeof window !== "undefined" && window.matchMedia?.("(display-mode: standalone)").matches;
  if (!event || dismissed || standalone) return null;
  async function install() {
    event.prompt();
    try { await event.userChoice; } catch { /* the user can dismiss the prompt */ }
    setEvent(null);
  }
  return <div className="install-banner" role="region" aria-label="Install Farmer Store">
    <span>Install Farmer Store for quick access.</span>
    <button type="button" className="primary-button" onClick={install}>Install</button>
    <button type="button" className="offline-retry" onClick={() => setDismissed(true)}>Not now</button>
  </div>;
}
