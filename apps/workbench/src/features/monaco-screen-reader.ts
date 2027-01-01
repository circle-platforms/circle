import {
  SimpleScreenReaderContent as Content,
  type ScreenReaderContext,
  type ScreenReaderText,
} from 'monaco-editor/editor/browser/controller/editContext/native/screenReaderContentSimple';

/**
 * The hidden text through which a screen reader reads the editor; vite.config.ts puts it in
 * the place of Monaco's own. Monaco gives a selection made in that text to the editor, and
 * tells its own from a screen reader's by the time alone: on a busy computer its own came
 * back. A long selection is cut to 1,001 characters in that text, and folded lines are not in
 * it, so after select all the editor had only a part selected, and a paste kept the rest of
 * the old file (#229). When the range is the one that the editor marked itself, the editor
 * keeps the selection it has, however late the range comes back.
 */
export class SimpleScreenReaderContent extends Content {
  _getEditorSelectionFromDomRange(
    context: ScreenReaderContext,
    shown: ScreenReaderText,
    direction: string,
    range: Range,
  ) {
    const marks = [shown.selectionStart, shown.selectionEnd];
    if (
      range.startOffset !== Math.min(...marks) ||
      range.endOffset !== Math.max(...marks)
    )
      return super._getEditorSelectionFromDomRange(
        context,
        shown,
        direction,
        range,
      );
    return context.viewModel.getSelection();
  }
}
