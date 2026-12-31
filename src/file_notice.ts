/** Only an explicit filesystem error identifies the failure. */
export function fileNotice(error: unknown, saving = false) {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') return;
  if (
    code === 'ERR_ENCODING_INVALID_ENCODED_DATA' ||
    ['ENOENT', 'ENOTDIR', 'EISDIR'].includes(code)
  )
    return 'invalid_file_input';
  if (['EACCES', 'EPERM', 'EIO', 'ENOSPC', 'EROFS'].includes(code))
    return saving ? 'file_write_failed' : 'file_read_failed';
}
