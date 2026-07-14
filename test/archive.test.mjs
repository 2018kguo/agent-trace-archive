import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runArchive, listMetadata } from '../src/archive.mjs';
import { createRemote } from '../src/remote.mjs';
import { startServer } from '../src/server.mjs';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-trace-archive-'));
  const repo = path.join(root, 'repo');
  const codex = path.join(root, 'codex', 'sessions', '2026', '07', '14');
  const claude = path.join(root, 'claude', 'projects', 'project');
  await Promise.all([mkdir(repo, { recursive: true }), mkdir(codex, { recursive: true }), mkdir(claude, { recursive: true })]);
  await writeFile(path.join(codex, 'codex.jsonl'), [
    JSON.stringify({ timestamp: '2026-07-14T12:00:00.000Z', type: 'session_meta', payload: { id: 'codex-session', cwd: repo } }),
    JSON.stringify({ timestamp: '2026-07-14T12:03:00.000Z', type: 'response_item', payload: { type: 'message' } }),
  ].join('\n'));
  await writeFile(path.join(claude, 'claude.jsonl'), [
    JSON.stringify({ type: 'user', sessionId: 'claude-session', cwd: path.join(repo, 'apps', 'web'), timestamp: '2026-07-14T13:00:00.000Z', message: { role: 'user', content: 'not examined by the archiver' } }),
  ].join('\n'));
  await writeFile(path.join(claude, 'outside.jsonl'), JSON.stringify({ type: 'user', sessionId: 'outside', cwd: path.join(root, 'elsewhere'), timestamp: '2026-07-14T13:00:00.000Z' }));
  const archive = path.join(root, 'cache');
  return {
    root,
    archive,
    config: {
      version: 1,
      engineer: 'eng@example.test',
      repos: [{ id: 'example', root: repo }],
      archive: { directory: archive },
      sources: { codexRoot: path.join(root, 'codex', 'sessions'), claudeCodeRoot: path.join(root, 'claude', 'projects') },
      remote: { kind: 'filesystem', root: path.join(root, 'shared') },
      classification: undefined,
    },
  };
}

test('archives only sessions belonging to an approved repository and skips unchanged files', async () => {
  const { config, archive } = await fixture();
  const first = await runArchive(config, { remote: createRemote(config.remote), logger: { warn() {} } });
  assert.deepEqual(first, { discovered: 3, archived: 2, skipped: 0, ignored: 1, classified: 0, classificationFailed: 0, classificationPending: 0, uploaded: 2, pending: 0 });
  const metadata = await listMetadata(archive);
  assert.equal(metadata.length, 2);
  assert.deepEqual(metadata.map((item) => item.provider).sort(), ['claude-code', 'codex']);
  assert.ok(metadata.every((item) => item.repo === 'example' && item.engineer === 'eng@example.test'));
  const second = await runArchive(config, { remote: createRemote(config.remote), logger: { warn() {} } });
  assert.deepEqual(second, { discovered: 3, archived: 0, skipped: 3, ignored: 0, classified: 0, classificationFailed: 0, classificationPending: 0, uploaded: 0, pending: 0 });
});

test('HTTP ingest deduplicates objects and exposes aggregate reports', async (t) => {
  const { config, root } = await fixture();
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
