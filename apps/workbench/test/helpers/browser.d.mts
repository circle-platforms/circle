import type { Browser, LaunchOptions } from 'playwright';

/** chromium.launch, with every page of every context it opens judged at each picture (#688). */
export declare function launchTestBrowser(
  options?: LaunchOptions,
): Promise<Browser>;
