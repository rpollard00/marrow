import { bool, defineFacet, plugin, Translations } from "@earendil-works/pi-roam/v1";
import { SwitchRow } from "@earendil-works/pi-roam/v1/web";
import { preferenceView, type PreferenceControlProps } from "@earendil-works/pi-roam/v1/web/preferences";
import { useEffect, useState } from "react";

const labs = plugin("marrow.labs");
const messages = labs.messages({ en: { group: "Labs", title: "Native Blood UI (Experimental)" } });
const native = labs.preference("native", { version: 1, schema: bool(), default: false });
type Mode = "native" | "webview";

async function preference(mode?: Mode): Promise<Mode> {
  const token = sessionStorage.getItem("pi-roam.page-sign-in");
  if (!token) throw new Error("Sign in to manage Labs.");
  const response = await fetch("/_pi-roam/prefs/ui", {
    method: mode ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: mode && JSON.stringify({ ui_mode: mode }),
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Could not access desktop preferences.");
  return (await response.json()).ui_mode;
}

function NativeSwitch({ label }: PreferenceControlProps) {
  const [mode, setMode] = useState<Mode>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { void preference().then(setMode, e => setError(e.message)); }, []);
  async function change(on: boolean) {
    setBusy(true);
    setError("");
    try {
      const mode = await preference(on ? "native" : "webview");
      setMode(mode);
      const host = (window as any).webkit?.messageHandlers?.piHost;
      host?.postMessage({ kind: "uiMode", version: 1, mode });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return <SwitchRow label={label} description={error || undefined} checked={mode === "native"}
    disabled={!mode || busy} onChange={on => void change(on)} />;
}

export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
  preferenceView(self, { preference: native, group: messages.message("group"),
    title: messages.message("title"), component: NativeSwitch });
});
