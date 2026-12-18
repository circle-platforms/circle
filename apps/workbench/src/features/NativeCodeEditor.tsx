import {
  DRAWER_PARTS,
  drawerFileMarkClass,
} from 'circle-design/components/drawer';
import { useLayoutEffect, useRef } from 'react';
import { cssColorHex } from '../../../../src/ink/theme.ts';
import type { GutterMark } from '../model/gutter-marks';
import { applyMonacoLocale } from './monaco-locale';
import * as monaco from 'monaco-editor/editor/editor.api';
// Monaco 0.57 exposes this runtime service entry without TypeScript declarations.
// @ts-expect-error The pinned standalone module has no declaration file.
import { StandaloneServices } from 'monaco-editor/editor/standalone/browser/standaloneServices';
import 'monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching';
import 'monaco-editor/editor/contrib/clipboard/browser/clipboard';
import 'monaco-editor/editor/contrib/contextmenu/browser/contextmenu';
import 'monaco-editor/editor/contrib/folding/browser/folding';
import 'monaco-editor/editor/contrib/multicursor/browser/multicursor';
import 'monaco-editor/editor/contrib/wordHighlighter/browser/wordHighlighter';
import 'monaco-editor/editor/contrib/find/browser/findController';
import 'monaco-editor/editor/contrib/suggest/browser/suggestController';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import 'monaco-editor/languages/definitions/typescript/register';
import 'monaco-editor/languages/definitions/javascript/register';
import './native-editor.css';

self.MonacoEnvironment = { getWorker: () => new EditorWorker() };
const editorWorkspaceIds = new Set<string>();
// Labels are presentation only: model URIs keep their stable workspace identity.
StandaloneServices.initialize({
  labelService: {
    getUriLabel(resource: monaco.Uri) {
      const firstSlash = resource.path.indexOf('/', 1);
      const workspace = resource.path.slice(
        1,
        firstSlash < 0 ? undefined : firstSlash,
      );
      if (editorWorkspaceIds.has(workspace))
        return firstSlash < 0
          ? '.'
          : resource.path.slice(firstSlash + 1) || '.';
      return resource.scheme === 'file' ? resource.fsPath : resource.path;
    },
    getUriBasenameLabel(resource: monaco.Uri) {
      return (
        resource.path.slice(resource.path.lastIndexOf('/') + 1) ||
        resource.authority
      );
    },
  },
});
export type EditorDocument = {
  path: string;
  content: string;
  revision: string;
};
export const editorDocuments = new Map<string, EditorDocument>();
export function setEditorDocument(workspace: string, document: EditorDocument) {
  const uri = editorUri(workspace, document.path).toString();
  editorDocuments.set(uri, document);
  persistBuffer(workspace, document.path);
}
/** External writes update clean models only; dirty buffers retain their CAS baseline. */
export function refreshEditorDocument(
  workspace: string,
  document: EditorDocument,
): 'updated' | 'conflict' | 'unchanged' {
  const uri = editorUri(workspace, document.path),
    previous = editorDocuments.get(uri.toString());
  const model = monaco.editor.getModel(uri);
  if (!model || !previous || previous.revision === document.revision)
    return 'unchanged';
  // Metadata-only changes advance CAS without replacing the human draft or Undo stack.
  if (previous.content === document.content) {
    setEditorDocument(workspace, document);
    return 'updated';
  }
  if (model.getValue() !== previous.content) return 'conflict';
  setEditorDocument(workspace, document);
  model.pushStackElement();
  model.pushEditOperations(
    [],
    [{ range: model.getFullModelRange(), text: document.content }],
    () => null,
  );
  model.pushStackElement();
  return 'updated';
}
function bufferKey(workspace: string, path: string) {
  return `circle.editor.buffer.v1:${workspace}:${path}`;
}
export function persistBuffer(workspace: string, path: string): boolean {
  const uri = editorUri(workspace, path).toString();
  const document = editorDocuments.get(uri),
    model = monaco.editor.getModel(monaco.Uri.parse(uri));
  if (!document || !model) return false;
  try {
    if (model.getValue() === document.content)
      localStorage.removeItem(bufferKey(workspace, path));
    else
      localStorage.setItem(
        bufferKey(workspace, path),
        JSON.stringify({ document, content: model.getValue() }),
      );
    return true;
  } catch {
    window.dispatchEvent(new CustomEvent('circle-editor-persistence-error'));
    return false;
  }
}
export function editorBuffer(workspace: string, path: string) {
  const uri = editorUri(workspace, path),
    model = monaco.editor.getModel(uri);
  return model
    ? {
        uri: uri.toString(),
        path,
        content: model.getValue(),
        version: model.getVersionId(),
      }
    : null;
}
export function pendingEditorDocuments(workspace: string) {
  return [...editorDocuments.entries()].flatMap(([uri, document]) => {
    const model = monaco.editor.getModel(monaco.Uri.parse(uri));
    return model &&
      model.uri.path.startsWith(`/${workspace}/`) &&
      model.getValue() !== document.content
      ? [
          {
            ...document,
            content: model.getValue(),
            expectedRevision: document.revision,
          },
        ]
      : [];
  });
}
const states = new Map<string, monaco.editor.ICodeEditorViewState | null>();
export const editorUri = (workspace: string, path: string) =>
  monaco.Uri.from({ scheme: 'file', path: `/${workspace}/${path}` });
export function retainedModel(
  workspace: string,
  path: string,
  content: string,
  language: string,
) {
  editorWorkspaceIds.add(workspace);
  const uri = editorUri(workspace, path);
  const existing = monaco.editor.getModel(uri);
  if (existing) return existing;
  try {
    const saved = JSON.parse(
      localStorage.getItem(bufferKey(workspace, path)) ?? 'null',
    );
    if (
      saved?.document?.path === path &&
      typeof saved.document.revision === 'string' &&
      typeof saved.document.content === 'string' &&
      typeof saved.content === 'string'
    ) {
      editorDocuments.set(uri.toString(), saved.document);
      content = saved.content;
    }
  } catch {
    /* Invalid stored drafts never replace the current disk read. */
  }
  const model = monaco.editor.createModel(content, language, uri);
  model.onDidChangeContent(() => {
    persistBuffer(workspace, path);
    window.dispatchEvent(
      new CustomEvent('circle-editor-change', { detail: { workspace, path } }),
    );
  });
  return model;
}
type Range = monaco.IRange;
/**
 * The marks beside the line numbers, as decorations the editor moves with the text: the
 * Circle design library's file marks (the old class names stay for the tests). A deletion
 * past the last line is drawn under it.
 */
function markDecorations(
  marks: GutterMark[],
  model: monaco.editor.ITextModel,
): monaco.editor.IModelDeltaDecoration[] {
  const last = model.getLineCount();
  return marks.flatMap((mark) => {
    const below = mark.kind === 'deleted' && mark.start > last;
    if (mark.start > last && !below) return [];
    const kind = below ? 'deleted-below' : mark.kind;
    return [
      {
        range: new monaco.Range(
          Math.min(mark.start, last),
          1,
          Math.min(mark.end, last),
          1,
        ),
        options: {
          isWholeLine: true,
          linesDecorationsClassName: `${drawerFileMarkClass(kind)} change-mark change-mark-${kind}`,
        },
      },
    ];
  });
}
export function NativeCodeEditor({
  workspaceId,
  sessionId,
  path,
  value,
  original,
  language,
  readOnly,
  diff,
  selection,
  marks,
  onChange,
  onSave,
  visible = true,
}: {
  workspaceId: string;
  sessionId: string;
  path: string;
  value: string;
  original?: string;
  language: string;
  readOnly: boolean;
  diff: boolean;
  visible?: boolean;
  selection?: Range;
  /**
   * Where the text differs from the last commit. Set when given; left as the editor has
   * moved them while it is not, as for text with changes of its own that are not saved.
   */
  marks?: GutterMark[];
  onChange: (value: string) => void;
  onSave: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const visibility = useRef(visible);
  visibility.current = visible;
  const owner = JSON.stringify([workspaceId, sessionId, path]);
  const selectionIdentity = selection
    ? JSON.stringify([
        selection.startLineNumber,
        selection.startColumn,
        selection.endLineNumber,
        selection.endColumn,
      ])
    : '';
  const activeEditor = useRef<{
    owner: string;
    editor: monaco.editor.IStandaloneCodeEditor;
    selectionIdentity: string;
  } | null>(null);
  const callbacks = useRef({ owner, onChange, onSave });
  callbacks.current = { owner, onChange, onSave };
  const gutter = useRef<monaco.editor.IEditorDecorationsCollection | null>(
    null,
  );
  const latestMarks = useRef(marks);
  latestMarks.current = marks;
  useLayoutEffect(() => {
    if (!container.current) return;
    applyMonacoLocale();
    const model = retainedModel(workspaceId, path, value, language);
    const uri = model.uri.toString();
    let updateTypography: (() => void) | undefined;
    const typography = () => {
      const style = getComputedStyle(document.documentElement);
      const fontSize =
        Number.parseFloat(style.getPropertyValue('--code-size')) ||
        Number.parseFloat(style.fontSize);
      return {
        fontSize,
        fontFamily: style.getPropertyValue('--mono').trim(),
        lineHeight: Math.round(fontSize * 1.8),
      };
    };
    const applyTheme = () => {
      const root = getComputedStyle(document.documentElement);
      const dark = document.documentElement.dataset.theme !== 'light';
      const color = (name: string) => cssColorHex(root.getPropertyValue(name));
      const colors: Record<string, string> = {};
      const tokens: Record<string, string> = {
        'editor.background': '--subtle',
        'editor.foreground': '--fg',
        'editorLineNumber.foreground': '--muted',
        'editorLineNumber.activeForeground': '--fg',
        'editor.selectionBackground': '--active',
        'editor.inactiveSelectionBackground': '--hover',
        'editor.lineHighlightBackground': '--surface',
        'editorCursor.foreground': '--fg',
        'editorWidget.background': '--surface',
        'editorWidget.foreground': '--fg',
        'editorWidget.border': '--border',
        'editorHoverWidget.background': '--surface',
        'editorHoverWidget.foreground': '--fg',
        'editorHoverWidget.border': '--border',
        // The suggest list and the context menu are the library's floating menus.
        'editorSuggestWidget.background': '--surface-3',
        'editorSuggestWidget.foreground': '--text-primary',
        'editorSuggestWidget.border': '--line-hairline',
        'editorSuggestWidget.selectedBackground': '--surface-pressed',
        'editorSuggestWidget.selectedForeground': '--text-primary',
        'editorSuggestWidget.highlightForeground': '--area-knowledge',
        focusBorder: '--focus-ring',
        'menu.background': '--surface-3',
        'menu.foreground': '--text-primary',
        'menu.border': '--line-hairline',
        'menu.selectionBackground': '--surface-pressed',
        'menu.selectionForeground': '--text-primary',
        'menu.separatorBackground': '--line-hairline',
        'input.background': '--input',
        'input.foreground': '--fg',
        'input.border': '--control-border',
        'inputOption.activeBackground': '--active',
        'inputOption.activeBorder': '--accent',
        'list.hoverBackground': '--hover',
        'list.activeSelectionBackground': '--active',
        'list.activeSelectionForeground': '--fg',
        'list.focusBackground': '--active',
        'list.focusForeground': '--fg',
        'editorError.foreground': '--negative-text',
        'editorWarning.foreground': '--status-warn-text',
        'editorInfo.foreground': '--status-info-text',
        'diffEditor.insertedTextBackground': '--added-bg',
        'diffEditor.removedTextBackground': '--removed-bg',
        'diffEditor.insertedLineBackground': '--write-bg',
        'diffEditor.removedLineBackground': '--removed-bg',
      };
      for (const [target, source] of Object.entries(tokens)) {
        const value = color(source);
        if (value) colors[target] = value;
      }
      monaco.editor.defineTheme('circle-native', {
        base: dark ? 'vs-dark' : 'vs',
        inherit: true,
        rules: [
          { token: 'comment', foreground: color('--muted')?.slice(1) },
          { token: 'keyword', foreground: color('--accent')?.slice(1) },
          { token: 'string', foreground: color('--secondary')?.slice(1) },
          { token: 'number', foreground: color('--secondary')?.slice(1) },
        ],
        colors,
      });
      monaco.editor.setTheme('circle-native');
      updateTypography?.();
    };
    applyTheme();
    const themeWatcher = new MutationObserver(applyTheme);
    themeWatcher.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'style'],
    });
    const options: monaco.editor.IStandaloneEditorConstructionOptions = {
      model,
      theme: 'circle-native',
      readOnly,
      automaticLayout: true,
      minimap: { enabled: false },
      padding: { top: readOnly ? 15 : 18, bottom: readOnly ? 15 : 18 },
      ...typography(),
      scrollBeyondLastLine: false,
      accessibilitySupport: 'on',
      ariaLabel: path,
      tabSize: 2,
      glyphMargin: false,
    };
    const { model: _model, ...diffOptions } = options;
    const view = diff
      ? monaco.editor.createDiffEditor(container.current, {
          ...diffOptions,
          originalEditable: false,
          renderSideBySide: true,
        })
      : monaco.editor.create(container.current, options);
    updateTypography = () => view.updateOptions(typography());
    let originalModel: monaco.editor.ITextModel | undefined;
    const editor = diff
      ? (view as monaco.editor.IStandaloneDiffEditor).getModifiedEditor()
      : (view as monaco.editor.IStandaloneCodeEditor);
    if (diff) {
      const originalUri = model.uri.with({ scheme: 'circle-original' });
      originalModel =
        monaco.editor.getModel(originalUri) ??
        monaco.editor.createModel(original ?? '', language, originalUri);
      if (originalModel.getValue() !== (original ?? ''))
        originalModel.setValue(original ?? '');
      (view as monaco.editor.IStandaloneDiffEditor).setModel({
        original: originalModel,
        modified: model,
      });
    }
    const prior = states.get(uri);
    if (prior) editor.restoreViewState(prior);
    if (selection) {
      editor.setSelection(selection);
      editor.revealRangeInCenter(selection);
    }
    activeEditor.current = { owner, editor, selectionIdentity };
    // The diff view has its own colours; marks are for the file itself.
    const marked = diff ? null : editor.createDecorationsCollection([]);
    gutter.current = marked;
    if (marked && latestMarks.current)
      marked.set(markDecorations(latestMarks.current, model));
    if (visibility.current) editor.focus();
    editor.addCommand(
      monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS,
      () => callbacks.current.owner === owner && callbacks.current.onSave(),
    );
    const disposables: monaco.IDisposable[] = [];
    const update = () => {
      if (callbacks.current.owner !== owner) return;
      callbacks.current.onChange(model.getValue());
    };
    disposables.push(model.onDidChangeContent(update));
    update();
    return () => {
      if (activeEditor.current?.editor === editor) activeEditor.current = null;
      if (gutter.current === marked) gutter.current = null;
      marked?.clear();
      states.set(uri, editor.saveViewState());
      disposables.forEach((item) => item.dispose());
      view.dispose();
      themeWatcher.disconnect();
    };
  }, [workspaceId, sessionId, path, language, readOnly, diff]);
  // New marks replace the old ones; the editor has already moved the old ones with the text.
  useLayoutEffect(() => {
    const model = monaco.editor.getModel(editorUri(workspaceId, path));
    if (marks && model) gutter.current?.set(markDecorations(marks, model));
  }, [marks, workspaceId, path]);
  // Revealing a retained source view restores focus without replacing its model.
  useLayoutEffect(() => {
    if (visible) {
      activeEditor.current?.editor.layout();
      activeEditor.current?.editor.focus();
    }
  }, [visible]);
  // Source location updates reposition the existing view. Recreating it here
  // would dispose transient widgets, such as find, after asynchronous navigation.
  useLayoutEffect(() => {
    const current = activeEditor.current;
    if (
      !selection ||
      !current ||
      current.owner !== owner ||
      current.selectionIdentity === selectionIdentity
    )
      return;
    current.selectionIdentity = selectionIdentity;
    current.editor.setSelection(selection);
    current.editor.revealRangeInCenter(selection);
    if (visibility.current) current.editor.focus();
  }, [owner, selectionIdentity]);
  // Monaco is mounted straight in the design library's editor room; hidden, as while a
  // Markdown file is read, it keeps its model and view.
  return (
    <div
      className={`${DRAWER_PARTS.fileEditor} native-code-editor`}
      hidden={!visible}
      ref={container}
    />
  );
}
