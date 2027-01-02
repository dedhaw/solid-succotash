import {
  autocompletion,
  type Completion,
  completionStatus,
  startCompletion,
} from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ghostText } from "./ghost";

const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** An editor with `doc`, the cursor at its end and these completions open, the first selected. */
async function offered(doc: string, options: Completion[]): Promise<EditorState> {
  const view = new EditorView({
    parent: document.body.appendChild(document.createElement("div")),
    state: EditorState.create({
      doc,
      selection: { anchor: doc.length },
      extensions: autocompletion({
        override: [
          (context) => {
            const word = context.matchBefore(/\w*/);
            return { from: word ? word.from : context.pos, options, filter: false };
          },
        ],
      }),
    }),
  });
  views.push(view);
  startCompletion(view);
  await vi.waitFor(() => expect(completionStatus(view.state)).toBe("active"));
  return view.state;
}

describe("what Tab would write", () => {
  it("is the rest of the selected completion", async () => {
    expect(ghostText(await offered("let x = gre", [{ label: "greet" }]))).toBe("et");
    expect(ghostText(await offered("GRE", [{ label: "greet" }]))).toBe("et");
  });

  it("is all of it when nothing of it is typed yet", async () => {
    expect(ghostText(await offered("greeter.", [{ label: "name" }]))).toBe("name");
    expect(ghostText(await offered("", [{ label: "name" }]))).toBe("name");
  });

  it("is what the completion writes, when that is not its name", async () => {
    const state = await offered("pri", [{ label: "println", apply: 'println!("")' }]);
    expect(ghostText(state)).toBe('ntln!("")');
  });

  it("is nothing when the completion does not go on from what is typed", async () => {
    expect(ghostText(await offered("gt", [{ label: "greet" }]))).toBeNull();
    // `re` is inside the typed word, not its start.
    expect(ghostText(await offered("store", [{ label: "restore" }]))).toBeNull();
    // All of it is there already.
    expect(ghostText(await offered("greet", [{ label: "greet" }]))).toBeNull();
  });

  it("is nothing with no list open, or with more than a cursor", async () => {
    expect(ghostText(EditorState.create({ doc: "gre" }))).toBeNull();
    const state = await offered("gre", [{ label: "greet" }]);
    expect(ghostText(state.update({ selection: { anchor: 0, head: 3 } }).state)).toBeNull();
  });
});
