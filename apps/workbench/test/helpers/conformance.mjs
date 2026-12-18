// Every picture a check takes of the workbench is also a check that the screen is drawn with the design library
// (#688): before page.screenshot, the page's finite animations are run to their end and circle-design's
// auditPage judges what is on screen (overflow, text past its box or cut off, controls covering each other, menus
// away from what opened them, classes that are not the library's, bare form controls, and colours, radii and fonts
// that are not the library's tokens). A finding that is not in
// conformance-known.json fails the check after the picture is taken, so the picture shows it. Entries that no longer
// appear are found by recording a run (scripts/conformance-record.mjs --stale), not by failing a check, because the
// same screen differs between systems in fonts and scrollbars.
//
// A check's own controls (the buttons, text boxes and stand-ins it drives the part under test with, #699) carry
// data-check-scaffold, and the audit skips them and everything inside them. Never put it on the product's own markup.
//
//   CIRCLE_CONFORMANCE_RECORD=<folder>  record every finding there instead of failing,
//                                       one JSON line each, to start or prune conformance-known.json
//
// The desktop's launchDesktop and the workbench's launchTestBrowser hand every page to auditScreenshots.
import { appendFileSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const workbench = createRequire(new URL('../../package.json', import.meta.url));
const { auditPage, finishAnimations } = await import(
  pathToFileURL(workbench.resolve('circle-design/audit')).href
);
const conformance = JSON.parse(
  readFileSync(workbench.resolve('circle-design/conformance.json'), 'utf8'),
);
const root = fileURLToPath(new URL('../../../..', import.meta.url));
const knownFile = fileURLToPath(
  new URL('../conformance-known.json', import.meta.url),
);
/**
 * Known findings: { rule, key | keyIncludes, issue, test?, platforms? }. Without `test` an entry holds for every check.
 * `keyIncludes` matches every finding whose key contains it: one defect that shows between many pairs of controls.
 */
export const known = JSON.parse(readFileSync(knownFile, 'utf8')).known;

/** Marks a check's own scaffolding, which the audit skips (#699). Only check pages use it. */
export const SCAFFOLD = '[data-check-scaffold]';

const slash = (path) => path.split(/[\\/]/).join('/');
/** The check this process runs, as a path from the repository root. */
export const checkName = process.argv[1]
  ? slash(relative(root, realpathSync(process.argv[1])))
  : 'unknown';
const record = process.env.CIRCLE_CONFORMANCE_RECORD;

/** Whether a page is the workbench: the application's window, or a check's page on its local server. */
export function isWorkbench(url) {
  return (
    url.startsWith('circle://workbench/') ||
    /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(url)
  );
}

/** The known entry a finding matches, if any. */
export function knownEntry(
  finding,
  check = checkName,
  platform = process.platform,
  list = known,
) {
  return list.find(
    (entry) =>
      entry.rule === finding.rule &&
      (entry.keyIncludes !== undefined
        ? finding.key.includes(entry.keyIncludes)
        : entry.key === finding.key) &&
      (!entry.test || entry.test === check) &&
      (!entry.platforms || entry.platforms.includes(platform)),
  );
}

function remember(findings, reports, url) {
  if (!record) return;
  mkdirSync(record, { recursive: true });
  const file = join(record, checkName.replace(/[^\w.-]+/g, '_') + '.jsonl');
  for (const finding of findings)
    appendFileSync(
      file,
      JSON.stringify({
        check: checkName,
        platform: process.platform,
        url,
        ...finding,
      }) + '\n',
    );
  for (const report of reports)
    appendFileSync(
      file,
      JSON.stringify({
        check: checkName,
        platform: process.platform,
        url,
        ...report,
        reported: true,
      }) + '\n',
    );
}

/** Runs the page's finite animations to their end and judges it; answers the findings no entry knows. */
export async function auditNow(page) {
  const url = page.url();
  if (!isWorkbench(url)) return [];
  let result;
  try {
    await page.evaluate(finishAnimations);
    result = await page.evaluate(auditPage, {
      conformance,
      product: 'workbench',
      ignore: [SCAFFOLD],
      // A colour, radius or font that is not a token fails like any other rule: the run on 0.23.0 found
      // none on the product's screens (#688)
      tokens: 'fail',
    });
  } catch (error) {
    // A page that closes or navigates under the check is not a finding
    if (
      /closed|navigat|destroyed|Execution context/i.test(String(error?.message))
    )
      return [];
    throw error;
  }
  remember(result.violations, result.reports, url);
  if (record) return [];
  const fresh = [];
  for (const finding of result.violations) {
    const entry = knownEntry(finding);
    if (!entry) fresh.push(finding);
  }
  return fresh;
}

export function describeFindings(findings) {
  return findings
    .map(
      (f) =>
        `  ${f.rule} ${f.key}: ${f.detail} — ${f.selector}${f.text ? ` "${f.text}"` : ''}${f.count > 1 ? ` ×${f.count}` : ''}`,
    )
    .join('\n');
}

/** Makes every picture of this page a design check too. */
export function auditScreenshots(page) {
  if (page.__circleConformance) return page;
  page.__circleConformance = true;
  const screenshot = page.screenshot.bind(page);
  page.screenshot = async (options) => {
    const fresh = await auditNow(page);
    const picture = await screenshot(options);
    if (fresh.length)
      throw Error(
        `the screen breaks the design library's rules (#688); fix it, or record a known finding with its issue in apps/workbench/test/conformance-known.json:\n${describeFindings(fresh)}`,
      );
    return picture;
  };
  return page;
}
