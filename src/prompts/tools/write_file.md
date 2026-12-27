Writes a file to the local filesystem.

Usage:
- This tool will overwrite the existing file if there is one at the provided path.
- Prefer reading existing files first to preserve context; prefer edit_file for targeted changes.
- ALWAYS prefer editing existing files in the codebase. NEVER write new files unless explicitly required.
- NEVER create documentation files (*.md) or README files unless the user explicitly asks for them.
- Do not write emojis to files unless asked.
