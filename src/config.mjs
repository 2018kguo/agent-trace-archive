import { chmod, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export const CONFIG_VERSION = 1;

export function archiveHome() {
  return path.resolve(process.env.AGENT_TRACE_ARCHIVE_HOME || path.join(homedir(), '.agent-trace-archive'));
}

export function defaultConfigPath() {
  return path.join(archiveHome(), 'config.json');
}

export function defaultArchiveDirectory() {
  return path.join(archiveHome(), 'archive');
}

export async function ensurePrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

export async function writePrivateJson(file, value) {
  await ensurePrivateDirectory(path.dirname(file));
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, file);
  await chmod(file, 0o600);
}

export async function loadConfig(configPath = defaultConfigPath()) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(configPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`No configuration at ${configPath}. Run \`agent-trace-archive init\` first.`);
    }
    throw new Error(`Could not read configuration at ${configPath}: ${error.message}`);
  }
  validateConfig(parsed);
  return parsed;
}

export function validateConfig(config) {
  if (!config || config.version !== CONFIG_VERSION) {
    throw new Error(`Unsupported config version. Expected ${CONFIG_VERSION}.`);
  }
  if (typeof config.engineer !== 'string' || !config.engineer.trim()) {
    throw new Error('Configuration requires a non-empty engineer identifier.');
  }
  if (!Array.isArray(config.repos) || config.repos.length === 0) {
    throw new Error('Configuration requires at least one repository.');
  }
  for (const repo of config.repos) {
    if (!repo || typeof repo.id !== 'string' || !repo.id || typeof repo.root !== 'string' || !path.isAbsolute(repo.root)) {
      throw new Error('Every configured repository needs an id and absolute root.');
    }
    if (repo.roots !== undefined && (!Array.isArray(repo.roots) || repo.roots.some((root) => typeof root !== 'string' || !path.isAbsolute(root)))) {
      throw new Error('Configured repository worktree roots must be absolute paths.');
    }
  }
  if (!config.archive || typeof config.archive.directory !== 'string' || !path.isAbsolute(config.archive.directory)) {
    throw new Error('Configuration requires an absolute archive.directory.');
  }
  if (!config.remote || !['filesystem', 'http'].includes(config.remote.kind)) {
    throw new Error('Configuration requires a filesystem or http remote.');
  }
  if (config.remote.kind === 'filesystem' && (typeof config.remote.root !== 'string' || !path.isAbsolute(config.remote.root))) {
    throw new Error('A filesystem remote needs an absolute root.');
  }
  if (config.remote.kind === 'http' && (typeof config.remote.url !== 'string' || typeof config.remote.token !== 'string')) {
    throw new Error('An HTTP remote needs a URL and ingest token.');
  }
  if (config.classification && (
    config.classification.provider !== 'openrouter'
    || typeof config.classification.apiKey !== 'string'
    || typeof config.classification.model !== 'string'
    || !Number.isSafeInteger(config.classification.maxInputChars)
    || !Number.isSafeInteger(config.classification.concurrency)
    || !Number.isSafeInteger(config.classification.maxPerRun)
  )) {
    throw new Error('OpenRouter classification needs an API key, model, maxInputChars, concurrency, and maxPerRun.');
  }
}

export async function canonicalDirectory(directory, label = 'directory') {
  const resolved = await realpath(path.resolve(directory));
  const info = await stat(resolved);
  if (!info.isDirectory()) {
    throw new Error(`${label} is not a directory: ${directory}`);
  }
  return resolved;
}

export function safeRepoId(value) {
  const result = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!result) throw new Error(`Could not derive a repository id from ${value}.`);
  return result;
}
