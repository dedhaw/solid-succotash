/**
 * A real `workspaced` for the tests, with an empty home, made-up repositories
 * and the stand-in agents of the BDD suite. As in scripts/bdd.sh, a real agent
 * CLI is kept out of its reach: a message to one costs money.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../../..");
export const DAEMON_BIN = join(
  process.env.CARGO_TARGET_DIR ?? join(ROOT, "target"),
  "debug/workspaced",
);
const AGENTS = ["claude", "codex", "agy"];
const REAL_CLIS = [...AGENTS, "gemini", "opencode"];

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  await new Promise((done) => server.close(done));
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

/** On a Mac: a sandbox in which the real CLIs and their sign-ins cannot be read. */
function sandbox(): string[] {
  if (process.platform !== "darwin") return [];
  const home = homedir();
  const folders = [
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...[".local", ".cargo", ".bun", ".npm-global", ".opencode"].map((dir) =>
      join(home, dir, "bin"),
    ),
  ];
  const hidden = new Set<string>();
  for (const folder of folders) {
    for (const cli of REAL_CLIS) {
      const path = join(folder, cli);
      hidden.add(`(literal ${JSON.stringify(path)})`);
      if (existsSync(path)) hidden.add(`(literal ${JSON.stringify(realpathSync(path))})`);
    }
  }
  for (const secret of [
    ".claude",
    ".claude.json",
    ".codex",
    ".gemini",
    ".config/opencode",
    ".local/share/opencode",
    "Library/Keychains",
  ]) {
    hidden.add(`(subpath ${JSON.stringify(join(home, secret))})`);
  }
  const rules = `(version 1)(allow default)(deny file-read* file-write* process-exec* ${[...hidden].join("")})`;
  return ["sandbox-exec", "-p", rules];
}

export class Daemon {
  readonly token = randomBytes(24).toString("hex");
  readonly work = realpathSync(mkdtempSync(join(tmpdir(), "workspace-phone-")));
  url = "";
  private port = 0;
  private child: ChildProcess | null = null;
  private repos = 0;
  private log = "";

  static async start(): Promise<Daemon> {
    const daemon = new Daemon();
    mkdirSync(join(daemon.work, "home"));
    mkdirSync(join(daemon.work, "bin"));
    writeFileSync(join(daemon.work, "home/.profile"), "PS1='workspace\\$ '\n");
    for (const cli of AGENTS) {
      const fake = join(ROOT, "tests/bdd/fakes", `${cli}.mjs`);
      writeFileSync(
        join(daemon.work, "bin", cli),
        `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`,
        { mode: 0o755 },
      );
    }
    // Nor the machine's own VPN: the daemon asks its peers whether they run Workspace.
    for (const tool of ["tailscale", "zerotier-cli", "netbird"]) {
      const fake = join(ROOT, "tests/bdd/fakes/vpn.sh");
      writeFileSync(
        join(daemon.work, "bin", tool),
        `#!/bin/sh\nexec /bin/sh "${fake}" ${tool} "$@"\n`,
        { mode: 0o755 },
      );
    }
    daemon.port = await freePort();
    daemon.url = `http://127.0.0.1:${daemon.port}`;
    await daemon.up();
    // Every CLI it finds has to say that it is a stand-in.
    const found =
      await daemon.api<{ id: string; installed: boolean; version: string | null }[]>(
        "/api/agents/providers",
      );
    const real = found.filter((cli) => cli.installed && !cli.version?.includes("stand-in"));
    if (real.length > 0) {
      await daemon.remove();
      throw new Error(`The daemon finds real agent CLIs: ${real.map((cli) => cli.id).join(", ")}`);
    }
    return daemon;
  }

  /** Starts it on the same port, data and token as before. */
  async up(): Promise<void> {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: join(this.work, "home"),
      // Not sh: on Linux that is dash, which has no line editor.
      SHELL: "/bin/bash",
      // Nor should macOS say that bash is not the default any more.
      BASH_SILENCE_DEPRECATION_WARNING: "1",
      ENV: "",
      PATH: `${join(this.work, "bin")}${delimiter}${process.env.PATH ?? ""}`,
      WORKSPACE_TOKEN: this.token,
      WORKSPACE_MACHINE_NAME: "danas-laptop",
    };
    delete env.CLAUDE_CONFIG_DIR;
    const [command = "", ...args] = [
      ...sandbox(),
      DAEMON_BIN,
      ...["--host", "127.0.0.1", "--port", String(this.port)],
      ...["--data-dir", join(this.work, "data")],
    ];
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    const keep = (text: Buffer) => {
      this.log = (this.log + text).slice(-8000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    for (let tries = 0; tries < 200; tries++) {
      if (child.exitCode !== null) break;
      const answer = await fetch(`${this.url}/health`).catch(() => null);
      if (answer?.ok) return;
      await new Promise((later) => setTimeout(later, 50));
    }
    throw new Error(`The daemon did not start:\n${this.log}`);
  }

  /** Ends it, as a machine that goes to sleep or reboots. */
  async down(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null) return;
    const ended = new Promise((done) => child.once("exit", done));
    child.kill("SIGTERM");
    await ended;
  }

  async remove(): Promise<void> {
    await this.down();
    // A shell or an agent it ran may still write a last file as it ends.
    rmSync(this.work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  /** Calls the daemon's API as another client would. */
  async api<T = unknown>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const answer = await fetch(`${this.url}${path}`, {
      method: init.method ?? "GET",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const text = await answer.text();
    if (!answer.ok) throw new Error(`${init.method ?? "GET"} ${path}: ${answer.status} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** What the app on the computer does when a repository is opened in it. */
  async openOnComputer(path: string): Promise<void> {
    await this.api("/api/worktrees/repos", { method: "POST", body: { path } });
    await this.api("/api/worktrees/open", { method: "PATCH", body: { opened: [path] } });
  }

  /** And when it is closed there. */
  async closeOnComputer(path: string): Promise<void> {
    await this.api("/api/worktrees/open", { method: "PATCH", body: { closed: [path] } });
  }

  /** A git repository with one commit. Not known to the daemon yet. */
  makeRepo(kind = "kettle"): { path: string; name: string } {
    this.repos += 1;
    const name = `${kind}-${this.repos}`;
    const path = join(this.work, "repos", name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "README.md"), `# ${name}\n`);
    writeFileSync(join(path, "greeting"), "greetings\n");
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", path, ...args], { stdio: "pipe" });
    git("init", "--quiet", "--initial-branch=main");
    git("add", "-A");
    git(
      ...["-c", "user.name=Test", "-c", "user.email=test@example.com"],
      ...["-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Initial commit"],
    );
    return { path, name };
  }
}
