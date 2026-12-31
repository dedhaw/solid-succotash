import { invoke } from "@tauri-apps/api/core";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pairLink } from "../network/pairLink";
import { PairScreen } from "./PairScreen";
import { ScanButton } from "./Scanner";
import { DAEMON, insideTauri } from "./testing";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

const LINK = pairLink({ url: DAEMON, code: "0123456789abcdef0123456789abcdef" });
const button = () => screen.queryByRole("button", { name: "Scan a pairing code" });
const viewfinder = () => screen.queryByRole("dialog", { name: "Scan a pairing code" });

/** The camera: sees something, or fails. */
let sees: (content: string | null) => void;
let fails: (code: string) => void;
let cancelled: number;
let undo: () => void;

beforeEach(() => {
  cancelled = 0;
  undo = insideTauri();
  vi.stubGlobal("fetch", vi.fn());
  Object.defineProperty(navigator, "maxTouchPoints", { value: 5, configurable: true });
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command !== "scan_cmd") return null;
    if ((args as { action: string }).action === "scan") {
      return new Promise((resolve, reject) => {
        sees = resolve;
        fails = reject;
      });
    }
    cancelled += 1;
    fails("cancelled");
    return null;
  });
});

afterEach(() => {
  undo();
  Reflect.deleteProperty(navigator, "maxTouchPoints");
});

async function open() {
  const view = render(
    <>
      <ScanButton />
      <PairScreen />
    </>,
  );
  await userEvent.click(button() as HTMLElement);
  await waitFor(() => expect(viewfinder()).toBeInTheDocument());
  await waitFor(() => expect(sees).toBeDefined());
  return view;
}

it("asks before connecting with the code it found", async () => {
  await open();
  expect(document.documentElement).toHaveAttribute("data-scanning");
  await act(async () => sees(LINK));
  expect(viewfinder()).toBeNull();
  expect(document.documentElement).not.toHaveAttribute("data-scanning");
  expect(screen.getByRole("dialog", { name: "Connect to this machine?" })).toHaveTextContent(
    DAEMON,
  );
  expect(fetch).not.toHaveBeenCalled();
  expect(button()).not.toHaveFocus();
});

it("can be cancelled, without a message", async () => {
  await open();
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(viewfinder()).toBeNull());
  expect(cancelled).toBe(1);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("turns the camera off when its page goes away", async () => {
  const { unmount } = await open();
  unmount();
  await waitFor(() => expect(cancelled).toBe(1));
  expect(document.documentElement).not.toHaveAttribute("data-scanning");
});

it.each([
  ["denied", "may not use the camera"],
  ["unavailable", "does not work here"],
  ["something new", "does not work here"],
])("says what to do when the camera is %s", async (code, words) => {
  await open();
  await act(async () => fails(code));
  expect(viewfinder()).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent(words);
});

it("says so when the code was something else", async () => {
  await open();
  await act(async () => sees(null));
  expect(screen.getByRole("alert")).toHaveTextContent("not a pairing code");
});

it("is not there on a Mac or in a browser", () => {
  Object.defineProperty(navigator, "maxTouchPoints", { value: 0, configurable: true });
  const { unmount } = render(<ScanButton />);
  expect(button()).toBeNull();
  unmount();
  Object.defineProperty(navigator, "maxTouchPoints", { value: 5, configurable: true });
  undo();
  render(<ScanButton />);
  expect(button()).toBeNull();
});

it("puts the page behind the camera out of reach, and back", async () => {
  const other = document.createElement("div");
  other.setAttribute("inert", "");
  document.body.append(other);
  const { container } = await open();
  expect(container).toHaveAttribute("inert");
  expect(viewfinder()?.closest("[inert]")).toBeNull();
  expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();

  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(viewfinder()).toBeNull());
  expect(container).not.toHaveAttribute("inert");
  expect(button()).toHaveFocus();
  // What was out of reach before stays so.
  expect(other).toHaveAttribute("inert");
  other.remove();
});
