import type { BuildInfo } from '../src/build_info.js';
export function readCheckout(sources?: string[], root?: string): BuildInfo;
export function writeBuildInfo(out: string, alsoFrom?: string[]): void;
