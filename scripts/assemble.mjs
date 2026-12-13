// Assemble dist/ = web/out + admin/ (as dist/admin/). Cross-platform.
import { rmSync, cpSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });
cpSync('web/out', 'dist', { recursive: true });
cpSync('admin', 'dist/admin', { recursive: true });
