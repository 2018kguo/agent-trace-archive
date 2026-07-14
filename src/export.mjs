import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import { createGzip } from 'node:zlib';
import { listMetadata, objectPath } from './archive.mjs';
import { ensurePrivateDirectory } from './config.mjs';

export async function exportArchive({ archiveDirectory, outputPath, since, repo, includeTranscripts = false }) {
  const records = await filteredMetadata(archiveDirectory, { since, repo });
  await ensurePrivateDirectory(path.dirname(outputPath));
  const result = includeTranscripts
    ? await writeBundle({ archiveDirectory, outputPath, records })
    : await writeMetadataJsonl({ outputPath, records, since, repo });
  return { ...result, records: records.length, includeTranscripts };
}

export async function filteredMetadata(archiveDirectory, { since, repo } = {}) {
  const after = since ? new Date(since) : undefined;
  if (after && Number.isNaN(after.valueOf())) throw new Error(`Invalid --since date: ${since}`);
  return (await listMetadata(archiveDirectory))
    .filter((item) => {
      const timestamp = new Date(item.startedAt || item.sourceModifiedAt || item.archivedAt);
      return (!after || timestamp >= after) && (!repo || item.repo === repo);
    })
    .sort((left, right) => String(left.archivedAt).localeCompare(String(right.archivedAt)));
}

async function writeMetadataJsonl({ outputPath, records, since, repo }) {
  const file = createWriteStream(outputPath, { flags: 'w', mode: 0o600 });
  const gzip = outputPath.endsWith('.gz') ? createGzip({ level: 9 }) : undefined;
  if (gzip) gzip.pipe(file);
  const target = gzip || file;
  const header = {
    type: 'agent_trace_archive_export',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    format: 'metadata-jsonl',
    includesTranscriptContent: false,
    filters: { since: since || undefined, repo: repo || undefined },
  };
  await writeChunk(target, Buffer.from(`${JSON.stringify(header)}\n`));
  for (const record of records) await writeChunk(target, Buffer.from(`${JSON.stringify(record)}\n`));
  if (gzip) gzip.end(); else file.end();
  await once(file, 'close');
  return fileResult(outputPath);
}

async function writeBundle({ archiveDirectory, outputPath, records }) {
  if (!outputPath.endsWith('.tar.gz') && !outputPath.endsWith('.tgz')) {
    throw new Error('A full transcript bundle must end in .tar.gz or .tgz.');
  }
  const file = createWriteStream(outputPath, { flags: 'w', mode: 0o600 });
  const gzip = createGzip({ level: 9 });
  gzip.pipe(file);
  const manifest = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    format: 'agent-trace-archive-tar',
    includesTranscriptContent: true,
    records: records.map((record) => ({ sha256: record.sha256, provider: record.provider, repo: record.repo, engineer: record.engineer })),
  };
  await writeTarEntry(gzip, 'manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
  for (const record of records) {
    const metadata = Buffer.from(`${JSON.stringify(record, null, 2)}\n`);
    await writeTarEntry(gzip, `metadata/${record.sha256}.json`, metadata);
    const rawPath = objectPath(archiveDirectory, record.sha256);
    const objectStat = await stat(rawPath);
    await writeTarHeader(gzip, `objects/${record.sha256}.jsonl.gz`, objectStat.size);
    for await (const chunk of createReadStream(rawPath)) await writeChunk(gzip, chunk);
    await writeTarPadding(gzip, objectStat.size);
  }
  await writeChunk(gzip, Buffer.alloc(1024));
  gzip.end();
  await once(file, 'close');
  return fileResult(outputPath);
}

async function writeTarEntry(target, name, contents) {
  await writeTarHeader(target, name, contents.length);
  await writeChunk(target, contents);
  await writeTarPadding(target, contents.length);
}

async function writeTarHeader(target, name, size) {
  if (Buffer.byteLength(name) > 100) throw new Error(`Bundle entry name is too long: ${name}`);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  writeOctal(header, 100, 8, 0o600);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, Math.floor(Date.now() / 1000));
  header.fill(0x20, 148, 156);
  header[156] = '0'.charCodeAt(0);
  header.write('ustar', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  writeOctal(header, 148, 8, checksum);
  await writeChunk(target, header);
}

async function writeTarPadding(target, size) {
  const padding = (512 - (size % 512)) % 512;
  if (padding) await writeChunk(target, Buffer.alloc(padding));
}

function writeOctal(buffer, offset, length, value) {
  const encoded = value.toString(8).padStart(length - 1, '0');
  buffer.write(`${encoded}\0`, offset, length, 'ascii');
}

async function writeChunk(target, chunk) {
  if (!target.write(chunk)) await once(target, 'drain');
}

async function fileResult(outputPath) {
  const info = await stat(outputPath);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(outputPath)) hash.update(chunk);
  return { outputPath, bytes: info.size, sha256: hash.digest('hex') };
}
