// Every component check starts its browser here, so that each page it takes a picture of is also judged against
// the design library (helpers/conformance.mjs, #688).
import { chromium } from 'playwright';
import { auditScreenshots } from './conformance.mjs';

/** chromium.launch, with every page of every context it opens judged at each picture. */
export async function launchTestBrowser(options) {
  const browser = await chromium.launch(options);
  const watch = (context) => {
    if (context.__circleConformance) return context;
    context.__circleConformance = true;
    for (const page of context.pages()) auditScreenshots(page);
    context.on('page', auditScreenshots);
    return context;
  };
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => watch(await newContext(...args));
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...args) => {
    const page = await newPage(...args);
    watch(page.context());
    return auditScreenshots(page);
  };
  return browser;
}
