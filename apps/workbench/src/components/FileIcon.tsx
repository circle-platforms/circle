import {
  FILE_KIND_ICON,
  fileKind,
  fileTypeClass,
} from 'circle-design/components/file-icon';
import { BASE } from 'circle-design/base';
import {
  File,
  FileArchive,
  FileBraces,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  Folder,
} from 'lucide-react';

// The design library names each kind's glyph; these are the same Lucide icons.
const GLYPHS = {
  'file-spreadsheet': FileSpreadsheet,
  'file-text': FileText,
  'file-braces': FileBraces,
  'file-code': FileCode,
  'file-image': FileImage,
  'file-archive': FileArchive,
  folder: Folder,
  file: File,
} as const;

/** A file's type as the design library marks it: one monochrome glyph per kind of file.
 * Colour belongs to a file's change, not to its type. */
export function FileIcon({ name }: { name: string }) {
  const Glyph =
    GLYPHS[FILE_KIND_ICON[fileKind(name).kind] as keyof typeof GLYPHS];
  return (
    <span className={`${fileTypeClass()} file-icon`} aria-hidden="true">
      <Glyph size={16} className={BASE.icon} />
    </span>
  );
}
