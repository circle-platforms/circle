/** The boxes the workspace lays out around the browser's page. */
export const BROWSER_LAYOUT = [
  '.ch-wb-main',
  '.ch-wb-drawer',
  '.ch-wb-overview',
  '.work-drawer',
  '.browser-tabs',
  '.browser-address',
  '.native-browser-frame',
  '.native-browser-viewport',
  '.composer-area',
];

/**
 * Waits until two animation frames in a row lay out the same boxes. Opening a mode steps
 * the overview aside and sizes the drawer's column over a frame or two: a picture or a
 * measurement taken before that shows neither layout.
 */
export async function settledLayout(page, selectors = BROWSER_LAYOUT) {
  let previous = '';
  for (let attempt = 0; attempt < 50; attempt++) {
    const boxes = await page.evaluate(
      (selectors) =>
        new Promise((resolve) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() =>
              resolve(
                JSON.stringify(
                  selectors.map((selector) => {
                    const node = document.querySelector(selector);
                    if (!node) return null;
                    const box = node.getBoundingClientRect();
                    return [box.x, box.y, box.width, box.height];
                  }),
                ),
              ),
            ),
          ),
        ),
      selectors,
    );
    if (boxes === previous) return;
    previous = boxes;
  }
  throw Error('the layout did not settle: ' + previous);
}

/**
 * Waits for the frame's own moves to end: in a narrow window the drawer slides in over the
 * conversation, and out again, and the sidebar slides in and out below 760 px. A box measured
 * while one runs is part way there.
 */
export async function frameMoved(page) {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter(
          (animation) =>
            animation.effect?.target instanceof Element &&
            animation.effect.target.matches(
              '.ch-wb-layout, .ch-wb-layout > :is(.ch-wb-nav, .ch-wb-drawer, .ch-wb-scrim)',
            ),
        )
        .map((animation) => animation.finished.catch(() => {})),
    ),
  );
}
