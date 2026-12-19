/**
 * Arrange unmount during typing without sleeping or changing a product duration.
 * A real CSS exit, when the menu has one, is paused, then finished after the first
 * input has arrived. What the returned function reports says which schedule ran:
 * `animated` is true only when an exit was held and finished here. A menu with no exit
 * has gone before the input starts, and a caller must assert the schedule it was
 * written for, rather than pass on the other one without noticing.
 */
export async function holdMenuExit(page, selector) {
  const key = await page.locator(selector).evaluate((menu) => {
    const key = crypto.randomUUID();
    menu.dataset.menuExitProbe = key;
    menu.style.animationPlayState = 'paused';
    window.menuExitProbes ??= {};
    menu.addEventListener('focusScope.autoFocusOnUnmount', () => {
      // Radix's default return focus runs after dispatch, in the same task.
      queueMicrotask(() => {
        window.menuExitProbes[key] = { closed: true };
      });
    });
    return key;
  });
  return async () => {
    // Without an exit animation the menu unmounted on select, before the input began,
    // and nothing is left to return the focus later: where it is now is what counts.
    const early = await page.evaluate(
      (key) => !!window.menuExitProbes?.[key]?.closed,
      key,
    );
    if (early)
      return page.evaluate((key) => {
        delete window.menuExitProbes[key];
        return {
          closed: true,
          animated: false,
          terminal: document.activeElement?.closest(
            '[data-testid="terminal-screen"]',
          )?.id,
          tag: document.activeElement?.tagName,
          label: document.activeElement?.getAttribute('aria-label'),
        };
      }, key);
    // With an exit animation the menu stays while it plays: finish it.
    await page.waitForFunction(
      (key) =>
        window.menuExitProbes?.[key]?.closed ||
        !!document.querySelector(
          `[data-menu-exit-probe="${key}"][data-state="closed"]`,
        ),
      key,
    );
    const animated = await page.evaluate((key) => {
      const menu = document.querySelector(
        `[data-menu-exit-probe="${key}"][data-state="closed"]`,
      );
      const animations = menu?.getAnimations() ?? [];
      for (const animation of animations) animation.finish();
      return animations.length > 0;
    }, key);
    await page.waitForFunction(
      (key) => window.menuExitProbes?.[key]?.closed,
      key,
    );
    // Where the focus is now, not at the unmount: a menu with no exit has gone before
    // the input starts, and a focus taken back at the unmount is still gone from here.
    return page.evaluate(
      ({ key, animated }) => {
        delete window.menuExitProbes[key];
        const active = document.activeElement;
        return {
          closed: true,
          animated,
          terminal: active?.closest('[data-testid="terminal-screen"]')?.id,
          tag: active?.tagName,
          label: active?.getAttribute('aria-label'),
        };
      },
      { key, animated },
    );
  };
}

/**
 * The menus have no exit animation since graphite.css went (d8baa22a): the menu goes on
 * select, before the input starts. A check typing after that asserts it, so a design
 * that brings an exit back makes it say so, rather than run another schedule unseen.
 */
export function assertNoMenuExit(closed, what) {
  if (closed?.animated !== false)
    throw Error(
      `${what}: expected a menu with no exit animation, got ${JSON.stringify(closed)}; a check that types during an exit must hold one`,
    );
}
