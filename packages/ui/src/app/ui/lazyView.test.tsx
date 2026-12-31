import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { Lazy, lazySource } from "./lazyView";

beforeEach(() => {
  // React reports every error a boundary caught.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const Clock = ({ zone }: { zone: string }) => <output>{zone}</output>;
const Broken = () => {
  throw new Error("no canvas here");
};
const offline = () => Promise.reject(new TypeError("Importing a module script failed."));

function Window({ source }: { source: ReturnType<typeof lazySource<{ zone: string }>> }) {
  return (
    <>
      <nav>the rest</nav>
      <Lazy source={source} props={{ zone: "UTC" }} />
    </>
  );
}

it("keeps the window when the code does not arrive, and loads it on the second try", async () => {
  const load = vi.fn(offline as () => Promise<typeof Clock>);
  const source = lazySource("The clock", load);
  render(<Window source={source} />);
  expect(await screen.findByRole("alert")).toHaveTextContent(/^The clock could not be loaded\.Try/);
  expect(screen.getByText("the rest")).toBeInTheDocument();

  load.mockResolvedValue(Clock);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("status")).toHaveTextContent("UTC");
  expect(screen.queryByRole("alert")).toBeNull();

  // One that is opened later has it too, without another request.
  render(<Lazy source={source} props={{ zone: "CET" }} />);
  expect(await screen.findByText("CET")).toBeInTheDocument();
  expect(load).toHaveBeenCalledTimes(2);
});

it("offers to reload the window once trying again did not help", async () => {
  const reload = vi.fn();
  vi.stubGlobal("location", { ...window.location, reload });
  render(<Window source={lazySource("The clock", offline)} />);
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  fireEvent.click(await screen.findByRole("button", { name: "Reload window" }));
  expect(reload).toHaveBeenCalledTimes(1);
  expect(screen.getByText("the rest")).toBeInTheDocument();
  vi.unstubAllGlobals();
});

it("says why a view stopped", async () => {
  render(<Window source={lazySource("The clock", async () => Broken)} />);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The clock stopped working. no canvas here",
  );
});
