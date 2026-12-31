// The iPhone app's entry point. The UI is the desktop app's until it has a
// package of its own (docs/adr/022-the-iphone-app-has-its-own-project.md).
//
// Stylesheet order as in the desktop app: tokens and shared shell styles first,
// the narrow-screen rules last.
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "../../desktop/src/app/tokens.css";
import "../../desktop/src/app/shell.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "../../desktop/src/app/App";
import { daemonReady } from "../../desktop/src/lib/daemon";
import { guardStrayDrops } from "../../desktop/src/lib/drops";
import "../../desktop/src/app/mobile.css";

const root = document.getElementById("root");
if (!root) throw new Error("index.html is missing #root");

const mount = root;

// A file dropped where nothing takes files must not replace the app.
guardStrayDrops();

// Find out which daemon to talk to before anything renders, so no panel's
// first request can go to the wrong one.
void daemonReady().then(() => {
  createRoot(mount).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});
