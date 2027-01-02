/**
 * Runs the simulator tests: builds the app with its UI inside, starts a
 * throwaway daemon, and drives the app in a simulator kept for this alone.
 *
 *   node apps/mobile/sim-tests/run.ts [--no-build] [--device "iPhone 17"]
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Daemon } from "../e2e/daemon.ts";

const HERE = import.meta.dirname;
const ROOT = resolve(HERE, "../../..");
const BUILD = join(HERE, "build");
const RESULT = join(BUILD, "result.xcresult");
const PICTURES = join(BUILD, "pictures");
const APP = join(ROOT, "apps/mobile/src-tauri/gen/apple/build/arm64-sim/Workspace.app");
const SIMULATOR = "Workspace tests";
const BUNDLE = "app.workspace.mobile";

const flag = (name: string) => process.argv.includes(name);
const option = (name: string, otherwise: string) =>
  flag(name) ? (process.argv[process.argv.indexOf(name) + 1] ?? otherwise) : otherwise;

/** Not `spawnSync`: what the daemon prints has to be read meanwhile, or it stops. */
async function run(command: string, args: string[], env = process.env): Promise<void> {
  const child = spawn(command, args, { cwd: HERE, env, stdio: "inherit" });
  const stop = () => child.kill();
  process.once("exit", stop);
  const status = await new Promise<number | null>((done, fail) => {
    child.on("error", fail);
    child.on("exit", done);
  });
  process.off("exit", stop);
  if (status !== 0) throw new Error(`${command} ${args[0] ?? ""} failed (${status})`);
}
const simctl = (...args: string[]) =>
  execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8" }).trim();

/** A simulator of its own, as new: nobody else's is touched. */
function simulator(model: string): string {
  const { devices } = JSON.parse(simctl("list", "devices", "--json")) as {
    devices: Record<string, { name: string; udid: string; state: string }[]>;
  };
  const old = Object.values(devices)
    .flat()
    .filter((device) => device.name === SIMULATOR);
  for (const { udid } of old) simctl("delete", udid);
  const udid = simctl("create", SIMULATOR, model);
  simctl("bootstatus", udid, "-b");
  // Or a tip about sliding to type lies over the keyboard the first time.
  const tip = "DidShowContinuousPathIntroduction";
  simctl("spawn", udid, "defaults", "write", "com.apple.Preferences", tip, "-bool", "true");
  return udid;
}

if (!flag("--no-build")) await run(join(ROOT, "scripts/ios.sh"), ["build"]);
if (!existsSync(APP)) throw new Error(`No app at ${APP}. Run without --no-build.`);
mkdirSync(BUILD, { recursive: true });
for (const old of [RESULT, PICTURES]) rmSync(old, { recursive: true, force: true });
await run("xcodegen", ["generate", "--quiet"]);

const daemon = await Daemon.start();
// Stopped by hand: the daemon and xcodebuild do not go by themselves.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void daemon.remove().finally(() => process.exit(130)));
}
let udid = "";
let failed = false;
try {
  udid = simulator(option("--device", "iPhone 17"));
  const repo = daemon.makeRepo();
  await daemon.openOnComputer(repo.path);
  const closed = daemon.makeRepo("teapot");
  await daemon.api("/api/worktrees/repos", { method: "POST", body: { path: closed.path } });
  simctl("install", udid, APP);
  try {
    await run(
      "xcodebuild",
      [
        ...["test", "-project", "PhoneTests.xcodeproj", "-scheme", "PhoneTests"],
        ...["-destination", `id=${udid}`, "-derivedDataPath", join(BUILD, "derived")],
        ...["-resultBundlePath", RESULT],
      ],
      // xcodebuild hands these on to the tests, without the prefix.
      {
        ...process.env,
        TEST_RUNNER_DAEMON_URL: daemon.url,
        TEST_RUNNER_DAEMON_TOKEN: daemon.token,
        TEST_RUNNER_REPO_NAME: repo.name,
        TEST_RUNNER_REPO_PATH: repo.path,
      },
    );
  } finally {
    if (existsSync(RESULT)) {
      await run("xcrun", [
        "xcresulttool",
        "export",
        "attachments",
        "--path",
        RESULT,
        "--output-path",
        PICTURES,
      ]);
      console.log(`Pictures: ${PICTURES}`);
    }
  }
  // The token is in the Keychain and nowhere in the app's own files (ADR-013).
  const files = simctl("get_app_container", udid, BUNDLE, "data");
  const { status } = spawnSync("grep", ["-rqF", daemon.token, files]);
  if (status !== 1) throw new Error(`The token is in the app's files: ${files}`);
  console.log("The app keeps the token out of its own files.");
} catch (error) {
  failed = true;
  console.error(error instanceof Error ? error.message : error);
} finally {
  await daemon.remove();
  if (udid) simctl("delete", udid);
}
process.exit(failed ? 1 : 0);
