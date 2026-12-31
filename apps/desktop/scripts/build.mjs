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
const svg = await readFile(join(root, 'assets/circle.svg'), 'utf8');
const macSvg = svg
  .replace(
    '</defs>',
    '</defs><rect x="8" y="8" width="112" height="112" rx="25" fill="#ffffff"/>',
  )
  .replace(
    '<g fill="none" stroke-width="14">',
    '<g transform="translate(12 12) scale(0.8125)" fill="none" stroke-width="14">',
  );
await writeFile(join(dist, 'assets/circle-macos.svg'), macSvg);
await writeFile(
  join(dist, 'assets/circle-macos.png'),
  new Resvg(macSvg, { fitTo: { mode: 'width', value: 1024 } }).render().asPng(),
);
const png = new Resvg(svg, { fitTo: { mode: 'width', value: 1024 } })
  .render()
  .asPng();
await writeFile(join(dist, 'assets/circle.png'), png);
// The tray by the clock draws from this one: the mark at its own small size.
await writeFile(
  join(dist, 'assets/circle-tray.png'),
  new Resvg(svg, { fitTo: { mode: 'width', value: 64 } }).render().asPng(),
);
await writeFile(join(dist, 'assets/circle.ico'), buildWindowsIco(svg));
if (process.platform === 'darwin') {
  const icons = join(dist, 'circle.iconset');
  await mkdir(icons);
  for (const size of [16, 32, 128, 256, 512])
    for (const scale of [1, 2])
      await writeFile(
        join(icons, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`),
        new Resvg(macSvg, { fitTo: { mode: 'width', value: size * scale } })
          .render()
          .asPng(),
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
