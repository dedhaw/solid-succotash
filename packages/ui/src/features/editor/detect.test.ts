import { describe, expect, it } from "vitest";
import { detectLanguage } from "./detect";
import { languageName } from "./language";

const samples: [name: string, expected: string | null, text: string][] = [
  ["nothing", null, "   \n"],
  ["a note", null, "call the dentist tomorrow\nbuy milk, eggs and bread"],
  ["a sentence with a colon", null, "Reminder: the meeting moved to 3pm."],
  ["JSON", "json", '{\n  "name": "app",\n  "version": "1.0.0"\n}'],
  ["JSON being typed", "json", '{\n  "name": '],
  ["a list of JSON objects", "json", '[{"id": 1}, {"id": 2}]'],
  ["HTML", "html", "<!doctype html>\n<html>\n<body><p>Hi</p></body>\n</html>"],
  ["an HTML fragment", "html", '<div class="card">\n  <p>Hello</p>\n</div>'],
  ["SVG", "svg", '<svg viewBox="0 0 10 10"><circle r="4" /></svg>'],
  ["XML", "xml", '<?xml version="1.0"?>\n<note><to>Ann</to></note>'],
  ["XML without a declaration", "xml", "<note>\n  <to>Ann</to>\n</note>"],
  ["a Vue component", "vue", "<template>\n  <p>Hi</p>\n</template>\n<script>\n</script>"],
  ["an SVG with a declaration", "svg", '<?xml version="1.0"?>\n<svg viewBox="0 0 1 1"></svg>'],
  ["a tag that is never closed", null, "<maybe this is a note"],
  ["a list of numbers", null, "[1, 2, 3]"],
  ["a Python script by its first line", "py", "#!/usr/bin/env python3\nx = 1"],
  ["a Node script by its first line", "js", "#!/usr/bin/env node\nx()"],
  [
    "Python",
    "py",
    "import os\n\ndef main():\n    for name in os.listdir('.'):\n        print(name)\n\nif __name__ == '__main__':\n    main()\n",
  ],
  [
    "Rust",
    "rs",
    'use std::fmt;\n\nfn main() {\n    let mut total = 0;\n    println!("{}", total);\n}\n',
  ],
  [
    "JavaScript",
    "js",
    "const fs = require('fs');\n\nfunction read(path) {\n  return fs.readFileSync(path, 'utf8');\n}\nconsole.log(read('a.txt'));\n",
  ],
  [
    "TypeScript",
    "ts",
    "interface User {\n  name: string;\n}\n\nexport function greet(user: User): string {\n  return 'Hello ' + user.name;\n}\n",
  ],
  [
    "JSX",
    "jsx",
    'import React from "react";\n\nexport function App() {\n  return (\n    <div className="app">\n      <h1>Hi</h1>\n    </div>\n  );\n}\n',
  ],
  [
    "TSX",
    "tsx",
    'import type { ReactNode } from "react";\n\nexport function Card({ children }: { children: ReactNode }) {\n  return <div className="card">{children}</div>;\n}\n',
  ],
  [
    "CSS",
    "css",
    ".card {\n  display: flex;\n  padding: 8px 12px;\n}\n\n@media (max-width: 600px) {\n  .card { display: block; }\n}\n",
  ],
  [
    "Markdown",
    "md",
    "# Release notes\n\n- [x] ship it\n- [ ] write the [docs](https://example.com)\n\nSome **bold** text.\n",
  ],
];

describe("detectLanguage", () => {
  it.each(samples)("reads %s as %s", (_name, expected, text) => {
    expect(detectLanguage(text)).toBe(expected);
  });

  it("only names languages the editor can highlight", () => {
    for (const [, expected] of samples) {
      if (expected) expect(languageName(`untitled.${expected}`)).toBe(expected);
    }
  });

  it("reads only the start of a long text", () => {
    const long = `# Title\n\n- [ ] one\n${"word ".repeat(200_000)}`;
    expect(detectLanguage(long)).toBe("md");
  });
});
