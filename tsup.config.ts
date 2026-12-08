import { defineConfig } from 'tsup';

// clean is disabled everywhere: the three configs run in parallel and two of
// them share outDir 'dist/node', so a per-config clean could delete another
// config's output mid-build. The `build` script already wipes dist/ once
// before tsup runs.
export default defineConfig([
    // browser
    {
        entry: ['src/index.ts'],
        format: ['esm'],
        platform: 'browser',
        dts: true,
        clean: false,
        external: ['ethers'],
        noExternal: ['p-limit'],
        outDir: 'dist/browser',
        esbuildOptions(options) {
            options.define = {
                'process.env.NODE_ENV': '"production"',
                global: 'window',
            };
        },
        outExtension({ format }) {
            return { js: '.mjs' };
        },
    },

    // Node.js
    {
        entry: ['src/index.ts'],
        format: ['esm', 'cjs'],
        platform: 'node',
        dts: true,
        sourcemap: false,
        clean: false,
        external: ['ethers'],
        noExternal: ['p-limit'],
        outDir: 'dist/node',
        outExtension({ format }) {
            return { js: format === 'esm' ? '.mjs' : '.cjs' };
        },
        esbuildOptions(options) {
            options.define = { 'process.env.NODE_ENV': '"production"' };
        },
    },

    {
        entry: ['src/node/file.ts'],
        format: ['esm', 'cjs'],
        platform: 'node',
        dts: true,
        clean: false,
        outDir: 'dist/node',
        outExtension({ format }) {
            return { js: format === 'esm' ? '.mjs' : '.cjs' }
        }
    }
]);
