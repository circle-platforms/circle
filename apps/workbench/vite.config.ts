import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';
const evidence = process.env.CIRCLE_COMPONENT_UI_EVIDENCE;
const componentReady: Plugin = {
  name: 'circle-component-dependencies-ready',
  configureServer(server) {
    const listen = server.listen.bind(server);
    server.listen = async (...args) => {
      await listen(...args);
      await server.environments.client.depsOptimizer?.scanProcessing;
      return server;
    };
  },
};
export default defineConfig({
  plugins: [react(), ...(evidence ? [componentReady] : [])],
  // Monaco includes its own copy of DOMPurify, so an npm override alone does
  // not update the sanitizer it runs. Use the reviewed package in both the
  // development server and the application bundle.
  resolve: {
    alias: [
      {
        find: /^\.\/dompurify\/dompurify\.js$/,
        replacement: 'dompurify',
      },
    ],
  },
  ...(evidence
    ? {
        cacheDir: resolve(evidence, 'vite-cache'),
        optimizeDeps: { entries: ['index.html', 'test/*.html'] },
      }
    : {}),
  base: './',
  server: {
    host: '127.0.0.1',
    port: 4200,
    strictPort: true,
    fs: { allow: [fileURLToPath(new URL('../..', import.meta.url))] },
  },
  build: {
    sourcemap: true,
    // A font under 4 KB would be written into the style sheet as a data: address, which the window's policy
    // (font-src 'self') refuses: a small alphabet of a code font is that small.
    assetsInlineLimit: (file) => (file.endsWith('.woff2') ? false : undefined),
    // The workbench runs only in the Electron build's Chromium: keep modern CSS (light-dark(), nesting) as written.
    cssTarget: 'chrome144',
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'react',
              test: /node_modules[\/](react|react-dom|scheduler)[\/]/,
            },
            {
              name: 'markdown',
              test: /node_modules[\/](react-markdown|remark-|rehype-|unified|micromark|mdast-|hast-|unist-|vfile|decode-named-character-reference)/,
            },
            {
              name: 'components',
              test: /node_modules[\/](radix-ui|@radix-ui|lucide-react)/,
            },
          ],
        },
      },
    },
  },
});
