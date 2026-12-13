// Builds dist/ (ESM, CommonJS and type declarations). SPECWATCHER_ENDPOINT overrides the default ingest host.
import * as esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
const define = { __DV_DEFAULT_ENDPOINT__: JSON.stringify(process.env.SPECWATCHER_ENDPOINT ?? 'https://specwatcher.com') };
rmSync('dist', { recursive: true, force: true });
const common = { entryPoints: ['src/index.ts'], bundle: true, platform: 'node', target: 'node18', define, logLevel: 'warning', legalComments: 'none' };
await esbuild.build({ ...common, format: 'esm', outfile: 'dist/index.mjs' });
await esbuild.build({ ...common, format: 'cjs', outfile: 'dist/index.cjs' });
await esbuild.build({ ...common, entryPoints: ['src/core/shape.ts'], format: 'esm', outfile: 'dist/bench-shape.mjs' });
execFileSync('npx', ['tsc', '--declaration', '--emitDeclarationOnly', '--noEmit', 'false', '--outDir', 'dist', '-p', 'tsconfig.build.json'], { stdio: 'inherit' });
