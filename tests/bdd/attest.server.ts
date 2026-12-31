import { networkInterfaces } from "node:os";
import { pathToFileURL } from "node:url";
import {
  createAttestApp,
  defineSurface,
  restApiExecutor,
  webExecutor,
  webSurface,
} from "@sageox/attest";
import { shuruProvider } from "@sageox/attest/backends/shuru";

// ---------------------------------------------------------------------------
// The system under test: the Workspace UI in a real browser, talking to a real
// `workspaced` daemon. `scripts/bdd.sh` (run it with `make bdd`) starts both on
// this machine's LAN address and hands their whereabouts over in the
// environment. This file is HOST-side code, loaded by the Attest CLI; it never
// travels into a session.
//
// Why a LAN address: each scenario runs in its own microVM, where `localhost`
// is the VM itself. The sessions know it by a made-up name, so that a published
// run does not show it: `knowMachine` in acceptance/drivers/daemon/api.ts.
// ---------------------------------------------------------------------------
function lanAddress(): string {
  for (const nets of Object.values(networkInterfaces())) {
    for (const net of nets ?? []) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return "localhost";
}

const uiUrl =
  process.env.BDD_UI_URL ?? `http://${lanAddress()}:${process.env.BDD_UI_PORT ?? "1520"}`;

// Written by scripts/bdd.sh into its temp dir; absent for commands that run
// no session (`attest report`, `attest export`).
const runFacts = process.env.BDD_RUN_FACTS ? pathToFileURL(process.env.BDD_RUN_FACTS) : undefined;

// The daemons a scenario may restart, `spare-1` to `spare-7`: BDD_SPARE_1_URL ...
const SPARES = ["1", "2", "3", "4", "5", "6", "7"];
const spareUrls = Object.fromEntries(
  SPARES.map((n) => [`BDD_SPARE_${n}_URL`, process.env[`BDD_SPARE_${n}_URL`] ?? ""]),
);

const app = createAttestApp({
  project: {
    name: "workspace",
    acceptanceRoot: new URL("./acceptance/", import.meta.url),
    features: "features/**/*.feature",
    businessActions: "business-actions/**/*.md",
    verifications: "verifications/**/*.md",
    compiledRoot: "compiled",
  },
  compiler: {
    // `@wip`: a scenario still being wired. `@pending`: behaviour that is
    // specified but not built yet. Neither is ever a place to park a red
    // scenario. `@finding`: a regression the suite found that is not fixed
    // yet, written as it should work and kept as the record. See
    // CONTRIBUTING.md.
    excludedTags: ["@wip", "@pending", "@finding"],
    phaseBuckets: { Given: "fast", When: "primary", Then: "verification" },
    // Two step definitions answering one sentence stops the compile.
    ambiguity: "fail",
    requireFreshBeforeExpand: true,
    runSpecVersion: 2,
  },
  personas: "personas.md",
  evidence: { runsRoot: ".attest/runs", cacheRoot: ".attest/cache" },
  session: {
    // The one channel for the UI's address: drivers read `ctx.session.baseUrl`.
    baseUrl: uiUrl,
    // Where the rest-api executor sends calls to the daemon's API.
    env: { BDD_DAEMON_URL: process.env.BDD_DAEMON_URL ?? "", ...spareUrls },
    // The run's deployment facts for the drivers (daemon address, token,
    // fixture directory), staged read-only into each session as a file that
    // acceptance/drivers/daemon/api.ts reads. They change every run, so they
    // are never written in the corpus, and the token travels in no command
    // line, step body or report: the driver registers it as a session secret
    // before its first use, which masks it in everything the run records.
    fixtures: runFacts ? [{ source: runFacts, location: "/fixtures/bdd-run.json" }] : [],
    // A conscious choice of UNRESTRICTED session egress, recorded as
    // `network.unrestricted` in every run report. Attest's egress allowlist is
    // enforced against TLS SNI, so it cannot name a plain-HTTP dev server on a
    // LAN IP, which is what a locally run Workspace is. The page under test is
    // this repository's own UI, and the only secret in a session is a daemon
    // token that dies with the run.
    allowAllHosts: true,
  },
  // One disposable scenario before fan-out: if the UI cannot load or cannot
  // reach the daemon at all, the run stops here with one clear message instead
  // of every scenario failing the same way. It is not part of the report.
  warmup: {
    scenario: "Workspace loads and reaches the daemon",
    persona: "dana",
    steps: [
      {
        phase: "given",
        stepText: "Workspace is open and connected",
        operations: [
          {
            call: { surface: "web", module: "shell", verb: "openConnected" },
            assert: [
              { expr: ".data.connected == true", check: "the UI loads and reaches the daemon" },
            ],
          },
        ],
      },
    ],
  },
});

// Browser verbs live on the "web" surface. The name is load-bearing: it is how
// `attest exec` knows a run needs a real browser.
const web = app.registerSurface(webSurface);
// Verbs that talk to the daemon's HTTP API directly, to seed state for a
// `Given` or to check what the daemon itself holds.
const daemon = app.registerSurface(defineSurface({ id: "daemon", title: "The daemon's HTTP API" }));

app.registerDrivers({ surface: web, root: new URL("./acceptance/drivers/web/", import.meta.url) });
app.registerDrivers({
  surface: daemon,
  root: new URL("./acceptance/drivers/daemon/", import.meta.url),
});

// No model: every browser step is a deterministic action (goto, click, fill,
// press, waitFor, inspect), so the suite needs no API key.
// Robin's browser is a phone (acceptance/personas.md); everyone else's a desktop.
app.registerExecutor(webExecutor, { browser: { devices: { robin: "phone" } } });
// Calls to the daemon's API go to the address in the session's environment.
app.registerExecutor(restApiExecutor, {
  baseUrl: { fromEnv: "BDD_DAEMON_URL" },
  targets: Object.fromEntries(
    SPARES.map((n) => [`spare-${n}`, { baseUrl: { fromEnv: `BDD_SPARE_${n}_URL` } }]),
  ),
});

// Each scenario gets its own Shuru microVM booted from the `attest-base`
// image, which carries Node and Chromium.
app.useSessionProvider(shuruProvider({}));

export default app;
