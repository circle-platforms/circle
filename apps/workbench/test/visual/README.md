# Desktop appearance regression

Run `npm --prefix apps/workbench run test:visual` after installing the browser pinned by Playwright:

```sh
node apps/workbench/node_modules/playwright/cli.js install chromium
```

The test reuses the existing workspace shell (the overview and each drawer mode), GitHub, browser, file heading and recovered-input scenarios. They load the application's styles. Both languages, both themes and narrow/wide viewports are captured. These renderer fixtures complement the real Electron interface and developer journeys; they do not replace them.

Differences in more than 0.05% of an image's pixels fail the test (text anti-aliasing alone moves up to about a hundred pixels between runs on the same runner) and produce expected, actual and diff images in `apps/workbench/artifacts/visual/`. The HTML report includes every captured image. Apple silicon CI runs the comparison without updating snapshots.

Generate local review candidates with `npm --prefix apps/workbench run test:visual -- --update-snapshots=all`. Review the images before including baseline changes in a PR. A successful comparison against newly generated images is not visual approval. Do not merge changed baselines until the owner confirms their appearance. CI never updates them.

Baselines are platform-specific. The Apple silicon CI runner (macOS 15) draws the set; it was reviewed on macOS 27.0.1, which anti-aliases text slightly differently, so a local comparison on a newer macOS can differ by a few hundred pixels per image. The browser panel is captured with Chromium's developer tools closed. Who has the browser is the ring around the page, not a line under it: the ordinary border while you have it, and an accent ring (files named `driving`) while Circle is operating. Take baselines from CI, not from a local machine: the `Desktop appearance` workflow (`.github/workflows/visual.yml`) runs the comparison on that runner for a pull request that changes the design library's version, the workbench's styles or this comparison, and when it fails, or when it is run by hand, it draws the whole set again, uploads it as the artifact `visual-baseline-candidates`, laid out as `baselines/`, and pushes it to the branch `visual-candidates/<pull request>`, where the images can be compared with the current ones before they are copied into a pull request. Differences after a system font change still need review, not automatic acceptance. Use the bundled Chromium for consistent rendering; an alternate browser channel requires its own baseline review.
