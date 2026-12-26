import { copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { withPolicy } from './csp.ts';

const root = path.dirname(fileURLToPath(import.meta.url));

/**
 * Serves the ONNX runtime for the in-browser model from the app itself, because evolvetech.dev only allows scripts
 * from its own origin. The CPU build is enough for a small embedding model and works in every browser.
 */
function onnxRuntime(): Plugin {
  const files = ['ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm'];
  return {
    name: 'fairground-onnx-runtime',
    buildStart() {
      const out = path.join(root, 'public/ort');
      mkdirSync(out, { recursive: true });
      for (const f of files) copyFileSync(path.join(root, '../node_modules/onnxruntime-web/dist', f), path.join(out, f));
    },
  };
}

/**
 * A tripwire, not the guard: refuses a build in which the /leaf/ page, or any code it loads, contains the literal names
 * localhost, 127.0.0.1, ::1 or VITE_LEAF. It would not see a split string or another spelling of a loopback address.
 * The guard is src/leaf.tsx: the only code that can name another account page is `accountOrigin`, which allows just
 * those three hosts and is compiled out of release builds (`import.meta.env.DEV`), leaving
 * https://account.evolvetech.dev alone. Local tests use the dev server.
 */
function leafReleaseCheck(): Plugin {
  return {
    name: 'fairground-leaf-release-check',
    apply: 'build',
    generateBundle(_, bundle) {
      const files = new Set<string>();
      const visit = (file: string) => {
        const chunk = bundle[file];
        if (files.has(file) || chunk?.type !== 'chunk') return;
        files.add(file);
        [...chunk.imports, ...chunk.dynamicImports].forEach(visit);
      };
      for (const chunk of Object.values(bundle)) if (chunk.type === 'chunk' && chunk.isEntry && chunk.name === 'leaf') visit(chunk.fileName);
      if (!files.size) this.error('the /leaf/ page is missing from the build');
      for (const file of files) {
        const chunk = bundle[file];
        const found = chunk.type === 'chunk' && chunk.code.match(/localhost|127\.0\.0\.1|::1|VITE_LEAF/);
        if (found) this.error(`${file}, loaded by the /leaf/ page, contains "${found[0]}"`);
      }
    },
  };
}

/** Puts each page's Content-Security-Policy (csp.ts) into the built page, and refuses a page without one. */
function contentSecurityPolicy(): Plugin {
  return {
    name: 'fairground-csp',
    apply: 'build',
    transformIndexHtml: { order: 'post', handler: (html, ctx) => withPolicy(html, ctx.path) },
  };
}

export default defineConfig({
  // Relative paths, so the same build works under /play/fairground/ and inside the iOS and Android apps.
  base: './',
  plugins: [react(), onnxRuntime(), leafReleaseCheck(), contentSecurityPolicy()],
  resolve: {
    alias: [
      { find: '@core', replacement: path.join(root, '../src') },
      // Transformers.js imports the WebGPU build, which bundles a 27 MB runtime; the CPU build loads the one above.
      { find: /^onnxruntime-web\/webgpu$/, replacement: path.join(root, '../node_modules/onnxruntime-web/dist/ort.wasm.min.mjs') },
    ],
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    chunkSizeWarningLimit: 2500,
    // The Evolve account page's /leaf/ receiver (src/leaf.tsx) is its own page, so the app never runs there.
    rolldownOptions: { input: { main: path.join(root, 'index.html'), leaf: path.join(root, 'leaf/index.html') } },
  },
  worker: { format: 'es' },
  server: { port: 5173 },
});
