/** Counts what a language server found wrong with the file in an editor. */
import { forEachDiagnostic, setDiagnosticsEffect } from "@codemirror/lint";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

export function problemCounter(
  report: (problems: { errors: number; warnings: number }) => void,
): Extension {
  return EditorView.updateListener.of((update) => {
    const told = update.transactions.some((transaction) =>
      transaction.effects.some((effect) => effect.is(setDiagnosticsEffect)),
    );
    if (!told) return;
    let errors = 0;
    let warnings = 0;
    forEachDiagnostic(update.state, (diagnostic) => {
      if (diagnostic.severity === "error") errors += 1;
      else if (diagnostic.severity === "warning") warnings += 1;
    });
    report({ errors, warnings });
  });
}
