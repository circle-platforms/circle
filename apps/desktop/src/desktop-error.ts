export type DesktopErrorLevel = 'error' | 'warn' | 'info';

export interface DesktopErrorMeta {
  errorNumber: number;
  errorLevel: DesktopErrorLevel;
}

/**
 * Structured desktop error: assigns a numeric code and level at the throw site
 * while keeping the original untruncated English message intact for details.
 */
export class DesktopError extends Error implements DesktopErrorMeta {
  readonly errorNumber: number;
  readonly errorLevel: DesktopErrorLevel;
  constructor(
    errorNumber: number,
    message: string,
    errorLevel: DesktopErrorLevel = 'error',
  ) {
    super(message);
    this.name = 'DesktopError';
    this.errorNumber = errorNumber;
    this.errorLevel = errorLevel;
  }
}

export function desktopError(
  errorNumber: number,
  message: string,
  errorLevel: DesktopErrorLevel = 'error',
): DesktopError {
  return new DesktopError(errorNumber, message, errorLevel);
}

export function readDesktopErrorMeta(
  value: unknown,
): DesktopErrorMeta | undefined {
  const seen = new Set<unknown>();
  let current: unknown = value;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const record = current as {
      errorNumber?: unknown;
      errorLevel?: unknown;
      cause?: unknown;
    };
    if (
      typeof record.errorNumber === 'number' &&
      Number.isInteger(record.errorNumber) &&
      record.errorNumber >= 1000 &&
      record.errorNumber <= 9999
    ) {
      const level = record.errorLevel;
      const errorLevel: DesktopErrorLevel =
        level === 'warn' || level === 'info' ? level : 'error';
      return { errorNumber: record.errorNumber, errorLevel };
    }
    current = record.cause;
  }
  return undefined;
}

export interface DesktopErrorIpcEnvelope {
  readonly __circleDesktopError: true;
  readonly name: string;
  readonly message: string;
  readonly errorNumber: number;
  readonly errorLevel: DesktopErrorLevel;
}

export function encodeDesktopErrorEnvelope(
  error: unknown,
): DesktopErrorIpcEnvelope | undefined {
  const meta = readDesktopErrorMeta(error);
  if (!meta) return undefined;
  const name =
    error instanceof Error && error.name
      ? error.name
      : error &&
          typeof error === 'object' &&
          'name' in error &&
          typeof (error as { name?: unknown }).name === 'string' &&
          (error as { name: string }).name
        ? (error as { name: string }).name
        : 'DesktopError';
  const message =
    error instanceof Error
      ? error.message
      : error &&
          typeof error === 'object' &&
          'message' in error &&
          typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : String(error);
  return {
    __circleDesktopError: true,
    name,
    message,
    errorNumber: meta.errorNumber,
    errorLevel: meta.errorLevel,
  };
}

export function unwrapDesktopErrorEnvelope<T>(reply: unknown): T {
  if (
    reply &&
    typeof reply === 'object' &&
    (reply as { __circleDesktopError?: unknown }).__circleDesktopError === true
  ) {
    const envelope = reply as Partial<DesktopErrorIpcEnvelope>;
    const meta = readDesktopErrorMeta(envelope);
    // Electron's contextBridge strips custom own properties on Error rejections,
    // so reject with a plain object carrying structured DesktopError metadata.
    throw {
      name: typeof envelope.name === 'string' ? envelope.name : 'DesktopError',
      message:
        typeof envelope.message === 'string'
          ? envelope.message
          : 'runtime action failed',
      ...(meta
        ? { errorNumber: meta.errorNumber, errorLevel: meta.errorLevel }
        : {}),
    };
  }
  return reply as T;
}
