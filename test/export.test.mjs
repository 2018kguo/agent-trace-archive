import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';
import { exportArchive } from '../src/export.mjs';
import { uploadToSlack } from '../src/slack.mjs';
import { createArchiveFixture } from './helpers.mjs';

test('exports portable metadata JSONL and an opt-in transcript bundle', async () => {
  const { archive } = await createArchiveFixture();
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-trace-export-'));
  const jsonlPath = path.join(directory, 'export.jsonl.gz');
  const metadata = await exportArchive({ archiveDirectory: archive, outputPath: jsonlPath });
  assert.equal(metadata.records, 2);
  const lines = gunzipSync(await readFile(jsonlPath)).toString('utf8').trim().split('\n').map(JSON.parse);
  assert.equal(lines[0].includesTranscriptContent, false);
  assert.equal(lines.length, 3);
  const bundlePath = path.join(directory, 'export.tar.gz');
  const bundle = await exportArchive({ archiveDirectory: archive, outputPath: bundlePath, includeTranscripts: true });
  assert.equal(bundle.records, 2);
  const tar = gunzipSync(await readFile(bundlePath)).toString('latin1');
  assert.match(tar, /manifest\.json/);
  assert.match(tar, /objects\/[a-f0-9]{64}\.jsonl\.gz/);
});

test('uses Slack external-upload flow and shares only the selected export file', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-trace-slack-'));
  const filePath = path.join(directory, 'metadata.jsonl.gz');
  await (await import('node:fs/promises')).writeFile(filePath, 'not transcript content');
  const calls = [];
  const upload = await uploadToSlack({
    filePath,
    channelId: 'C0123ABC',
    token: 'xoxb-test',
    initialComment: 'metadata only',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.startsWith('https://slack.com/api/files.getUploadURLExternal?')) return new Response(JSON.stringify({ ok: true, upload_url: 'https://upload.test/file', file_id: 'F123' }));
      if (url === 'https://upload.test/file') return new Response('', { status: 200 });
      if (url.endsWith('files.completeUploadExternal')) return new Response(JSON.stringify({ ok: true, files: [{ id: 'F123' }] }));
      throw new Error(`Unexpected request: ${url}`);
    },
  });
  assert.deepEqual(upload, { fileId: 'F123', channelId: 'C0123ABC' });
  assert.equal(calls.length, 3);
  assert.equal(JSON.parse(calls[2].options.body).channel_id, 'C0123ABC');
});
