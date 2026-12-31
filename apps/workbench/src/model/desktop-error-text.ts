import {
  readDesktopErrorMeta,
  type DesktopErrorLevel,
} from '../../../desktop/src/desktop-error';
import { locale } from '../i18n';
import { DESKTOP_ERROR_ZH, DESKTOP_LEVEL_ZH } from '../i18n/zh-CN/errors';

const DESKTOP_LEVEL_EN = {
  error: 'ERROR',
  warn: 'WARNING',
  info: 'NOTICE',
} as const;

export interface FormattedDesktopError {
  /** Headline shown to the person: `级别 编号 一句中文` in zh-CN when numbered. */
  headline: string;
  /** Original untranslated message preserved verbatim for detail/copying. */
  detail: string;
  /** Single-line form for toasts that do not have a separate detail block. */
  inline: string;
  number?: number;
  level?: DesktopErrorLevel;
}

/**
 * Formats an error for desktop display using only structured `{ errorNumber, errorLevel }`
 * metadata assigned at the throw site. Never guesses or matches English error strings.
 */
export function formatDesktopError(
  error: unknown,
  fallback = 'action failed',
): FormattedDesktopError {
  const raw =
    error &&
    typeof error === 'object' &&
    'rawError' in error &&
    typeof (error as { rawError?: unknown }).rawError === 'string' &&
    (error as { rawError: string }).rawError
      ? (error as { rawError: string }).rawError
      : error instanceof Error && error.message
        ? error.message
        : error &&
            typeof error === 'object' &&
            'message' in error &&
            typeof (error as { message?: unknown }).message === 'string' &&
            (error as { message: string }).message
          ? (error as { message: string }).message
          : fallback;
  const meta = readDesktopErrorMeta(error);
  if (!meta) {
    return { headline: raw, detail: raw, inline: raw };
  }
  if (locale() === 'zh-CN') {
    const levelWord = DESKTOP_LEVEL_ZH[meta.errorLevel];
    const summary = DESKTOP_ERROR_ZH[meta.errorNumber];
    if (summary) {
      const headline = `${levelWord} ${meta.errorNumber} ${summary}`;
      return {
        headline,
        detail: raw,
        inline: raw && raw !== headline ? `${headline}（${raw}）` : headline,
        number: meta.errorNumber,
        level: meta.errorLevel,
      };
    }
    const headline = `${levelWord} ${meta.errorNumber}`;
    return {
      headline,
      detail: raw,
      inline: raw ? `${headline}（${raw}）` : headline,
      number: meta.errorNumber,
      level: meta.errorLevel,
    };
  }
  const levelWord = DESKTOP_LEVEL_EN[meta.errorLevel];
  const headline = `${levelWord} ${meta.errorNumber} ${raw}`;
  return {
    headline,
    detail: raw,
    inline: headline,
    number: meta.errorNumber,
    level: meta.errorLevel,
  };
}
