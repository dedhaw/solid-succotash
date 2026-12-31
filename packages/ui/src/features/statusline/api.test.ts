import { beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonError, setDaemon } from "../../lib/daemon";
import {
  ANSI_DEFAULTS,
  cssColor,
  fetchStatusLine,
  pills,
  refreshDelay,
  type StatusLine,
} from "./api";

const fetchMock = vi.fn();

function answer(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

const STATUS: StatusLine = {
  reason: null,
  message: null,
  source: "user",
  text: "● ox\nFable 5.2 │ 42%",
  raw: "\u001b[1m● ox\u001b[0m\nFable 5.2 │ 42%\n",
  lines: [
    {
      text: "● ox",
      spans: [{ text: "● ox", bold: true, fg: "#87af87" }],
      segments: [{ text: "● ox", spans: [{ text: "● ox", bold: true, fg: "#87af87" }] }],
    },
    {
      text: "Fable 5.2 │ 42%",
      spans: [{ text: "Fable 5.2 " }, { text: "│", dim: true }, { text: " 42%", fg: "green" }],
      segments: [
        { text: "Fable 5.2", spans: [{ text: "Fable 5.2" }] },
        { text: "42%", spans: [{ text: "42%", fg: "green" }] },
      ],
    },
  ],
  truncated: false,
  refresh_interval: 15,
};

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  setDaemon({ url: "http://host:1", token: "secret" });
});

describe("fetchStatusLine", () => {
  it("posts the worktree alone when nothing else is known", async () => {
    fetchMock.mockResolvedValue(answer(STATUS));

    expect(await fetchStatusLine("/code/storefront")).toEqual(STATUS);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://host:1/api/statusline");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ Authorization: "Bearer secret" });
    expect(JSON.parse(init.body as string)).toEqual({ worktree: "/code/storefront" });
  });

  it("sends what is known about the session, and the worktree always wins", async () => {
    fetchMock.mockResolvedValue(answer(STATUS));
    const controller = new AbortController();
    const context = {
      session_id: "ses-1",
      model: { id: "claude-fable-5-2", display_name: "Fable 5.2" },
      columns: 90,
      extra: { cost: { total_cost_usd: 3.2 } },
      worktree: "/not/this/one",
    };

    await fetchStatusLine("/w", context, controller.signal);

    const init = (fetchMock.mock.calls[0] as [string, RequestInit])[1];
    expect(JSON.parse(init.body as string)).toEqual({ ...context, worktree: "/w" });
    expect(init.signal).toBe(controller.signal);
  });

  it("resolves when there is no status line, and rejects for an unknown worktree", async () => {
    const none: StatusLine = {
      ...STATUS,
      reason: "not_configured",
      message: "no statusLine command in the Claude Code settings",
      source: null,
      text: "",
      raw: "",
      lines: [],
      refresh_interval: null,
    };
    fetchMock.mockResolvedValueOnce(answer(none));
    expect(pills(await fetchStatusLine("/w"))).toEqual([]);

    fetchMock.mockResolvedValueOnce(
      answer(
        { code: "not_found", message: "/x is not a worktree of a registered repository" },
        404,
      ),
    );
    const error = await fetchStatusLine("/x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DaemonError);
    expect(error).toMatchObject({ status: 404, code: "not_found" });
  });
});

describe("pills", () => {
  it("is one pill per line by default, keeping separators inside", () => {
    expect(pills(STATUS).map((pill) => pill.text)).toEqual(["● ox", "Fable 5.2 │ 42%"]);
    expect(pills(STATUS)[1]?.spans).toBe(STATUS.lines[1]?.spans);
  });

  it("cuts lines at their separators when asked", () => {
    expect(pills(STATUS, true).map((pill) => pill.text)).toEqual(["● ox", "Fable 5.2", "42%"]);
  });
});

describe("cssColor", () => {
  it("passes exact colours through and leaves terminal colours to the theme", () => {
    expect(cssColor("#C1542D")).toBe("#C1542D");
    expect(cssColor("green")).toBe(`var(--ansi-green, ${ANSI_DEFAULTS.green})`);
    expect(cssColor("bright-black")).toBe(
      `var(--ansi-bright-black, ${ANSI_DEFAULTS["bright-black"]})`,
    );
    expect(Object.keys(ANSI_DEFAULTS)).toHaveLength(16);
  });

  it("has no opinion about a missing or unknown colour", () => {
    expect(cssColor(undefined)).toBeUndefined();
    expect(cssColor("url(javascript:alert(1))")).toBeUndefined();
    expect(cssColor("bright-pink")).toBeUndefined();
    expect(cssColor("constructor")).toBeUndefined();
    expect(cssColor("#12345")).toBeUndefined();
  });
});

describe("refreshDelay", () => {
  it("turns the user's refresh interval into milliseconds", () => {
    expect(refreshDelay(STATUS)).toBe(15000);
    expect(refreshDelay({ refresh_interval: null })).toBeNull();
    expect(refreshDelay({ refresh_interval: 0 })).toBeNull();
  });
});
