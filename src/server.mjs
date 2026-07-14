import { createWriteStream } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { link, mkdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { buildSummary } from './report.mjs';
import { writePrivateJson } from './config.mjs';

const HASH = /^[a-f0-9]{64}$/;

export function startServer({ root, token, port = 8787, host = '127.0.0.1', maxObjectBytes = 250 * 1024 * 1024 }) {
  if (!token) throw new Error('Set TRACE_ARCHIVE_TOKEN before starting the ingest server.');
  const server = createServer(async (request, response) => {
    try {
      if (request.method === 'GET' && request.url === '/health') return sendJson(response, 200, { ok: true });
      if (!authorized(request.headers.authorization, token)) return sendJson(response, 401, { error: 'unauthorized' });
      const url = new URL(request.url, `http://${request.headers.host || host}`);
      const objectMatch = request.method === 'PUT' && url.pathname.match(/^\/v1\/objects\/([a-f0-9]{64})$/);
      if (objectMatch) return sendJson(response, await storeObject({ request, root, hash: objectMatch[1], maxObjectBytes }));
      const metadataMatch = request.method === 'PUT' && url.pathname.match(/^\/v1\/metadata\/([a-f0-9]{64})$/);
      if (metadataMatch) return sendJson(response, await storeMetadata({ request, root, hash: metadataMatch[1] }));
      if (request.method === 'GET' && url.pathname === '/v1/reports/summary') {
        const summary = await buildSummary(root, { since: url.searchParams.get('since') || undefined, repo: url.searchParams.get('repo') || undefined });
        return sendJson(response, 200, summary);
      }
      return sendJson(response, 404, { error: 'not_found' });
    } catch (error) {
      return sendJson(response, error.statusCode || 500, { error: error.message || 'internal_error' });
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

async function storeObject({ request, root, hash, maxObjectBytes }) {
  const destination = path.join(root, 'objects', `${hash}.jsonl.gz`);
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  try {
    await stat(destination);
    drain(request);
    return [204, { status: 'exists' }];
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temporary = path.join(root, 'objects', `.${randomUUID()}.upload`);
  let bytes = 0;
  const limit = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > maxObjectBytes) {
        const error = new Error(`object exceeds ${maxObjectBytes} byte limit`);
        error.statusCode = 413;
        callback(error);
      } else callback(null, chunk);
    },
  });
  try {
    await pipeline(request, limit, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    await link(temporary, destination);
    return [201, { status: 'stored' }];
  } catch (error) {
    if (error.code === 'EEXIST') return [204, { status: 'exists' }];
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

async function storeMetadata({ request, root, hash }) {
  const body = await readRequestBody(request, 1024 * 1024);
  let metadata;
  try { metadata = JSON.parse(body); } catch { throw badRequest('metadata must be valid JSON'); }
  if (!metadata || metadata.sha256 !== hash || !HASH.test(metadata.sha256)) throw badRequest('metadata hash does not match URL');
  const object = path.join(root, 'objects', `${hash}.jsonl.gz`);
  try { await stat(object); } catch { throw badRequest('object must be uploaded before metadata'); }
  const destination = path.join(root, 'metadata', `${hash}.json`);
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = await writeTemporary(root, 'metadata', body);
  try {
    await link(temporary, destination);
    return [201, { status: 'stored' }];
  } catch (error) {
    if (error.code === 'EEXIST') {
      const existing = JSON.parse(await readFile(destination, 'utf8'));
      if (metadata.classification && JSON.stringify(existing.classification) !== JSON.stringify(metadata.classification)) {
        await writePrivateJson(destination, { ...existing, classification: metadata.classification });
        return [200, { status: 'enriched' }];
      }
      return [204, { status: 'exists' }];
    }
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

async function writeTemporary(root, directory, contents) {
  const location = path.join(root, directory, `.${randomUUID()}.upload`);
  await (await import('node:fs/promises')).writeFile(location, contents, { mode: 0o600, flag: 'wx' });
  return location;
}

function authorized(value, token) {
  const supplied = typeof value === 'string' && value.startsWith('Bearer ') ? value.slice(7) : '';
  const left = Buffer.from(supplied);
  const right = Buffer.from(token);
  return left.length === right.length && timingSafeEqual(left, right);
}

function sendJson(response, statusOrTuple, body) {
  const [status, payload] = Array.isArray(statusOrTuple) ? statusOrTuple : [statusOrTuple, body];
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(payload));
}

function drain(stream) { stream.resume(); }

async function readRequestBody(request, limit) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > limit) {
      const error = new Error(`request exceeds ${limit} byte limit`);
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}
