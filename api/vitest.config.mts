import { readFileSync } from 'node:fs';
import path from 'node:path';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, 'migrations'));
  // The fictional person's photos are fixtures only: the tests upload them through the normal photo routes.
  const photoDir = path.join(import.meta.dirname, '..', 'materiale', 'demo-person');
  const photos = Object.fromEntries(['face-front', 'face-left', 'face-right', 'body'].map((s) => [s, readFileSync(path.join(photoDir, s + '.jpg')).toString('base64')]));
  return {
    plugins: [cloudflareTest({ wrangler: { configPath: './wrangler.test.jsonc' }, miniflare: { bindings: { TEST_MIGRATIONS: migrations, FIXTURE_PHOTOS: JSON.stringify(photos) } } })],
    test: { setupFiles: ['./test/setup.ts'], testTimeout: 20000 },
  };
});
