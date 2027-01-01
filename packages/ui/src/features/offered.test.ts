import { afterEach, expect, it, vi } from "vitest";
import { TAB_KINDS } from "../app/workspace/model";
import { stubViewport } from "./mobile/testing";
import { isOffered } from "./offered";

afterEach(() => vi.unstubAllGlobals());

it("offers every kind in a wide window, agents and terminals on a phone", () => {
  const viewport = stubViewport(false);
  expect(TAB_KINDS.filter(isOffered)).toEqual(TAB_KINDS);
  viewport.set(true);
  expect(TAB_KINDS.filter(isOffered)).toEqual(["agent", "term"]);
});
