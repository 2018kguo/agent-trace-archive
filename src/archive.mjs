import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, link, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { analyzeTranscript, candidateStat, discoverTranscripts } from './discovery.mjs';
import { ensurePrivateDirectory, writePrivateJson } from './config.mjs';
import { classifyTranscript } from './classify.mjs';

const STATE_VERSION = 1;

export async function runArchive(config, { remote, logger = console } = {}) {
  const archiveDirectory = config.archive.directory;
  await ensurePrivateDirectory(archiveDirectory);
  const release = await acquireLock(archiveDirectory);
  try {
    const state = await loadState(archiveDirectory);
    const remoteFingerprint = fingerprintRemote(config.remote);
    if (state.remoteFingerprint !== remoteFingerprint) {
      state.uploaded = {};
      state.remoteFingerprint = remoteFingerprint;
    }
    const scopeFingerprint = JSON.stringify(config.repos.map((repo) => [repo.id, repo.root, repo.roots || []]));
    if (state.scopeFingerprint !== scopeFingerprint) {
      state.sources = {};
      state.scopeFingerprint = scopeFingerprint;
    }
    const candidates = await discoverTranscripts(config);
    const result = { discovered: candidates.length, archived: 0, skipped: 0, ignored: 0, classified: 0, classificationFailed: 0, classificationPending: 0, uploaded: 0, pending: 0 };
    for (const candidate of candidates) {
      const sourceKey = `${candidate.provider}\u0000${candidate.path}`;
      const current = await candidateStat(candidate);
      const previous = state.sources[sourceKey];
      if (previous && previous.size === current.size && previous.mtimeMs === current.mtimeMs) {
        result.skipped += 1;
        continue;
      }
      const analysis = await analyzeTranscript(candidate, config.repos);
      if (!analysis.repo) {
        state.sources[sourceKey] = { ...current, ignored: true };
        result.ignored += 1;
        continue;
      }
      const staged = await stageTranscript({ archiveDirectory, candidate, analysis, config });
      state.sources[sourceKey] = { ...current, hash: staged.hash };
      result.archived += staged.created ? 1 : 0;
    }
    if (config.classification) {
      const classificationCandidates = [];
      for (const candidate of candidates) {
        const entry = state.sources[`${candidate.provider}\u0000${candidate.path}`];
        if (!entry?.hash || entry.ignored) continue;
        const metadata = await loadMetadata(archiveDirectory, entry.hash);
        if (!metadata || metadata.classification?.model === config.classification.model) continue;
        classificationCandidates.push({ candidate, entry, metadata });
      }
      const batch = classificationCandidates.slice(0, config.classification.maxPerRun);
      result.classificationPending = classificationCandidates.length - batch.length;
      await eachWithConcurrency(batch, config.classification.concurrency, async ({ candidate, entry, metadata }) => {
        try {
          const classification = await classifyTranscript({ candidate, metadata, classification: config.classification });
          if (!classification) return;
          metadata.classification = classification;
          await writePrivateJson(metadataPath(archiveDirectory, entry.hash), metadata);
          delete state.uploaded[entry.hash];
          result.classified += 1;
        } catch (error) {
          result.classificationFailed += 1;
          logger.warn(`Could not classify ${entry.hash.slice(0, 12)}: ${error.message}`);
        }
      });
    }
    await writePrivateJson(statePath(archiveDirectory), state);
    if (remote) {
      for (const metadata of await listMetadata(archiveDirectory)) {
        if (state.uploaded[metadata.sha256]) continue;
        try {
          await remote.upload({ archiveDirectory, metadata });
          state.uploaded[metadata.sha256] = true;
          result.uploaded += 1;
          await writePrivateJson(statePath(archiveDirectory), state);
        } catch (error) {
          logger.warn(`Could not upload ${metadata.sha256.slice(0, 12)}: ${error.message}`);
        }
      }
    }
    result.pending += (await listMetadata(archiveDirectory)).filter((metadata) => !state.uploaded[metadata.sha256]).length;
    return result;
  } finally {
    await release();
  }
}

async function eachWithConcurrency(items, concurrency, task) {
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const item = items[cursor];
      cursor += 1;
      await task(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

export async function stageTranscript({ archiveDirectory, candidate, analysis, config }) {
  const temporaryDirectory = path.join(archiveDirectory, '.tmp');
  await ensurePrivateDirectory(temporaryDirectory);
  const temporaryFile = path.join(temporaryDirectory, `${randomUUID()}.jsonl.gz`);
  const { hash, bytes } = await gzipAndHash(candidate.path, temporaryFile);
  const objectDirectory = path.join(archiveDirectory, 'objects');
  const metadataDirectory = path.join(archiveDirectory, 'metadata');
  await Promise.all([ensurePrivateDirectory(objectDirectory), ensurePrivateDirectory(metadataDirectory)]);
  const objectPath = path.join(objectDirectory, `${hash}.jsonl.gz`);
  const metadataFile = metadataPath(archiveDirectory, hash);
  let created = false;
  try {
    await link(temporaryFile, objectPath);
    await chmod(objectPath, 0o600);
    created = true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  } finally {
    await rm(temporaryFile, { force: true });
  }
  let metadata = {
    schemaVersion: 1,
    sha256: hash,
    bytes,
    compression: 'gzip',
    provider: candidate.provider,
    engineer: config.engineer,
    repo: analysis.repo.id,
    repositoryRemote: analysis.repo.remote || undefined,
    workingDirectory: analysis.repo.relativeCwd,
    sessionId: analysis.sessionId,
    startedAt: analysis.firstTimestamp,
    endedAt: analysis.lastTimestamp,
    sourceModifiedAt: new Date((await stat(candidate.path)).mtimeMs).toISOString(),
    records: { valid: analysis.validRecords, invalid: analysis.invalidRecords },
    archivedAt: new Date().toISOString(),
  };
  try {
    metadata = JSON.parse(await readFile(metadataFile, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await writePrivateJson(metadataFile, metadata);
  }
  return { hash, created, metadata };
}

async function gzipAndHash(sourcePath, outputPath) {
  const hash = createHash('sha256');
  let bytes = 0;
  const hashStream = new Transform({
    transform(chunk, encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  await pipeline(
    createReadStream(sourcePath),
    hashStream,
    createGzip({ level: 9 }),
    createWriteStream(outputPath, { flags: 'wx', mode: 0o600 }),
  );
  return { hash: hash.digest('hex'), bytes };
}

export async function listMetadata(archiveDirectory) {
  const directory = path.join(archiveDirectory, 'metadata');
  let files;
  try {
    files = await readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const metadata = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    try {
      const item = JSON.parse(await readFile(path.join(directory, file), 'utf8'));
      if (typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256)) metadata.push(item);
    } catch {
      // A partially copied cache entry should not prevent future archives.
    }
  }
  return metadata;
}

export function objectPath(archiveDirectory, hash) {
  return path.join(archiveDirectory, 'objects', `${hash}.jsonl.gz`);
}

export function metadataPath(archiveDirectory, hash) {
  return path.join(archiveDirectory, 'metadata', `${hash}.json`);
}

async function loadMetadata(archiveDirectory, hash) {
  try {
    return JSON.parse(await readFile(metadataPath(archiveDirectory, hash), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function statePath(archiveDirectory) {
  return path.join(archiveDirectory, 'state.json');
}

async function loadState(archiveDirectory) {
  try {
    const state = JSON.parse(await readFile(statePath(archiveDirectory), 'utf8'));
    if (state.version === STATE_VERSION && state.sources && state.uploaded) return state;
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Could not read archive state: ${error.message}`);
  }
  return { version: STATE_VERSION, sources: {}, uploaded: {}, remoteFingerprint: undefined, scopeFingerprint: undefined };
}

function fingerprintRemote(remote) {
  return remote.kind === 'http' ? `http:${remote.url}` : `filesystem:${remote.root}`;
}

async function acquireLock(archiveDirectory) {
  const file = path.join(archiveDirectory, 'sync.lock');
  await ensurePrivateDirectory(archiveDirectory);
  try {
    const handle = await (await import('node:fs/promises')).open(file, 'wx', 0o600);
    await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    await handle.close();
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let prior;
    try { prior = JSON.parse(await readFile(file, 'utf8')); } catch { /* stale unreadable lock */ }
    if (prior?.pid && processIsRunning(prior.pid)) {
      throw new Error(`Another archive run is active (pid ${prior.pid}).`);
    }
    await rm(file, { force: true });
    return acquireLock(archiveDirectory);
  }
  return async () => rm(file, { force: true });
}

function processIsRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}
