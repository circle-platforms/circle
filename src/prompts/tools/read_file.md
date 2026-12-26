Read a file or directory from the local filesystem. If the path does not exist, an error is returned.

Usage:
- Give a workspace-relative path, or a real absolute path (`/home/…`, `~/…`, a Windows drive). A leading slash is a host path, not a path inside the workspace.
- Returns up to 2000 lines and 75,000 characters, and says when the file goes on. `offset` is the number of source lines to skip (0-indexed); displayed line numbers are 1-indexed. A non-positive limit reads no lines.
- Use `grep` for specific content in a large file, and `glob` when the path is unknown.
- Each line is its number, a tab and its content. Directories list one entry per line, with `/` on subdirectories. Lines over 2000 characters show a `char_offset` notice; pass `char_offset` and `char_limit` to read more.
- Read several known files in parallel. Do not take tiny slices (30 lines) when a larger window fits.
- Image files and PDFs come back as attachments.
