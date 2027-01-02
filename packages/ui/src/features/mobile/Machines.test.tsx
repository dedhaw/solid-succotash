import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getDaemon, setDaemon } from "../../lib/daemon";
import { saveMachine } from "../network/machines";
import { Machines } from "./Machines";
import { DAEMON, fakeDaemon } from "./testing";

const HERE = "http://100.64.0.9:7433";

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", fakeDaemon());
  saveMachine({ name: "desk", url: HERE, token: "here" });
  setDaemon({ url: HERE, token: "here" });
});
afterEach(() => vi.unstubAllGlobals());

it("shows nothing with one computer", () => {
  const { container } = render(<Machines />);
  expect(container).toBeEmptyDOMElement();
});

it("goes to another computer that answers", async () => {
  saveMachine({ name: "laptop", url: DAEMON, token: "secret" });
  render(<Machines />);
  expect(screen.getByRole("button", { name: /desk/ })).toHaveAttribute("aria-current", "true");
  await userEvent.click(screen.getByRole("button", { name: /laptop/ }));
  expect(getDaemon()).toMatchObject({ url: DAEMON, token: "secret" });
});

it("stays, and says why, when it does not", async () => {
  saveMachine({ name: "laptop", url: "http://100.64.0.3:7433", token: "secret" });
  render(<Machines />);
  await userEvent.click(screen.getByRole("button", { name: /laptop/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Nothing answered");
  expect(getDaemon().url).toBe(HERE);
});
