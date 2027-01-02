/**
 * Language servers for the editor (docs/features/lsp.md): completions,
 * errors, hover, go to definition, from the language's own tools on the
 * daemon's machine. What other features use is exported here.
 */
import type { Extension } from "@codemirror/state";
import { useEffect, useState } from "react";
import { confirm, toast } from "../../app/overlays";
import { fileUri, targetFor } from "./languages";
import { approve, attach, linkKey, load, restart, useLsp } from "./store";
import "./lsp.css";

export { fileUri, pathOfUri } from "./languages";
export { type Display, setDisplay } from "./workspace";

/** The server that looks after a file and what is known of it, or null when there is none to speak of. */
function useServer(root: string, path: string) {
  const target = targetFor(path);
  const known = useLsp((state) => state.roots[root]);
  useEffect(() => {
    if (target) void load(root);
  }, [root, target]);
  if (!target || !known || known === "none") return null;
  const info = known.servers.find((server) => server.id === target.server);
  return info ? { target, info, approved: known.approved } : null;
}

/**
 * What to add to the editor of a file so that it is looked after by its
 * language's server: null while there is none, it is not installed, or the
 * user has not said that servers may run in the repository.
 */
export function useLanguageServer(root: string, path: string, on = true): Extension | null {
  const server = useServer(root, path);
  const run = on && server?.approved === true && server.info.program !== null;
  const id = server?.target.server;
  const languageId = server?.target.languageId;
  const [extension, setExtension] = useState<Extension | null>(null);
  useEffect(() => {
    if (!run || !id || !languageId) return;
    const attached = attach(root, path, { server: id, languageId });
    setExtension(attached.extension);
    return () => {
      setExtension(null);
      attached.release();
    };
  }, [run, root, path, id, languageId]);
  return extension;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * In the editor's header, beside the language: which server looks after the
 * file and how it is doing, the problems it found, and the way to turn it on.
 */
export function LanguageServerChip({ root, path }: { root: string; path: string }) {
  const server = useServer(root, path);
  const link = useLsp((state) =>
    server ? state.links[linkKey(root, server.target.server)] : undefined,
  );
  const problems = useLsp((state) => state.problems[fileUri(root, path)]);
  if (!server) return null;
  const { info, target } = server;

  if (info.program === null) {
    const explain = async () => {
      const copy = await confirm({
        title: "No language server for this file",
        body: `Completions and errors come from a program this machine does not have. This command installs one: ${info.install}`,
        confirmLabel: "Copy command",
        cancelLabel: "Close",
      });
      if (!copy) return;
      try {
        await navigator.clipboard.writeText(info.install);
        toast("Copied. Run it in a terminal, then open the file again.");
      } catch {
        toast("The command could not be copied.");
      }
    };
    return (
      <button type="button" className="ls-chip" data-state="missing" onClick={explain}>
        No language server
      </button>
    );
  }

  if (!server.approved) {
    const ask = async () => {
      const yes = await confirm({
        title: `Run ${info.program} in this repository?`,
        body: "It gives completions, errors and go to definition. To do that it runs the repository's build scripts and plugins, as building it would, so turn it on only for code you trust. The answer holds for every worktree of this repository.",
        confirmLabel: "Turn on",
      });
      if (!yes) return;
      try {
        await approve(root, true);
      } catch (error) {
        toast(error instanceof Error ? error.message : "That did not work.");
      }
    };
    return (
      <button type="button" className="ls-chip" data-state="off" onClick={ask}>
        Turn on {info.program}
      </button>
    );
  }

  if (link === "stopped") {
    return (
      <button
        type="button"
        className="ls-chip"
        data-state="stopped"
        title="It ended or could not be started. Press to start it again."
        onClick={() => restart(root, target.server)}
      >
        {info.program} stopped
      </button>
    );
  }

  const found = [
    problems?.errors ? plural(problems.errors, "error") : null,
    problems?.warnings ? plural(problems.warnings, "warning") : null,
  ].filter(Boolean);
  return (
    <>
      {found.length > 0 ? (
        <span className="ls-problems" data-errors={Boolean(problems?.errors)} role="status">
          {found.join(", ")}
        </span>
      ) : null}
      <span className="ls-chip ws-mono" data-state={link ?? "connecting"}>
        {info.program}
        {link === "ready" ? "" : "…"}
      </span>
    </>
  );
}
