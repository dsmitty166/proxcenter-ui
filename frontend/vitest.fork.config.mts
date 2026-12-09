// FORK: test config for the fork's own tests plus upstream's tests of every
// file the fork hooks into. No Postgres global setup: all of these mock
// Prisma, so they run anywhere (`npm run test:fork` is not defined on purpose,
// to keep package.json identical to upstream: use `npx vitest run -c vitest.fork.config.mts`).
//
// The full upstream suite (with Postgres) runs unchanged in upstream's own
// workflows (docker-publish.yml "test" job) on every pull request.
import { defineConfig } from 'vitest/config'
import path from 'path'

import { UPSTREAM_TESTS_OF_HOOKED_FILES } from './src/fork/testing/upstreamTests'

const alias = {
  '@': path.resolve(import.meta.dirname, 'src'),
  '@components': path.resolve(import.meta.dirname, 'src/components'),
  '@configs': path.resolve(import.meta.dirname, 'src/configs'),
  '@assets': path.resolve(import.meta.dirname, 'src/assets'),
  '@core': path.resolve(import.meta.dirname, 'src/@core'),
  '@menu': path.resolve(import.meta.dirname, 'src/@menu'),
  '@layouts': path.resolve(import.meta.dirname, 'src/@layouts'),
  '@views': path.resolve(import.meta.dirname, 'src/views'),
}

const include = ['src/fork/**/*.test.ts', 'src/fork/**/*.test.tsx', ...UPSTREAM_TESTS_OF_HOOKED_FILES]

// Same split as upstream's vitest.config.ts: component tests (.tsx) run in
// jsdom with upstream's setup file, everything else in node.
export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        resolve: { alias },
        test: { name: 'fork', environment: 'node', include: include.filter(g => !g.endsWith('.tsx')) },
      },
      {
        resolve: { alias },
        test: {
          name: 'fork-jsdom',
          environment: 'jsdom',
          include: include.filter(g => g.endsWith('.tsx')),
          setupFiles: ['./src/__tests__/setup/jsdom-setup.ts'],
          testTimeout: 20_000,
        },
      },
    ],
  },
})
