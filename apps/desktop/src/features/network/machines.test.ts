import { describe, expect, it } from "vitest";
import { isLoopbackUrl } from "./address";
import { ACCEPTED, effectivePort, REJECTED } from "./address.testing";
import { normaliseUrl } from "./machines";

describe("normaliseUrl (Machines panel)", () => {
  it.each(ACCEPTED)("reads %j as %s", (input, url, port) => {
    expect(normaliseUrl(input)).toBe(url);
    expect(effectivePort(url)).toBe(port);
  });

  it.each(REJECTED)("rejects %j", (input) => {
    expect(normaliseUrl(input)).toBeNull();
  });
});

describe("isLoopbackUrl", () => {
  it.each([
    "http://127.0.0.1:7433",
    "http://127.0.0.1",
    "http://127.1.2.3:9000",
    "http://localhost:7433",
    "http://LOCALHOST:7433",
    "http://[::1]:7433",
  ])("%s is this machine", (url) => {
    expect(isLoopbackUrl(url)).toBe(true);
  });

  it.each([
    "http://100.64.0.2:7433",
    "http://192.168.1.127:7433",
    "http://127.example.com:7433",
    "https://my-mac.tailnet.ts.net",
    "http://[fd7a:115c:a1e0::1]:7433",
    "not a url",
  ])("%s is not", (url) => {
    expect(isLoopbackUrl(url)).toBe(false);
  });
});
