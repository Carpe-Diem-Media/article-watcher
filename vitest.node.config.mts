import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['test/**/*.node.spec.ts', 'test/editorial-preparation.spec.ts'] },
});
