// Uploads the three files of one template into R2: templates/{id}/sample.mp4, preview.mp4 and poster.jpg.
// Usage: node scripts/template.mjs --local|--remote <templateId> [folder] [--dry-run]
// The folder defaults to materiale/templates/{templateId}/ in this repository. --dry-run only lists what would be uploaded.
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const [mode, id, folder] = args.filter((a) => a !== '--dry-run');
if ((mode !== '--local' && mode !== '--remote') || !/^[a-z0-9-]+$/.test(id ?? '')) {
  console.error('usage: node scripts/template.mjs --local|--remote <templateId> [folder] [--dry-run]');
  process.exit(2);
}
const dir = folder ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'materiale', 'templates', id);
const files = { 'sample.mp4': 'video/mp4', 'preview.mp4': 'video/mp4', 'poster.jpg': 'image/jpeg' };
const missing = Object.keys(files).filter((f) => !existsSync(path.join(dir, f)));
if (missing.length) {
  console.error('missing in ' + dir + ': ' + missing.join(', '));
  process.exit(2);
}
for (const [f, type] of Object.entries(files)) {
  const key = `confetto-hack-files/templates/${id}/${f}`;
  if (dry) {
    console.log(`would upload ${path.join(dir, f)} -> ${key} (${type}) ${mode}`);
    continue;
  }
  const r = spawnSync('npx', ['wrangler', 'r2', 'object', 'put', key, '--file', path.join(dir, f), '--content-type', type, mode], { stdio: 'inherit', shell: true });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
