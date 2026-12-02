// The marker a notice opens with, where it has one: the conversation draws it in the marker column. A failure
// opens with `✖`; a line without a marker is a plain notice.

/** The command as you typed it, above what it left in the conversation. */
export const COMMAND_MARK = '› ';
/** A lit lamp: what the line is about is there now. */
export const DONE_MARK = '● ';
/** A lamp that waits for you; the line is replaced by how the wait ended. */
export const WAITING_MARK = '◌ ';
