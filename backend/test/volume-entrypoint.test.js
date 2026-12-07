// Railway mounts the volume owned by root; after M-08 (USER node) the server
// died with EACCES. The image now starts as root, chowns the data dir in an
// entrypoint and drops to `node` with su-exec. Static checks on the files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');
const entrypointPath = join(root, 'docker', 'entrypoint.sh');
const entrypoint = readFileSync(entrypointPath, 'utf8');

test('Dockerfile keeps the M-08 hardening', () => {
  assert.match(dockerfile, /FROM node:20-alpine AS deps/);
  assert.match(dockerfile, /npm ci --omit=dev/);
  assert.match(dockerfile, /ENV NODE_ENV=production/);
  assert.match(dockerfile, /apk add --no-cache su-exec/);
});

test('Dockerfile starts via the entrypoint as root (no USER node)', () => {
  assert.doesNotMatch(dockerfile, /^USER\s+node/m);
  assert.match(dockerfile, /COPY backend\/docker\/entrypoint\.sh \/usr\/local\/bin\/entrypoint\.sh/);
  assert.match(dockerfile, /^ENTRYPOINT \["\/usr\/local\/bin\/entrypoint\.sh"\]/m);
  assert.match(dockerfile, /^CMD \["node", "src\/server\.js"\]/m);
});

test('entrypoint chowns the volume dir and drops to node', () => {
  assert.ok(statSync(entrypointPath).mode & 0o111, 'entrypoint.sh must be executable');
  assert.match(entrypoint, /^#!\/bin\/sh/);
  assert.match(entrypoint, /\$\{RAILWAY_VOLUME_MOUNT_PATH:-\/data\}/);
  assert.match(entrypoint, /chown -R node:node "\$DATA_DIR"/);
  assert.match(entrypoint, /exec su-exec node "\$@"/);
  // Non-root start (e.g. a platform that already drops privileges) still works.
  assert.match(entrypoint, /^exec "\$@"$/m);
});
