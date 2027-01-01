/** Minimal contracts for the version-pinned Monaco 0.57 locale adapter. */
declare module 'monaco-editor/platform/actions/common/actions' {
  export const MenuId: Record<string, { id: string }>;
  export const MenuRegistry: {
    getCommands(): Map<string, Record<string, unknown>>;
    getMenuItems(menu: { id?: string }): Record<string, unknown>[];
  };
}
declare module 'monaco-editor/editor/browser/editorExtensions' {
  export const EditorExtensionsRegistry: {
    getEditorActions(): { id: string; label: string; alias: string }[];
  };
}

declare module 'monaco-editor/editor/browser/controller/editContext/native/screenReaderContentSimple' {
  import type { Selection } from 'monaco-editor/editor/editor.api';
  export interface ScreenReaderContext {
    /** Its selection is the editor's, in the lines of the file. */
    viewModel: { getSelection(): Selection };
  }
  export interface ScreenReaderText {
    /** Where the hidden text marks the editor's selection. */
    selectionStart: number;
    selectionEnd: number;
  }
  export class SimpleScreenReaderContent {
    _getEditorSelectionFromDomRange(
      context: ScreenReaderContext,
      shown: ScreenReaderText,
      direction: string,
      range: Range,
    ): Selection;
  }
}
