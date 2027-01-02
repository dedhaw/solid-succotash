/**
 * The files a language server is told about: the ones open in an editor. As
 * the client's own default, plus two things the app needs: a file may be
 * shown by more than one editor, and a jump to another file opens its tab.
 */
import { jumpToDefinition, LSPPlugin, Workspace, type WorkspaceFile } from "@codemirror/lsp-client";
import { EditorSelection, type Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { pathOfUri } from "./languages";

/** Shows the file at an absolute path and answers with its editor, or null when it cannot. */
export type Display = (path: string) => Promise<EditorView | null>;

let display: Display | null = null;

/** The editor feature says how a file is brought on screen. */
export function setDisplay(next: Display | null): void {
  display = next;
}

class OpenFile implements WorkspaceFile {
  constructor(
    readonly uri: string,
    readonly languageId: string,
    public version: number,
    public doc: Text,
    readonly views: EditorView[],
  ) {}

  getView(main?: EditorView): EditorView | null {
    return main && this.views.includes(main) ? main : (this.views[0] ?? null);
  }
}

export class EditorWorkspace extends Workspace {
  files: OpenFile[] = [];
  private versions = new Map<string, number>();

  private nextVersion(uri: string): number {
    const next = (this.versions.get(uri) ?? -1) + 1;
    this.versions.set(uri, next);
    return next;
  }

  syncFiles() {
    const updates = [];
    for (const file of this.files) {
      const view = file.views[0];
      const plugin = view && LSPPlugin.get(view);
      if (!plugin || plugin.unsyncedChanges.empty) continue;
      updates.push({ file, prevDoc: file.doc, changes: plugin.unsyncedChanges });
      file.doc = view.state.doc;
      file.version = this.nextVersion(file.uri);
      plugin.clear();
    }
    return updates;
  }

  openFile(uri: string, languageId: string, view: EditorView): void {
    const open = this.files.find((file) => file.uri === uri);
    if (open) {
      // A second editor on the file: the server goes on hearing from the first.
      open.views.push(view);
      return;
    }
    const file = new OpenFile(uri, languageId, this.nextVersion(uri), view.state.doc, [view]);
    this.files.push(file);
    this.client.didOpen(file);
  }

  closeFile(uri: string, view: EditorView): void {
    const file = this.files.find((candidate) => candidate.uri === uri);
    if (!file) return;
    const at = file.views.indexOf(view);
    if (at >= 0) file.views.splice(at, 1);
    if (file.views.length > 0) return;
    this.files = this.files.filter((candidate) => candidate !== file);
    this.client.didClose(uri);
  }

  override async displayFile(uri: string): Promise<EditorView | null> {
    const open = this.getFile(uri)?.getView();
    const path = pathOfUri(uri);
    if (!path || !display) return open ?? null;
    return (await display(path)) ?? open ?? null;
  }
}

/** Command or Control and a click goes to where the name under it is defined. */
export const clickToDefinition = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (event.button !== 0 || !(event.metaKey || event.ctrlKey) || event.altKey) return false;
    if (!LSPPlugin.get(view)) return false;
    const at = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (at === null) return false;
    view.dispatch({ selection: EditorSelection.cursor(at) });
    return jumpToDefinition(view);
  },
});
