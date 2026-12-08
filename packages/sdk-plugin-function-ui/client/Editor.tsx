import { javascript, javascriptLanguage } from "@codemirror/lang-javascript";
import { syntaxHighlighting } from "@codemirror/language";
import { linter, setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { Compartment, EditorState } from "@codemirror/state";
import { oneDarkHighlightStyle } from "@codemirror/theme-one-dark";
import { EditorView, placeholder as placeholderExtension } from "@codemirror/view";
import { basicSetup } from "codemirror";
import { useEffect, useRef } from "react";
import { changedByEditor, fromProps } from "../src/editor-sync";

const typescriptSupport = javascript({ typescript: true });

function syntaxErrors(source: string): Diagnostic[] {
  const found: Diagnostic[] = [];
  typescriptSupport.language.parser.parse(source).iterate({
    enter: (node) => {
      if (!node.type.isError) return;
      const to = Math.min(Math.max(node.to, node.from + 1), source.length);
      found.push({ from: Math.min(node.from, to), to, severity: "error", message: "Syntax error" });
    },
  });
  return found;
}

interface EditorProps {
  value: string;
  onChange: (value: string) => void;
  dark: boolean;
  label: string;
  typescript?: boolean;
  placeholder?: string;
  diagnostics?: Diagnostic[];
  invalid?: boolean;
}

export function Editor({
  value,
  onChange,
  dark,
  label,
  typescript = false,
  placeholder,
  diagnostics = [],
  invalid = false,
}: EditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const theme = useRef(new Compartment());
  const latest = useRef({ onChange, dark });
  latest.current = { onChange, dark };

  useEffect(() => {
    const editor = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: value,
        extensions: [
          basicSetup,
          typescript
            ? [typescriptSupport, linter((view) => syntaxErrors(view.state.doc.toString()))]
            : javascriptLanguage.configure({ top: "SingleExpression" }).extension,
          EditorView.contentAttributes.of({ "aria-label": label }),
          ...(placeholder === undefined ? [] : [placeholderExtension(placeholder)]),
          theme.current.of(latest.current.dark ? syntaxHighlighting(oneDarkHighlightStyle) : []),
          EditorView.theme({
            "&": { fontSize: "14px", height: "100%", color: "var(--foreground)" },
            ".cm-scroller": { overflow: "auto", fontFamily: "var(--studio-font-mono)" },
            "&.cm-editor": { backgroundColor: "var(--studio-sunk)" },
            ".cm-content": { caretColor: "var(--foreground)" },
            ".cm-cursor": { borderLeftColor: "var(--foreground)" },
            ".cm-tooltip, .cm-panels": {
              backgroundColor: "var(--popover)",
              color: "var(--popover-foreground)",
              border: "1px solid var(--border)",
            },
            ".cm-panels input, .cm-panels button": {
              backgroundColor: "var(--studio-sunk)",
              backgroundImage: "none",
              color: "var(--popover-foreground)",
              border: "1px solid var(--border)",
            },
            ".cm-panels label": { color: "var(--popover-foreground)" },
            ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
              backgroundColor: "var(--accent)",
              color: "var(--accent-foreground)",
            },
            ".cm-gutters": {
              backgroundColor: "var(--studio-sunk)",
              borderRight: "1px solid var(--border)",
              color: "var(--muted-foreground)",
            },
            ".cm-activeLine, .cm-activeLineGutter": {
              backgroundColor: "color-mix(in srgb, var(--border) 45%, transparent)",
            },
            "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
              backgroundColor: "var(--accent)",
            },
            ".cm-lintRange-error": {
              backgroundColor: "color-mix(in srgb, var(--studio-error) 18%, transparent)",
            },
          }),
          EditorView.updateListener.of((update) => {
            if (changedByEditor(update)) latest.current.onChange(update.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = editor;
    return () => editor.destroy();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the editor owns its document after mount
  }, []);

  useEffect(() => {
    view.current?.dispatch({
      effects: theme.current.reconfigure(dark ? syntaxHighlighting(oneDarkHighlightStyle) : []),
    });
  }, [dark]);

  useEffect(() => {
    const editor = view.current;
    if (editor === null || editor.state.doc.toString() === value) return;
    editor.dispatch({
      changes: { from: 0, to: editor.state.doc.length, insert: value },
      annotations: fromProps.of(true),
    });
  }, [value]);

  useEffect(() => {
    const editor = view.current;
    if (editor === null || typescript) return;
    const length = editor.state.doc.length;
    editor.dispatch(
      setDiagnostics(
        editor.state,
        diagnostics.map((d) => ({
          ...d,
          from: Math.min(d.from, length),
          to: Math.min(d.to, length),
        })),
      ),
    );
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- `typescript` never changes after mount
  }, [diagnostics]);

  return (
    <div
      ref={host}
      className="fr-frame astw:overflow-hidden astw:rounded-md astw:border"
      data-invalid={invalid}
      style={{ height: "100%" }}
    />
  );
}
