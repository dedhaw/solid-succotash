import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetWorkspace } from "../workspace/store";
import { ENV_MENU_BUTTON, EnvTray } from "./EnvTray";
import { type Box, onto } from "./trayFlight";

vi.mock("../../features/environment", () => ({
  useEnvFeed: () => {},
  trayTabs: [{ id: "files", label: "Files", Body: () => null }],
}));

const HOME: Box = { left: 1000, top: 48, width: 248, height: 400 };
const BUTTON: Box = { left: 1100, top: 7, width: 124, height: 26 };

interface Flight {
  on: string;
  frames: Keyframe[];
  cancel: ReturnType<typeof vi.fn>;
  playState: string;
}
let flights: Flight[] = [];
/** Where the card is drawn: its place, unless a flight has it elsewhere. */
let card: Box = HOME;

/** The window: the button is there whenever the tray is a menu, as in TopBar.tsx. */
function Window({ menu, shown }: { menu: boolean; shown: boolean }) {
  return (
    <>
      {menu ? (
        <button type="button" id={ENV_MENU_BUTTON}>
          Environment
        </button>
      ) : null}
      <EnvTray menu={menu} shown={shown} />
    </>
  );
}

const cardFlights = () => flights.filter((flight) => flight.on === "env-tray");

beforeEach(() => {
  resetWorkspace();
  flights = [];
  card = HOME;
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    const flight: Flight = { on: this.id, frames, cancel: vi.fn(), playState: "running" };
    flights.push(flight);
    return flight as unknown as Animation;
  } as unknown as typeof Element.prototype.animate;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const box = this.id === ENV_MENU_BUTTON ? BUTTON : this.id === "env-tray" ? card : HOME;
    return { ...box } as DOMRect;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(HOME.width);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(HOME.height);
});

afterEach(() => {
  Reflect.deleteProperty(Element.prototype, "animate");
  vi.unstubAllGlobals();
});

describe("the tray's flight", () => {
  it("goes up into the button when the agent no longer has the whole stage", () => {
    const { rerender } = render(<Window menu={false} shown />);
    expect(flights).toHaveLength(0);
    rerender(<Window menu shown={false} />);
    const [flight] = cardFlights();
    expect(flight?.frames[0]).toMatchObject({ transform: onto(HOME, HOME), opacity: 1 });
    expect(flight?.frames.at(-1)).toMatchObject({ transform: onto(HOME, BUTTON), opacity: 0 });
    // The button takes it in.
    expect(flights.some((other) => other.on === ENV_MENU_BUTTON)).toBe(true);
  });

  it("comes back out of the button, which is gone by then", () => {
    const { rerender } = render(<Window menu shown={false} />);
    rerender(<Window menu={false} shown />);
    const [flight] = cardFlights();
    expect(flight?.frames[0]).toMatchObject({ transform: onto(HOME, BUTTON), opacity: 0 });
    expect(flight?.frames.at(-1)).toMatchObject({ transform: onto(HOME, HOME), opacity: 1 });
  });

  it("turns round from where it is", () => {
    const { rerender } = render(<Window menu={false} shown />);
    rerender(<Window menu shown={false} />);
    card = { left: 1050, top: 30, width: 180, height: 200 };
    rerender(<Window menu={false} shown />);
    const [first, second] = cardFlights();
    expect(first?.cancel).toHaveBeenCalled();
    expect(second?.frames[0]).toMatchObject({ transform: onto(HOME, card) });
  });

  it("does not happen for a menu that opens, a tray pushed away, or less motion", () => {
    const { rerender } = render(<Window menu shown={false} />);
    rerender(<Window menu shown />);
    // The open menu's tray is on screen already: nothing comes out of the button.
    rerender(<Window menu={false} shown />);
    rerender(<Window menu={false} shown={false} />);
    rerender(<Window menu shown={false} />);
    expect(flights).toHaveLength(0);

    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduced-motion") }));
    rerender(<Window menu={false} shown />);
    rerender(<Window menu shown={false} />);
    expect(flights).toHaveLength(0);
  });
});
