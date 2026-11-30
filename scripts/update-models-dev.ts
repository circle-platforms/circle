// Refresh the models.dev snapshot that ships with Circle.
//
//   npx tsx scripts/update-models-dev.ts            fetch current prices and protocol routes
//   npx tsx scripts/update-models-dev.ts api.json   retain the bundled routes offline
//   npx tsx scripts/update-models-dev.ts api.json routes.json   use locally saved catalogs
//
// Writes src/data/models_dev.json.gz: for each provider its API address and, per model, the
// context window, the output limit, the prices, image input and reasoning controls (`slimCatalog`).
// Run it before a release so a Circle without network access still knows recent models.
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { ROUTES_URL, slimRoutes, validRoutes } from '../src/catalog_routes.js';
import { CATALOG_URL, slimCatalog } from '../src/model_catalog.js';

// Keys in order, so the same data gives the same bytes and an unchanged snapshot no diff
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
    );
  return value;
}

const source = process.argv[2];
async function readCatalog(
  file: string | undefined,
  url: string,
): Promise<unknown> {
  if (file) return JSON.parse(readFileSync(file, 'utf8'));
  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'circle' },
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw Error('Could not refresh ' + url);
  return response.json();
}
const target = join(
  import.meta.dirname,
  '..',
  'src',
  'data',
  'models_dev.json.gz',
);
const [raw, protocols] = await Promise.all([
  readCatalog(source, CATALOG_URL),
  source && !process.argv[3]
    ? undefined
    : readCatalog(process.argv[3], ROUTES_URL),
]);
const data = slimCatalog(raw);
const routes =
  protocols === undefined
    ? JSON.parse(gunzipSync(readFileSync(target)).toString('utf8')).routes
    : slimRoutes(protocols);
if (!validRoutes(routes) || !Object.keys(routes).length)
  throw Error('No published protocol routes');
data.routes = routes;
const providers = Object.values(data.providers);
if (!providers.length) {
  console.error('models.dev gave no providers; snapshot left as it was');
  process.exit(1);
}
const packed = gzipSync(JSON.stringify(sorted(data)), { level: 9 });
// The gzip header names the system that wrote it: "unknown", so every system writes the same
packed[9] = 255;
writeFileSync(target, packed);
const models = providers.reduce(
  (sum, provider) => sum + Object.keys(provider.models).length,
  0,
);
console.log(
  `src/data/models_dev.json.gz: ${providers.length} providers, ${models} models, ${statSync(target).size} bytes`,
);
