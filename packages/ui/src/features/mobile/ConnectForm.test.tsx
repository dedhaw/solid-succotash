import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { getDaemon, resetDaemon } from "../../lib/daemon";
import { ConnectForm } from "./ConnectForm";
import { DAEMON, fakeDaemon } from "./testing";

beforeEach(async () => {
  vi.stubGlobal("fetch", fakeDaemon());
  await resetDaemon();
});

it("does not switch machine once it was closed during the check", async () => {
  const answers: (() => void)[] = [];
  const daemon = fakeDaemon();
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    await new Promise<void>((resolve) => answers.push(resolve));
    return daemon(input, init);
  });
  const before = getDaemon().url;
  const onConnected = vi.fn();
  const { unmount } = render(
    <ConnectForm initialAddress={DAEMON} initialToken="secret" onConnected={onConnected} />,
  );
  await userEvent.click(screen.getByRole("button", { name: /connect/i }));
  expect(answers).toHaveLength(1);
  unmount();
  await act(async () => {
    // The health check, then the token's.
    for (let round = 0; round < 2; round++) {
      await vi.waitFor(() => expect(answers.length).toBeGreaterThan(0));
      answers.shift()?.();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(getDaemon().url).toBe(before);
  expect(onConnected).not.toHaveBeenCalled();
});

it("brings what went wrong into view, which a phone's keyboard would cover", async () => {
  const shown = vi.fn();
  Element.prototype.scrollIntoView = function (this: Element) {
    shown(this.textContent);
  };
  render(<ConnectForm initialAddress={DAEMON} initialToken="wrong" />);
  await userEvent.click(screen.getByRole("button", { name: /connect/i }));
  await screen.findByRole("alert");
  expect(shown).toHaveBeenCalledWith(expect.stringContaining("rejected that token"));
});
