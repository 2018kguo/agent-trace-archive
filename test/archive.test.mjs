import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { runArchive, listMetadata } from '../src/archive.mjs';
import { createRemote } from '../src/remote.mjs';
import { startServer } from '../src/server.mjs';
import { createArchiveFixture } from './helpers.mjs';

test('archives only sessions belonging to an approved repository and skips unchanged files', async () => {
  const { config, archive, root } = await createArchiveFixture();
  const outside = path.join(root, 'claude', 'projects', 'project', 'outside.jsonl');
  await (await import('node:fs/promises')).writeFile(outside, JSON.stringify({ type: 'user', sessionId: 'outside', cwd: path.join(root, 'elsewhere'), timestamp: '2026-07-14T13:00:00.000Z' }));
  const first = await runArchive(config, { remote: createRemote(config.remote), logger: { warn() {} } });
  assert.deepEqual(first, { discovered: 3, archived: 0, skipped: 2, ignored: 1, classified: 0, classificationFailed: 0, classificationPending: 0, uploaded: 0, pending: 0 });
  const metadata = await listMetadata(archive);
  assert.equal(metadata.length, 2);
  assert.deepEqual(metadata.map((item) => item.provider).sort(), ['claude-code', 'codex']);
  assert.ok(metadata.every((item) => item.repo === 'example' && item.engineer === 'eng@example.test'));
  const second = await runArchive(config, { remote: createRemote(config.remote), logger: { warn() {} } });
  assert.deepEqual(second, { discovered: 3, archived: 0, skipped: 3, ignored: 0, classified: 0, classificationFailed: 0, classificationPending: 0, uploaded: 0, pending: 0 });
});

test('HTTP ingest deduplicates objects and exposes aggregate reports', async (t) => {
  const { config, root } = await createArchiveFixture();
  const server = await startServer({ root: path.join(root, 'server'), token: 'test-token', port: 0 });
  t.after(() => server.close());
  const address = server.address();
  config.remote = { kind: 'http', url: `http://127.0.0.1:${address.port}`, token: 'test-token' };
  const first = await runArchive(config, { remote: createRemote(config.remote), logger: { warn() {} } });
  assert.equal(first.uploaded, 2);
  const remote = createRemote(config.remote);
  const summary = await remote.summary({ since: '2026-07-14T00:00:00.000Z' });
  assert.equal(summary.sessions, 2);
  assert.deepEqual(summary.byEngineer, { 'eng@example.test': 2 });
  const second = await runArchive(config, { remote, logger: { warn() {} } });
  assert.equal(second.uploaded, 0);
});
