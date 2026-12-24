import { build } from 'esbuild';
import { createRequire } from 'node:module';
import path from 'node:path';

// Fast development bootstrap for Curriculum Server:
// Compiling server.ts + ~190 TypeScript backend modules file-by-file via tsx takes
// 8-15+ seconds on cold container starts and can exceed dev-server readiness timeouts.
// Bundling in parallel with esbuild takes ~0.6s and starts Express + Vite middleware
// in-process with identical CLI arguments (--port / --host) and environment variables.
const outfile = path.resolve(process.cwd(), 'dist', '.dev-server.cjs');

await build({
  entryPoints: [path.resolve(process.cwd(), 'server.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  sourcemap: 'inline',
  outfile,
  logLevel: 'error',
});

const require = createRequire(import.meta.url);
require(outfile);
