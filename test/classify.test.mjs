import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { classifyTranscript, DEFAULT_MODEL, extractUserExcerpt } from '../src/classify.mjs';

test('classifies only redacted user excerpts with the configured OpenRouter model', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-trace-classify-'));
  const session = path.join(directory, 'session.jsonl');
  await writeFile(session, [
    JSON.stringify({ type: 'response_item', payload: { role: 'assistant', content: 'assistant output must not leave this machine' } }),
    JSON.stringify({ type: 'response_item', payload: { role: 'user', content: 'Investigate login failures. OPENROUTER_API_KEY=sk-or-v1-abcdefghijklmnop' } }),
  ].join('\n'));
  let request;
  const classification = await classifyTranscript({
    candidate: { provider: 'codex', path: session },
    metadata: { repo: 'example', provider: 'codex' },
    classification: { apiKey: 'test-key', model: DEFAULT_MODEL, maxInputChars: 500 },
    fetchImpl: async (url, options) => {
      request = { url, options };
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ category: 'bug investigation', tags: ['auth', 'debugging'], summary: 'Investigated login failures.', confidence: 0.9 }) } }] }), { status: 200 });
    },
  });
  const body = JSON.parse(request.options.body);
  assert.equal(body.model, DEFAULT_MODEL);
  assert.match(body.messages[1].content, /OPENROUTER_API_KEY=\[REDACTED\]/);
  assert.doesNotMatch(body.messages[1].content, /assistant output/);
  assert.deepEqual(classification.tags, ['auth', 'debugging']);
  assert.equal(classification.category, 'bug investigation');
  assert.equal((await extractUserExcerpt({ provider: 'codex', path: session }, 500)).includes('sk-or-v1'), false);
});
