import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setDaemon } from "../../lib/daemon";
import { PairAddresses } from "./PairCode";
import { pairLink } from "./pairLink";

const URL_ = "http://100.64.0.2:7433";
const CODE = "0123456789abcdef0123456789abcdef";

let asked: string[];
let waiting: boolean;
let status: number;

beforeEach(() => {
  asked = [];
  waiting = true;
  status = 200;
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      asked.push(method);
      if (status !== 200) return new Response("{}", { status });
      if (method === "DELETE") return new Response(null, { status: 204 });
      const body = method === "POST" ? { code: CODE, expires_in_seconds: 120 } : { waiting };
      return new Response(JSON.stringify(body));
    }),
  );
  setDaemon({ url: URL_, token: "sesame" });
});

afterEach(() => {
  vi.useRealTimers();
});

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const qr = () => screen.queryByRole("img", { name: "Pairing code" });

async function show(url = URL_) {
  fireEvent.click(screen.getByRole("button", { name: `Pair a phone with ${url}` }));
  await pass(0);
}

it("shows a code only after a click, and takes it back when hidden", async () => {
  const { container } = render(<PairAddresses urls={[URL_]} />);
  await pass(5000);
  expect(qr()).toBeNull();
  expect(asked).toEqual([]);

  await show();
  expect(qr()).toBeInTheDocument();
  // It is in the picture only, until "Copy link": nothing to select or read aloud.
  expect(container.innerHTML).not.toContain(CODE);
  expect(container.innerHTML).not.toContain("sesame");

  fireEvent.click(screen.getByRole("button", { name: "Hide the code" }));
  expect(qr()).toBeNull();
  expect(asked).toEqual(["POST", "DELETE"]);
});

it("copies the link for a simulator, which has no camera", async () => {
  const writeText = vi.fn(async (_: string) => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const local = "http://127.0.0.1:7433";
  render(<PairAddresses urls={[URL_, local]} />);
  expect(screen.getAllByText(/Only for the iPhone simulator/)).toHaveLength(1);
  await show(local);
  fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
  await pass(0);
  expect(writeText).toHaveBeenCalledWith(pairLink({ url: local, code: CODE }));
  expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();

  writeText.mockRejectedValue(new Error("not allowed"));
  fireEvent.click(screen.getByRole("button", { name: "Copied" }));
  await pass(0);
  expect(screen.getByRole("alert")).toHaveTextContent("Could not copy");
  expect(screen.getByRole("button", { name: "Copy link" })).toBeInTheDocument();
});

it("takes the code back when the page closes", async () => {
  const { unmount } = render(<PairAddresses urls={[URL_]} />);
  await show();
  unmount();
  expect(asked).toEqual(["POST", "DELETE"]);
});

it("hides a code that was used", async () => {
  render(<PairAddresses urls={[URL_]} />);
  await show();
  await pass(4000);
  expect(qr()).toBeInTheDocument();
  waiting = false;
  await pass(2000);
  expect(qr()).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent("was used");
});

it("hides a code that has expired", async () => {
  render(<PairAddresses urls={[URL_]} />);
  await show();
  await pass(120_000);
  expect(qr()).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent("expired");
});

it("says so when the daemon is too old", async () => {
  status = 404;
  render(<PairAddresses urls={[URL_]} />);
  await show();
  expect(screen.getByRole("alert")).toHaveTextContent("too old");
});

it("shows one code at a time, and does not take back the new one", async () => {
  const other = "http://[fd7a::1]:7433";
  render(<PairAddresses urls={[URL_, other]} />);
  await show();
  await show(other);
  expect(screen.getAllByRole("img", { name: "Pairing code" })).toHaveLength(1);
  // The first address offers a new code again: its old one no longer works.
  expect(screen.getByRole("button", { name: `Pair a phone with ${URL_}` })).toBeEnabled();
  expect(asked).toEqual(["POST", "POST"]);

  fireEvent.click(screen.getByRole("button", { name: "Hide the code" }));
  expect(qr()).toBeNull();
  expect(asked).toEqual(["POST", "POST", "DELETE"]);
});
