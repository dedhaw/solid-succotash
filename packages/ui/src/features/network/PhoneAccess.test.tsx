import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setDaemon } from "../../lib/daemon";
import { PhoneAccess } from "./PhoneAccess";
import type { PhoneAccess as Access } from "./types";

const VPN = "http://100.64.0.2:7433";
const LOCAL = "http://127.0.0.1:7433";
const OFF: Access = { on: false, port: null, urls: [], local_url: null, problem: null };
const ON: Access = { on: true, port: 7433, urls: [VPN], local_url: LOCAL, problem: null };

/** What the daemon says now, and what it says to being switched on. */
let now: Access;
let whenOn: Access;
let fails: string | null;
let sent: unknown[];

beforeEach(() => {
  [now, whenOn, fails, sent] = [OFF, ON, null, []];
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { on: boolean };
        sent.push(body);
        if (fails) {
          return new Response(JSON.stringify({ code: "internal", message: fails }), {
            status: 500,
          });
        }
        now = body.on ? whenOn : OFF;
      }
      return new Response(JSON.stringify(now));
    }),
  );
  setDaemon({ url: "http://127.0.0.1:50000", token: "sesame", embedded: true });
});

afterEach(() => {
  vi.useRealTimers();
});

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const toggle = () => screen.getByRole("switch", { name: "Let your phone connect" });
const pairButtons = () => screen.queryAllByRole("button", { name: /^Pair a phone with/ });

async function open() {
  render(<PhoneAccess />);
  await pass(0);
}

async function flip() {
  fireEvent.click(toggle());
  await pass(0);
}

it("is off until it is switched on, and then offers to pair", async () => {
  await open();
  expect(toggle()).not.toBeChecked();
  expect(pairButtons()).toHaveLength(0);
  expect(sent).toEqual([]);

  await flip();
  expect(sent).toEqual([{ on: true }]);
  expect(toggle()).toBeChecked();
  expect(pairButtons().map((button) => button.getAttribute("aria-label"))).toEqual([
    `Pair a phone with ${VPN}`,
    `Pair a phone with ${LOCAL}`,
  ]);
  expect(screen.queryByText(/Turn on a VPN/)).toBeNull();
  expect(screen.queryByText(/another program/)).toBeNull();

  await flip();
  expect(sent).toEqual([{ on: true }, { on: false }]);
  expect(toggle()).not.toBeChecked();
  expect(pairButtons()).toHaveLength(0);
});

it("asks for a VPN when there is none, and shows its address once it is up", async () => {
  whenOn = { ...ON, urls: [] };
  await open();
  await flip();
  expect(screen.getByRole("status")).toHaveTextContent("Turn on a VPN");
  now = ON;
  await pass(5000);
  expect(screen.queryByText(/Turn on a VPN/)).toBeNull();
  expect(pairButtons()).toHaveLength(2);
});

it("says which port is in use when it is not the usual one", async () => {
  now = { ...ON, port: 7434, urls: ["http://100.64.0.2:7434"], local_url: null };
  await open();
  expect(screen.getByText(/uses port 7434/)).toBeInTheDocument();
  expect(screen.getByText("http://100.64.0.2:7434")).toBeInTheDocument();
});

it("says what is wrong when it cannot listen", async () => {
  now = { ...OFF, on: true, problem: "Other programs use all ports from 7433 to 7443." };
  await open();
  expect(toggle()).toBeChecked();
  expect(screen.getByRole("status")).toHaveTextContent("use all ports");
});

it("stays as it is when the change fails, and says why", async () => {
  fails = "disk full";
  await open();
  await flip();
  expect(screen.getByRole("alert")).toHaveTextContent("disk full");
  expect(toggle()).not.toBeChecked();
  expect(toggle()).toBeEnabled();
});
