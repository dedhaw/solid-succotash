import { describe, expect, it } from "vitest";
import { branchTitle } from "./naming";

describe("branchTitle", () => {
  it("reads a branch as the words it is", () => {
    expect(branchTitle("feat/pin-and-drag")).toBe("Pin and drag");
    expect(branchTitle("fix/sidebar_row-clip")).toBe("Sidebar row clip");
    expect(branchTitle("dev/feat/login")).toBe("Login");
    expect(branchTitle("Mobile-app")).toBe("Mobile app");
    expect(branchTitle("fix/iOS--keyboard")).toBe("IOS keyboard");
  });

  it("leaves a plain name as it is", () => {
    expect(branchTitle("main")).toBe("main");
    expect(branchTitle("abc1234")).toBe("abc1234");
    expect(branchTitle("develop")).toBe("develop");
  });

  it("keeps a branch with nothing to read", () => {
    expect(branchTitle("feat/")).toBe("feat/");
    expect(branchTitle("--")).toBe("--");
  });
});
