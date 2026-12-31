import { describe, expect, it } from "vitest";
import {
  isAppOrigin,
  isSearch,
  normalizeUrl,
  resolveTyped,
  searchUrl,
  shortLabel,
  storedUrl,
  urlParts,
} from "./url";

const APP = "http://localhost:1420/";

function ok(input: string): string {
  const result = normalizeUrl(input, APP);
  if (!result.ok) throw new Error(`${input}: ${result.error}`);
  return result.url;
}

function error(input: string, appHref = APP): string {
  const result = normalizeUrl(input, appHref);
  if (result.ok) throw new Error(`${input} was accepted as ${result.url}`);
  return result.error;
}

describe("normalizeUrl", () => {
  it("adds http to bare local addresses", () => {
    expect(ok("localhost:3000")).toBe("http://localhost:3000/");
    expect(ok("  localhost:5173/docs?a=1#top ")).toBe("http://localhost:5173/docs?a=1#top");
    expect(ok("127.0.0.1:8080")).toBe("http://127.0.0.1:8080/");
    expect(ok("localhost")).toBe("http://localhost/");
    expect(ok("[::1]:3000")).toBe("http://[::1]:3000/");
    expect(ok("my-mac:8080")).toBe("http://my-mac:8080/");
    expect(ok("devbox.local/status")).toBe("http://devbox.local/status");
  });

  it("adds https to bare public names and keeps explicit schemes", () => {
    expect(ok("example.com")).toBe("https://example.com/");
    expect(ok("docs.rs/tauri")).toBe("https://docs.rs/tauri");
    expect(ok("example.com:8443/x")).toBe("https://example.com:8443/x");
    expect(ok("http://example.com/a")).toBe("http://example.com/a");
    expect(ok("HTTP://Example.com")).toBe("http://example.com/");
    expect(ok("https://localhost:3000")).toBe("https://localhost:3000/");
  });

  it("refuses every scheme except http and https", () => {
    for (const input of [
      "file:///etc/passwd",
      "file:/etc/passwd",
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<h1>x</h1>",
      "tauri://localhost/index.html",
      "tauri:localhost",
      "ipc://localhost/daemon_info",
      "about:blank",
      "blob:https://example.com/1",
      "ftp://example.com",
      "ws://localhost:3000",
    ]) {
      expect(error(input), input).toContain("Only http and https");
    }
  });

  it("refuses junk with a plain message", () => {
    expect(error("")).toContain("Enter an address");
    expect(error("   ")).toContain("Enter an address");
    expect(error("how do I centre a div")).toContain("spaces");
    expect(error("java\nscript:alert(1)")).toContain("spaces");
    expect(error("http://")).toContain("does not look like an address");
    expect(error("https://user:pw@example.com")).toContain("user name");
    expect(error(`example.com/${"a".repeat(9000)}`)).toContain("too long");
  });

  it("refuses the app's own origin under any loopback name", () => {
    for (const input of [
      "localhost:1420",
      "http://localhost:1420/?view=browser",
      "http://127.0.0.1:1420",
      "http://[::1]:1420",
      "https://localhost:1420",
      "http://tauri.localhost/",
      "https://tauri.localhost/index.html",
      "http://ipc.localhost/daemon_info",
    ]) {
      expect(error(input), input).toContain("Workspace app itself");
    }
    expect(ok("localhost:3000")).toBe("http://localhost:3000/");
    expect(ok("http://example.com:1420")).toBe("http://example.com:1420/");
  });

  it("does not treat a port as the app when the app is not served over http", () => {
    expect(normalizeUrl("localhost:1420", "tauri://localhost/index.html")).toEqual({
      ok: true,
      url: "http://localhost:1420/",
    });
    expect(error("http://tauri.localhost", "tauri://localhost/")).toContain("Workspace app");
  });
});

describe("isAppOrigin", () => {
  it("compares default ports", () => {
    expect(isAppOrigin(new URL("http://app.example/"), "http://app.example:80/x")).toBe(true);
    expect(isAppOrigin(new URL("http://app.example:81/"), "http://app.example/")).toBe(false);
  });
});

describe("shortLabel", () => {
  it("drops the scheme and a bare slash", () => {
    expect(shortLabel("http://localhost:5173/")).toBe("localhost:5173");
    expect(shortLabel("https://example.com/docs/a")).toBe("example.com/docs/a");
    expect(shortLabel("not a url")).toBe("not a url");
  });
});

describe("urlParts", () => {
  it("splits an address into the host and the dimmed rest", () => {
    expect(urlParts("http://localhost:3000/")).toEqual({ host: "localhost:3000", rest: "" });
    expect(urlParts("http://localhost:3000/checkout?step=2#pay")).toEqual({
      host: "localhost:3000",
      rest: "/checkout?step=2#pay",
    });
    expect(urlParts("not a url")).toEqual({ host: "not a url", rest: "" });
  });
});

describe("storedUrl", () => {
  it("brings back a saved http(s) address and nothing else", () => {
    expect(storedUrl("http://localhost:3000/cart", APP)).toBe("http://localhost:3000/cart");
    expect(storedUrl(undefined, APP)).toBe("");
    expect(storedUrl("web1", APP)).toBe("");
    expect(storedUrl("localhost:3000", APP)).toBe("");
    expect(storedUrl("javascript:alert(1)", APP)).toBe("");
    expect(storedUrl("http://tauri.localhost/", APP)).toBe("");
  });
});

describe("searching from the address row", () => {
  function typed(input: string): string {
    const result = resolveTyped(input, APP);
    if (!result.ok) throw new Error(`${input}: ${result.error}`);
    return result.url;
  }

  it("searches Google for text that is not an address", () => {
    expect(typed("how do I centre a div")).toBe(
      "https://www.google.com/search?q=how%20do%20I%20centre%20a%20div",
    );
    expect(typed("  cats ")).toBe("https://www.google.com/search?q=cats");
    expect(typed("c++")).toBe("https://www.google.com/search?q=c%2B%2B");
    expect(typed("what?")).toBe("https://www.google.com/search?q=what%3F");
    expect(typed("site:example.com tauri & wry")).toBe(
      "https://www.google.com/search?q=site%3Aexample.com%20tauri%20%26%20wry",
    );
    expect(searchUrl("a=b#c")).toBe("https://www.google.com/search?q=a%3Db%23c");
  });

  it("still opens addresses as addresses", () => {
    expect(typed("localhost")).toBe("http://localhost/");
    expect(typed("localhost:3000")).toBe("http://localhost:3000/");
    expect(typed("my-mac:8080")).toBe("http://my-mac:8080/");
    expect(typed("my-mac/")).toBe("http://my-mac/");
    expect(typed("[::1]")).toBe("http://[::1]/");
    expect(typed("example.com")).toBe("https://example.com/");
    expect(typed("docs.rs/tauri?x=1")).toBe("https://docs.rs/tauri?x=1");
    expect(typed("https://example.com/a")).toBe("https://example.com/a");
    for (const input of ["", "   ", "javascript:alert(1)", "file:///etc/passwd", "http://"]) {
      expect(isSearch(input), input).toBe(false);
      expect(resolveTyped(input, APP).ok, input).toBe(false);
    }
  });

  it("refuses a search too long to be an address", () => {
    expect(resolveTyped(`a ${"b".repeat(9000)}`, APP)).toEqual({
      ok: false,
      error: "That address is too long.",
    });
  });
});
