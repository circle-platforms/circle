import { build } from 'esbuild';
import {
  prepareNativeDependencies,
  prepareDeveloperTools,
} from './developer-toolchain.mjs';
import { resetDesktopOutput } from './build-output.mjs';
import { mkdir, rm, cp, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import { execFileSync } from 'node:child_process';
import { buildBundledExtensions, shareExtensionError } from './extensions.mjs';
import { copyRuntimeAssets } from './runtime-assets.mjs';
import { buildWindowsIco } from './windows-icon.mjs';
const root = fileURLToPath(new URL('..', import.meta.url));
// ssh2 loads two optional native accelerators, each inside a try/catch: the
// `cpu-features` package and its own sshcrypto.node, built by npm on a machine that
// has a compiler. esbuild cannot put a .node binary in a bundle, and `external` takes
// strings only, so a plugin matches the path ssh2 writes. Left to runtime, a packaged
// Circle simply does not have them and ssh2 uses its pure-JS crypto - which is already
// what happens where they were never compiled. The device terminals reach ssh2 from
// the main process (src/terminal.ts); the worker is covered for the same require.
const nativeModules = ['cpu-features'];
const nativeBinaries = {
  name: 'native-binaries',
  setup(api) {
    api.onResolve({ filter: /\.node$/ }, (args) => ({
      path: args.path,
      external: true,
    }));
  },
};
const dist = join(root, 'dist');
await resetDesktopOutput(dist);
await build({
  entryPoints: [join(root, 'src/runtime-worker.ts')],
  outfile: join(dist, 'runtime-worker.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  banner: {
    js: "import { createRequire as circleCreateRequire } from 'node:module'; const require = circleCreateRequire(import.meta.url);",
  },
  plugins: [shareExtensionError(), nativeBinaries],
  sourcemap: true,
  external: ['koffi', 'node-pty', ...nativeModules],
});
await build({
  entryPoints: [join(root, '../../src/folder_walk_worker.mjs')],
  outfile: join(dist, 'folder_walk_worker.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  banner: {
    js: "import { createRequire as circleCreateRequire } from 'node:module'; const require = circleCreateRequire(import.meta.url);",
  },
  sourcemap: true,
});
await copyRuntimeAssets(dist);
await buildBundledExtensions(dist);
await build({
  entryPoints: [join(root, 'src/main.ts')],
  outfile: join(dist, 'main.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  external: ['electron', 'original-fs', 'koffi', 'node-pty', ...nativeModules],
  plugins: [nativeBinaries],
  sourcemap: true,
});
await build({
  entryPoints: [join(root, 'src/preload.ts')],
  outfile: join(dist, 'preload.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  external: ['electron'],
  sourcemap: true,
});
await cp(join(root, '../workbench/dist'), join(dist, 'renderer'), {
  recursive: true,
});
await cp(join(root, 'assets'), join(dist, 'assets'), { recursive: true });
const large = await readFile(join(root, 'assets/circle.svg'), 'utf8');
const small = await readFile(join(root, 'assets/circle-small.svg'), 'utf8');
/** The icon at a size in pixels, in the design library's drawing for that size. */
const icon = (size) => (size < 30 ? small : large);
// On macOS the icon stands on a white ground with a margin around it
const macIcon = (size) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect x="8" y="8" width="112" height="112" rx="25" fill="#ffffff"/><svg x="20" y="20" width="88" height="88" viewBox="0 0 128 128">${icon((size * 88) / 128).replace(/^<svg[^>]*>/, '')}</svg>`;
const png = (svg, width) =>
  new Resvg(svg, { fitTo: { mode: 'width', value: width } }).render().asPng();
await writeFile(
  join(dist, 'assets/circle-macos.png'),
  png(macIcon(1024), 1024),
);
await writeFile(join(dist, 'assets/circle.png'), png(large, 1024));
// The tray by the clock draws from this one, at 16 pixels
await writeFile(join(dist, 'assets/circle-tray.png'), png(small, 64));
await writeFile(join(dist, 'assets/circle.ico'), buildWindowsIco(icon));
if (process.platform === 'darwin') {
  const icons = join(dist, 'circle.iconset');
  await mkdir(icons);
  for (const size of [16, 32, 128, 256, 512])
    for (const scale of [1, 2])
      await writeFile(
        join(icons, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`),
        png(macIcon(size * scale), size * scale),
      );
  execFileSync('iconutil', [
    '-c',
    'icns',
    icons,
    '-o',
    join(dist, 'assets/circle.icns'),
  ]);
  await rm(icons, { recursive: true, force: true });
}
await prepareNativeDependencies(root, dist);
await prepareDeveloperTools(dist);
await import('./notices.mjs');
console.log('Built native main/preload and bundled local renderer');
