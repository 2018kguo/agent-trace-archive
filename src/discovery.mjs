import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

export async function discoverTranscripts(config) {
  const candidates = [];
  if (config.sources?.codex !== false) {
    const root = config.sources?.codexRoot || path.join(process.env.CODEX_HOME || path.join(process.env.HOME, '.codex'), 'sessions');
    candidates.push(...await findJsonl(root, 'codex'));
  }
  if (config.sources?.claudeCode !== false) {
    const root = config.sources?.claudeCodeRoot || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, '.claude'), 'projects');
    candidates.push(...await findJsonl(root, 'claude-code'));
  }
  return candidates.sort((left, right) => left.path.localeCompare(right.path));
}

async function findJsonl(root, provider) {
  const files = [];
  await walk(root, async (file) => {
    if (!file.endsWith('.jsonl')) return;
    if (provider === 'claude-code' && path.basename(file) === 'skill-injections.jsonl') return;
    files.push({ provider, path: file });
  });
  return files;
}

async function walk(directory, onFile) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) await walk(entryPath, onFile);
    else if (entry.isFile()) await onFile(entryPath);
  }
}

export async function analyzeTranscript(candidate, repos) {
  let cwd;
  let sessionId;
  let firstTimestamp;
  let lastTimestamp;
  let validRecords = 0;
  let invalidRecords = 0;
  const input = readline.createInterface({ input: createReadStream(candidate.path), crlfDelay: Infinity });
  for await (const line of input) {
    if (!line.trim()) continue;
    let record;
    try {
      record = JSON.parse(line);
      validRecords += 1;
    } catch {
      invalidRecords += 1;
      continue;
    }
    const recordTimestamp = normalizedTimestamp(record.timestamp);
    if (recordTimestamp && !firstTimestamp) firstTimestamp = recordTimestamp;
    if (recordTimestamp) lastTimestamp = recordTimestamp;
    if (candidate.provider === 'codex') {
      if (record.type === 'session_meta') {
        cwd ||= stringValue(record.payload?.cwd);
        sessionId ||= stringValue(record.payload?.id);
      }
      if (record.type === 'turn_context') cwd ||= stringValue(record.payload?.cwd);
    } else {
      cwd ||= stringValue(record.cwd);
      sessionId ||= stringValue(record.sessionId);
    }
  }
  const repo = cwd ? findRepo(cwd, repos) : undefined;
  return {
    cwd,
    sessionId: sessionId || path.basename(candidate.path, '.jsonl'),
    firstTimestamp,
    lastTimestamp,
    validRecords,
    invalidRecords,
    repo,
  };
}

function normalizedTimestamp(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? undefined : parsed.toISOString();
}

function stringValue(value) {
  return typeof value === 'string' && value ? value : undefined;
}

export function findRepo(cwd, repos) {
  const resolvedCwd = path.resolve(cwd);
  for (const repo of repos) {
    for (const root of repo.roots || [repo.root]) {
      const relative = path.relative(root, resolvedCwd);
      if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
        return { ...repo, relativeCwd: relative || '.' };
      }
    }
  }
  return undefined;
}

export async function candidateStat(candidate) {
  const fileStat = await stat(candidate.path);
  return { size: fileStat.size, mtimeMs: fileStat.mtimeMs };
}
