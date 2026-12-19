// The design check at every picture (helpers/conformance.mjs, #688) on pages made for it: a page drawn with the
// library passes, and a label running past its button fails the picture's check while the picture is still taken.
// A check's own bare controls pass inside data-check-scaffold (#699) and fail outside it.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The check must fail here even in a run that records findings instead of failing
delete process.env.CIRCLE_CONFORMANCE_RECORD;
const { launchTestBrowser } = await import('./helpers/browser.mjs');

const pages = {
  '/clean':
    '<div class="ch-card" style="width:300px;padding:12px"><button class="ch-btn">save</button></div>',
  '/scaffold':
    '<div class="ch-card" style="width:300px;padding:12px"><button class="ch-btn">save</button></div><div data-check-scaffold><button>show drawer</button><textarea aria-label="draft"></textarea></div>',
  '/bare':
    '<div class="ch-card" style="width:300px;padding:12px"><button class="ch-btn">save</button></div><div><button>show drawer</button></div>',
  '/overflow':
    '<div class="ch-card" style="width:300px;padding:12px"><button class="ch-btn" style="width:60px;white-space:nowrap;overflow:visible">a label far too long for its button</button></div>',
};
// The library's own sheet: without it every colour and font here would be the browser's, not a token
const sheet = await readFile(
  new URL(import.meta.resolve('circle-design/workbench.css')),
);
const server = createServer((request, response) => {
  if (request.url === '/workbench.css')
    return response
      .writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
      .end(sheet);
  const body = pages[request.url];
  response.writeHead(body ? 200 : 404, {
    'content-type': 'text/html; charset=utf-8',
  });
  response.end(
    body
      ? `<!doctype html><html><head><link rel="stylesheet" href="/workbench.css"></head><body style="margin:0;font:var(--t-body);color:var(--text-primary)">${body}</body></html>`
      : '',
  );
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const out = await mkdtemp(join(tmpdir(), 'circle-conformance-ui-'));
let browser;
try {
  browser = await launchTestBrowser({
    headless: true,
    ...(process.env.CIRCLE_TEST_BROWSER_CHANNEL
      ? { channel: process.env.CIRCLE_TEST_BROWSER_CHANNEL }
      : {}),
  });
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await page.goto(`${base}/clean`);
  await page.screenshot({ path: join(out, 'clean.png') });
  await page.goto(`${base}/scaffold`);
  await page.screenshot({ path: join(out, 'scaffold.png') });
  await page.goto(`${base}/bare`);
  await assert.rejects(
    page.screenshot({ path: join(out, 'bare.png') }),
    /breaks the design library's rules[\s\S]*native-control button: [^\n]*— div > button "show drawer"(\n|$)/,
  );
  await page.goto(`${base}/overflow`);
  const picture = join(out, 'overflow.png');
  await assert.rejects(
    page.screenshot({ path: picture }),
    /breaks the design library's rules[\s\S]*text-overflow div\.ch-card > button\.ch-btn/,
  );
  assert.ok(
    (await stat(picture)).size > 0,
    'the picture is taken before the check fails',
  );
  // A page of a context opened later is judged too
  const context = await browser.newContext();
  const other = await context.newPage();
  await other.goto(`${base}/overflow`);
  await assert.rejects(other.screenshot(), /text-overflow/);
  console.log(JSON.stringify({ checks: 5 }));
} finally {
  await browser?.close();
  server.close();
  await rm(out, { recursive: true, force: true });
}
