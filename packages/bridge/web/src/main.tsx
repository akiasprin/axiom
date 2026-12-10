import "katex/dist/katex.min.css";
import "./styles/tokens.css";
import "./styles/layout.css";
import "./styles/transcript.css";
import "./styles/composer.css";
import "./styles/subpage.css";
import "./styles/modals.css";
import "./styles/responsive.css";
import "./styles/markdown.css";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<App />);
}

if (
  import.meta.env.PROD &&
  window.isSecureContext &&
  "serviceWorker" in navigator
) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch(() => {
      // Ignore registration failures on restricted webviews or self-signed setups.
    });
  });
}
