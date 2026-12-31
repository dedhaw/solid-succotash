import { expect, it } from "vitest";
import { pairLink, readPairLink } from "./pairLink";

const code = "0123456789abcdef0123456789abcdef";

it.each(["http://100.64.0.2:7433", "http://[fd7a::1]:7433", "https://my-mac.tailnet.ts.net"])(
  "carries %s and the code",
  (url) => {
    expect(readPairLink(pairLink({ url, code }))).toEqual({ url, code });
  },
);

it.each([
  "",
  "https://example.com/?url=http://100.64.0.2:7433",
  "workspace://pair",
  `workspace://run?url=http://100.64.0.2:7433&code=${code}`,
  `workspace://pair?code=${code}`,
  "workspace://pair?url=http://100.64.0.2:7433",
  "workspace://pair?url=http://100.64.0.2:7433&code=short",
  `workspace://pair?url=${encodeURIComponent("http://me:secret@100.64.0.2")}&code=${code}`,
  `workspace://pair?url=${encodeURIComponent("javascript:alert(1)")}&code=${code}`,
])("does not read %j", (link) => {
  expect(readPairLink(link)).toBeNull();
});
