import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { daemonReady } from "./lib/daemon";
import "./app/tokens.css";
import "./app/shell.css";
import "./app/mobile.css";

const root = document.getElementById("root");
if (!root) throw new Error("index.html is missing #root");

const mount = root;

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
