import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getDaemon, setDaemon } from "../../lib/daemon";
import { pairLink } from "../network/pairLink";
import { PairScreen } from "./PairScreen";
import { DAEMON, fakeDaemon, insideTauri } from "./testing";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const CODE = "0123456789abcdef0123456789abcdef";
const BEFORE = "http://100.64.0.9:7433";

let link: string | null;
let arrive: () => void;
let claims: string[];
let good: boolean;
let undo: () => void;

beforeEach(() => {
  link = pairLink({ url: DAEMON, code: CODE });
  claims = [];
  good = true;
  undo = insideTauri();
  vi.mocked(invoke).mockImplementation(async () => {
    const taken = link;
    link = null;
    return taken;
  });
  vi.mocked(listen).mockImplementation(async (_, handler) => {
    arrive = () => handler({} as never);
    return () => {};
  });
  const daemon = fakeDaemon();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      if (!input.endsWith("/pair/claim")) return daemon(input, init);
      claims.push(`${input} ${init?.body}`);
      return good
        ? new Response(JSON.stringify({ token: "secret" }))
        : new Response(JSON.stringify({ code: "pair_code" }), { status: 403 });
    }),
  );
  setDaemon({ url: BEFORE, token: "old" });
});

afterEach(() => undo());

it("shows the address and sends nothing before the person agrees", async () => {
  render(<PairScreen />);
  const dialog = await screen.findByRole("dialog", { name: "Connect to this machine?" });
  expect(dialog).toHaveTextContent(DAEMON);
  expect(dialog.querySelector(".ws-mark")).toHaveAttribute("aria-hidden", "true");
  expect(dialog).toHaveTextContent(BEFORE);
  expect(dialog).not.toHaveTextContent(CODE);
  expect(fetch).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("button", { name: "Connect" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(claims).toEqual([`${DAEMON}/pair/claim ${JSON.stringify({ code: CODE })}`]);
  expect(getDaemon()).toEqual({ url: DAEMON, token: "secret" });
});

it("stays with its machine when the person says no", async () => {
  render(<PairScreen />);
  await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  expect(getDaemon().url).toBe(BEFORE);
});

it("says that a code no longer works, and takes the next one", async () => {
  good = false;
  render(<PairScreen />);
  await userEvent.click(await screen.findByRole("button", { name: "Connect" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("expired, or was used already");
  expect(getDaemon().url).toBe(BEFORE);
  // The same code will not work the second time either.
  expect(screen.queryByRole("button", { name: /Connect|Try again/ })).toBeNull();

  good = true;
  link = pairLink({ url: DAEMON, code: CODE.replace("0", "f") });
  await act(async () => arrive());
  expect(screen.queryByRole("alert")).toBeNull();
  await userEvent.click(await screen.findByRole("button", { name: "Connect" }));
  await waitFor(() => expect(getDaemon().url).toBe(DAEMON));
});

it("does not offer to connect with a link that is not whole", async () => {
  link = "workspace://pair?url=http://100.64.0.2:7433";
  render(<PairScreen />);
  await screen.findByRole("dialog", { name: "This pairing link does not work" });
  expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
});
