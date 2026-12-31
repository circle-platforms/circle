import { locale } from '../i18n';
import type { WorkbenchSnapshot } from './types';

/**
 * Selects the localized indexed message line (`0-15`) for desktop views:
 * Simplified Chinese (`<级别> <编号> <一句中文>`) in `zh-CN` UI when supplied,
 * falling back to the English line; English UI always shows the English line.
 */
export function pickIndexedLine(en?: string, zh?: string): string | undefined {
  return locale() === 'zh-CN' ? (zh ?? en) : en;
}

export function pickNoticeLine(
  runtime: WorkbenchSnapshot['runtime'] | undefined,
  key: string | undefined,
): string | undefined {
  if (!key || !runtime) return undefined;
  return pickIndexedLine(
    runtime.noticeLines?.[key],
    runtime.noticeLinesZh?.[key],
  );
}
