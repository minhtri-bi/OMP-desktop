import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { yaml } from "@codemirror/lang-yaml";
import { bracketMatching, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import {
  EditorState,
  type Extension,
  Prec,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import type { LineAnchor } from "../../shared/contracts";
import type { OpenTab } from "../state/shell-state";

export interface SourceEditorCallbacks {
  onDocChanged: (tabKey: string, content: string, lineCount: number) => void;
  onSaveRequested: (tabKey: string) => void;
}

const setAnchorEffect = StateEffect.define<LineAnchor | undefined>();

const anchorField = StateField.define<LineAnchor | undefined>({
  create: () => undefined,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setAnchorEffect)) {
        return effect.value;
      }
    }
    return value;
  },
});

function buildLineDecorations(view: EditorView): DecorationSet {
  const anchor = view.state.field(anchorField);
  const builder = new RangeSetBuilder<Decoration>();
  let lastLineFrom = -1;

  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = view.state.doc.lineAt(pos);
      if (line.from > lastLineFrom) {
        lastLineFrom = line.from;
        const isHighlighted =
          anchor !== undefined &&
          line.number >= anchor.startLine &&
          line.number <= (anchor.endLine ?? anchor.startLine);
        builder.add(
          line.from,
          line.from,
          Decoration.line({
            attributes: {
              class: isHighlighted ? "source-line highlighted" : "source-line",
              "data-line": String(line.number),
            },
          }),
        );
      }
      if (line.to >= view.state.doc.length) {
        break;
      }
      pos = line.to + 1;
    }
  }

  return builder.finish();
}

const lineDecorationsPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildLineDecorations(view);
    }

    update(update: ViewUpdate): void {
      const anchorChanged = update.transactions.some((tr) =>
        tr.effects.some((ef) => ef.is(setAnchorEffect)),
      );
      if (update.docChanged || update.viewportChanged || anchorChanged) {
        this.decorations = buildLineDecorations(update.view);
      }
    }
  },
  {
    decorations: (v) => v.decorations,
  },
);

const warmPaperTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--bg-surface)",
    color: "var(--ink-primary)",
    fontFamily: "var(--font-mono)",
    fontSize: "12.5px",
    lineHeight: "1.55",
  },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily: "var(--font-mono)",
  },
  ".cm-content": {
    padding: "10px 0",
    caretColor: "var(--accent)",
  },
  ".cm-line": {
    padding: "0 14px 0 10px",
  },
  ".cm-gutters": {
    backgroundColor: "var(--bg-sidebar)",
    color: "var(--ink-muted)",
    borderRight: "1px solid var(--border-hairline)",
    minWidth: "46px",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 10px 0 8px",
  },
  ".cm-activeLine": {
    backgroundColor: "rgba(29, 111, 90, 0.05)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "rgba(29, 111, 90, 0.08)",
    color: "var(--ink-primary)",
  },
  ".cm-selectionBackground, ::selection": {
    backgroundColor: "rgba(29, 111, 90, 0.18) !important",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-panels": {
    backgroundColor: "var(--bg-sidebar)",
    color: "var(--ink-primary)",
    borderColor: "var(--border-hairline)",
  },
});

const warmPaperHighlight = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.moduleKeyword], color: "#7c2d12", fontWeight: "600" },
  { tag: [tags.string, tags.special(tags.string)], color: "#124c3d" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: "#7b776e", fontStyle: "italic" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "#9a3412" },
  { tag: [tags.typeName, tags.className, tags.namespace], color: "#1e40af" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "#0f5132" },
  { tag: [tags.propertyName, tags.attributeName], color: "#334155" },
  { tag: [tags.operator, tags.punctuation], color: "#5c5952" },
  { tag: [tags.heading, tags.strong], color: "#1c1b18", fontWeight: "700" },
  { tag: [tags.emphasis], fontStyle: "italic" },
  { tag: [tags.tagName], color: "#1d6f5a" },
]);

function languageExtensionFor(language: string): Extension {
  switch (language) {
    case "typescript":
      return javascript({ typescript: true, jsx: true });
    case "javascript":
      return javascript({ jsx: true });
    case "json":
      return json();
    case "markdown":
      return markdown();
    case "html":
      return html();
    case "css":
      return css();
    case "python":
      return python();
    case "yaml":
      return yaml();
    case "rust":
      return rust();
    default:
      return [];
  }
}

function detectLineEnding(content: string): "\r\n" | "\n" {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

function sameAnchor(a: LineAnchor | undefined, b: LineAnchor | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.startLine === b.startLine && a.endLine === b.endLine;
}

export class SourceEditorController {
  private view: EditorView | null = null;
  private activeTabKey: string | null = null;
  private readonly statesByTabKey = new Map<string, EditorState>();
  private readonly readOnlyByTabKey = new Map<string, boolean>();
  private callbacks: SourceEditorCallbacks | null = null;

  constructor(private readonly containerEl: HTMLElement) {}

  private createTabState(
    tabKey: string,
    content: string,
    language: string,
    readOnly: boolean,
    anchor: LineAnchor | undefined,
  ): EditorState {
    const lineEnding = detectLineEnding(content);
    const saveKeymap = Prec.highest(
      keymap.of([
        {
          key: "Mod-s",
          preventDefault: true,
          run: () => {
            if (!readOnly) {
              this.callbacks?.onSaveRequested(tabKey);
            }
            return true;
          },
        },
      ]),
    );

    const extensions: Extension[] = [
      EditorState.lineSeparator.of(lineEnding),
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      drawSelection(),
      bracketMatching(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      warmPaperTheme,
      syntaxHighlighting(warmPaperHighlight),
      languageExtensionFor(language),
      anchorField.init(() => anchor),
      lineDecorationsPlugin,
      EditorState.readOnly.of(readOnly),
      EditorView.editable.of(!readOnly),
      saveKeymap,
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          this.statesByTabKey.set(tabKey, update.state);
          const nextContent = update.state.sliceDoc(0);
          this.callbacks?.onDocChanged(tabKey, nextContent, update.state.doc.lines);
        }
      }),
    ];

    return EditorState.create({
      doc: content,
      extensions,
    });
  }

  private scrollToAnchor(anchor: LineAnchor | undefined): void {
    if (!this.view || !anchor || this.view.state.doc.lines === 0) {
      return;
    }
    const clampedLine = Math.max(1, Math.min(anchor.startLine, this.view.state.doc.lines));
    const linePos = this.view.state.doc.line(clampedLine).from;
    this.view.dispatch({
      effects: EditorView.scrollIntoView(linePos, { y: "center" }),
    });
  }

  mountTab(tab: OpenTab, callbacks: SourceEditorCallbacks): void {
    this.callbacks = callbacks;
    const data = tab.sourceData;
    if (!data) return;

    if (this.view && this.activeTabKey) {
      this.statesByTabKey.set(this.activeTabKey, this.view.state);
    }

    const readOnly = Boolean(tab.readOnlyReason);
    let nextState = this.statesByTabKey.get(tab.tabKey);
    const prevReadOnly = this.readOnlyByTabKey.get(tab.tabKey);

    if (!nextState || prevReadOnly !== readOnly) {
      const initialContent = tab.draftContent ?? data.content;
      nextState = this.createTabState(
        tab.tabKey,
        initialContent,
        data.language,
        readOnly,
        tab.descriptor?.anchor,
      );
      this.statesByTabKey.set(tab.tabKey, nextState);
      this.readOnlyByTabKey.set(tab.tabKey, readOnly);
    }

    if (!this.view) {
      this.containerEl.innerHTML = "";
      this.view = new EditorView({
        state: nextState,
        parent: this.containerEl,
      });
    } else if (this.activeTabKey !== tab.tabKey || this.view.state !== nextState) {
      this.view.setState(nextState);
    }

    this.activeTabKey = tab.tabKey;

    const currentAnchor = this.view.state.field(anchorField);
    if (!sameAnchor(currentAnchor, tab.descriptor?.anchor)) {
      this.view.dispatch({
        effects: setAnchorEffect.of(tab.descriptor?.anchor),
      });
      this.statesByTabKey.set(tab.tabKey, this.view.state);
    }
    this.scrollToAnchor(tab.descriptor?.anchor);
  }

  replaceDocument(tab: OpenTab, newContent: string): void {
    const data = tab.sourceData;
    if (!data) return;
    const readOnly = Boolean(tab.readOnlyReason);
    const freshState = this.createTabState(
      tab.tabKey,
      newContent,
      data.language,
      readOnly,
      tab.descriptor?.anchor,
    );
    this.statesByTabKey.set(tab.tabKey, freshState);
    this.readOnlyByTabKey.set(tab.tabKey, readOnly);

    if (this.view && this.activeTabKey === tab.tabKey) {
      this.view.setState(freshState);
      this.scrollToAnchor(tab.descriptor?.anchor);
    }
  }

  updateAnchor(tabKey: string, anchor: LineAnchor | undefined): void {
    if (this.view && this.activeTabKey === tabKey) {
      this.view.dispatch({
        effects: setAnchorEffect.of(anchor),
      });
      this.statesByTabKey.set(tabKey, this.view.state);
      this.scrollToAnchor(anchor);
      return;
    }
    const cached = this.statesByTabKey.get(tabKey);
    if (cached) {
      const updated = cached.update({
        effects: setAnchorEffect.of(anchor),
      }).state;
      this.statesByTabKey.set(tabKey, updated);
    }
  }

  getContent(tabKey: string): string | null {
    if (this.view && this.activeTabKey === tabKey) {
      return this.view.state.sliceDoc(0);
    }
    const cached = this.statesByTabKey.get(tabKey);
    return cached ? cached.sliceDoc(0) : null;
  }

  disposeTab(tabKey: string): void {
    this.statesByTabKey.delete(tabKey);
    this.readOnlyByTabKey.delete(tabKey);
    if (this.activeTabKey === tabKey) {
      this.activeTabKey = null;
      if (this.view) {
        this.view.destroy();
        this.view = null;
      }
      this.containerEl.innerHTML = "";
    }
  }
}
