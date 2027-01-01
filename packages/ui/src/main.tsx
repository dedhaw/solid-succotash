// Tokens and the shared shell styles come first: each region's stylesheet is
// loaded by its component (through App) and may override them.
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./app/tokens.css";
import "./app/shell.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { watchCopies } from "./app/ui/copyPulse";
import { daemonReady } from "./lib/daemon";
import { guardStrayDrops } from "./lib/drops";
// Last, so its narrow-screen rules win over the regions'.
import "./app/mobile.css";

const root = document.getElementById("root");
if (!root) throw new Error("index.html is missing #root");

const mount = root;

// In every window: a file dropped where nothing takes files must not replace the app.
guardStrayDrops();
watchCopies();

// Find out which daemon to talk to before anything renders, so no panel's
// first request can go to the wrong one. Pop-out windows (`?view=`) load this
// same entry point and wait the same way.
void daemonReady().then(() => {
  createRoot(mount).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});
