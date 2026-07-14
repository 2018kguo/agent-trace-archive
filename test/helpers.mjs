import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runArchive } from '../src/archive.mjs';
import { createRemote } from '../src/remote.mjs';

export async function createArchiveFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-trace-archive-'));
  const repo = path.join(root, 'repo');
  const codex = path.join(root, 'codex', 'sessions', '2026', '07', '14');
  const claude = path.join(root, 'claude', 'projects', 'project');
  await Promise.all([mkdir(repo, { recursive: true }), mkdir(codex, { recursive: true }), mkdir(claude, { recursive: true })]);
  await writeFile(path.join(codex, 'codex.jsonl'), [
    JSON.stringify({ timestamp: '2026-07-14T12:00:00.000Z', type: 'session_meta', payload: { id: 'codex-session', cwd: repo } }),
    JSON.stringify({ timestamp: '2026-07-14T12:03:00.000Z', type: 'response_item', payload: { type: 'message' } }),
  ].join('\n'));
  await writeFile(path.join(claude, 'claude.jsonl'), JSON.stringify({ type: 'user', sessionId: 'claude-session', cwd: path.join(repo, 'apps', 'web'), timestamp: '2026-07-14T13:00:00.000Z', message: { role: 'user', content: 'archive fixture' } }));
  const archive = path.join(root, 'cache');
  const config = {
    version: 1,
    engineer: 'eng@example.test',
    repos: [{ id: 'example', root: repo }],
    archive: { directory: archive },
    sources: { codexRoot: path.join(root, 'codex', 'sessions'), claudeCodeRoot: path.join(root, 'claude', 'projects') },
    remote: { kind: 'filesystem', root: path.join(root, 'shared') },
  };
  await runArchive(config, { remote: createRemote(config.remote), logger: { warn() {} } });
  return { root, repo, archive, config };
}
