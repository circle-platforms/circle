import type { Page } from 'playwright';

export interface KnownFinding {
  rule: string;
  key?: string;
  keyIncludes?: string;
  issue: number;
  test?: string;
  platforms?: string[];
}
export interface Finding {
  rule: string;
  key: string;
  selector?: string;
  text?: string;
  detail?: string;
  count?: number;
}
export declare const known: KnownFinding[];
export declare const checkName: string;
export declare const SCAFFOLD: string;
export declare function isWorkbench(url: string): boolean;
export declare function knownEntry(
  finding: Pick<Finding, 'rule' | 'key'>,
  check?: string,
  platform?: string,
  list?: KnownFinding[],
): KnownFinding | undefined;
export declare function auditNow(page: Page): Promise<Finding[]>;
export declare function describeFindings(findings: Finding[]): string;
export declare function auditScreenshots(page: Page): Page;
