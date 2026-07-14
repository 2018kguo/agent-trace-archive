import { spawnSync } from 'node:child_process';
import { access, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { parseArgs, positiveInteger, required, values } from './args.mjs';
import { archiveHome, canonicalDirectory, defaultArchiveDirectory, defaultConfigPath, ensurePrivateDirectory, loadConfig, safeRepoId, writePrivateJson } from './config.mjs';
import { runArchive } from './archive.mjs';
import { createRemote } from './remote.mjs';
import { buildSummary, formatSummary } from './report.mjs';
import { installSchedule, uninstallSchedule } from './schedule.mjs';
import { startServer } from './server.mjs';
import { DEFAULT_MODEL } from './classify.mjs';
import { exportArchive } from './export.mjs';
import { uploadToSlack } from './slack.mjs';

export async function main(argv) {
  const command = argv[0] || 'help';
  const args = parseArgs(argv.slice(1));
  if (command === 'help' || command === '--help' || command === '-h') return printHelp();
  if (command === 'init') return initialize(args);
  if (command === 'run') return run(args);
  if (command === 'doctor') return doctor(args);
  if (command === 'schedule') return schedule(args);
  if (command === 'unschedule') return unschedule();
  if (command === 'serve') return serve(args);
  if (command === 'report') return report(args);
  if (command === 'classification-limit') return setClassificationLimit(args);
  if (command === 'export') return exportData(args);
  if (command === 'slack-export') return exportToSlack(args);
  throw new Error(`Unknown command: ${command}. Run \`agent-trace-archive help\`.`);
}

async function initialize(args) {
  const configPath = path.resolve(args.config || defaultConfigPath());
  const engineer = required(args, 'engineer');
  const repoInputs = values(args, 'repo');
  if (repoInputs.length === 0) throw new Error('Pass one or more --repo values, for example --repo arca=/work/arca.');
  const repos = [];
  for (const value of repoInputs) {
    const separator = value.indexOf('=');
    const id = safeRepoId(separator === -1 ? path.basename(value) : value.slice(0, separator));
    const requestedDirectory = separator === -1 ? value : value.slice(separator + 1);
    if (!requestedDirectory) throw new Error(`Repository ${value} is missing a path.`);
    const root = await findGitRoot(await canonicalDirectory(requestedDirectory, 'repository'));
    if (repos.some((repo) => repo.id === id)) throw new Error(`Repository id ${id} was provided more than once.`);
    repos.push({ id, root, roots: await gitWorktreeRoots(root), remote: gitRemote(root) || undefined });
  }
  const archiveDirectory = path.resolve(args['archive-dir'] || defaultArchiveDirectory());
  const endpoint = typeof args.endpoint === 'string' ? args.endpoint.replace(/\/$/, '') : undefined;
  const tokenEnvironment = args['token-env'] || 'TRACE_ARCHIVE_TOKEN';
  const token = endpoint ? process.env[tokenEnvironment] : undefined;
  if (endpoint && !token) throw new Error(`Set ${tokenEnvironment} before init so the scheduled job can keep uploading without a shell secret.`);
  const classificationKeyEnvironment = args['classification-key-env'] || 'OPENROUTER_API_KEY';
  const classificationApiKey = args.classify ? process.env[classificationKeyEnvironment] : undefined;
  if (args.classify && !classificationApiKey) throw new Error(`Set ${classificationKeyEnvironment} before init to enable OpenRouter classification.`);
  const config = {
    version: 1,
    engineer,
    repos,
    archive: { directory: archiveDirectory },
    sources: {
      codex: args.codex !== false,
      claudeCode: args.claude !== false,
      codexRoot: typeof args['codex-root'] === 'string' ? path.resolve(args['codex-root']) : undefined,
      claudeCodeRoot: typeof args['claude-root'] === 'string' ? path.resolve(args['claude-root']) : undefined,
    },
    remote: endpoint ? { kind: 'http', url: endpoint, token } : { kind: 'filesystem', root: path.resolve(args['destination'] || archiveDirectory) },
    classification: args.classify ? {
      provider: 'openrouter',
      apiKey: classificationApiKey,
      model: args.model || DEFAULT_MODEL,
      maxInputChars: positiveInteger(args['max-classification-chars'] || '12000', '--max-classification-chars'),
      concurrency: positiveInteger(args['classification-concurrency'] || '4', '--classification-concurrency'),
      maxPerRun: positiveInteger(args['max-classifications-per-run'] || '25', '--max-classifications-per-run'),
    } : undefined,
    schedule: { intervalSeconds: positiveInteger(args.interval || '21600', '--interval'), command: process.execPath, script: process.argv[1] },
  };
  await ensurePrivateDirectory(archiveHome());
  await ensurePrivateDirectory(archiveDirectory);
  await writePrivateJson(configPath, config);
  const summary = await runArchive(config, { remote: createRemote(config.remote) });
  console.log(`Initial archive complete: ${summary.archived} new, ${summary.classified} classified, ${summary.uploaded} uploaded, ${summary.ignored} outside configured repositories.`);
  if (args.schedule !== false) {
    const installed = await installSchedule({ configPath, ...config.schedule });
    console.log(`Scheduled every ${config.schedule.intervalSeconds}s via ${installed.kind}: ${installed.path}`);
  } else {
    console.log(`No schedule installed. Run \`agent-trace-archive schedule --config ${configPath}\` when ready.`);
  }
}

async function run(args) {
  const config = await loadConfig(path.resolve(args.config || defaultConfigPath()));
  const summary = await runArchive(config, { remote: createRemote(config.remote) });
  console.log(`Archive run: ${summary.discovered} found, ${summary.archived} new, ${summary.classified} classified, ${summary.skipped} unchanged, ${summary.ignored} outside configured repositories, ${summary.uploaded} uploaded, ${summary.pending} pending.`);
}

async function doctor(args) {
  const configPath = path.resolve(args.config || defaultConfigPath());
  const config = await loadConfig(configPath);
  const checks = [];
  checks.push(await check('config', configPath));
  for (const repo of config.repos) checks.push(await check(`repo:${repo.id}`, repo.root));
  checks.push(await check('archive', config.archive.directory));
  if (config.remote.kind === 'filesystem') checks.push(await check('destination', config.remote.root, true));
  if (config.remote.kind === 'http') {
    try {
      const response = await fetch(`${config.remote.url}/health`);
      checks.push({ name: 'remote', ok: response.ok, detail: `${config.remote.url} (${response.status})` });
    } catch (error) { checks.push({ name: 'remote', ok: false, detail: error.message }); }
  }
  for (const item of checks) console.log(`${item.ok ? 'ok' : 'FAIL'} ${item.name}: ${item.detail}`);
  if (checks.some((item) => !item.ok)) process.exitCode = 1;
}

async function schedule(args) {
  const configPath = path.resolve(args.config || defaultConfigPath());
  const config = await loadConfig(configPath);
  const installed = await installSchedule({ configPath, ...config.schedule });
  console.log(`Scheduled via ${installed.kind}: ${installed.path}`);
}

async function unschedule() {
  const removed = await uninstallSchedule();
  console.log(`Removed ${removed.kind} schedule: ${removed.path}`);
}

async function serve(args) {
  const root = path.resolve(args.root || path.join(process.cwd(), 'data'));
  const port = positiveInteger(args.port || '8787', '--port');
  const host = args.host || '127.0.0.1';
  const token = process.env[args['token-env'] || 'TRACE_ARCHIVE_TOKEN'];
  await ensurePrivateDirectory(root);
  const server = await startServer({ root, port, host, token });
  console.log(`Archive ingest listening on http://${host}:${port}; data root: ${root}`);
  await new Promise((resolve) => {
    const stop = () => server.close(resolve);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

async function report(args) {
  const config = await loadConfig(path.resolve(args.config || defaultConfigPath()));
  const query = { since: args.since, repo: args.repo };
  const remote = createRemote(config.remote);
  const summary = typeof remote.summary === 'function' ? await remote.summary(query) : await buildSummary(config.archive.directory, query);
  process.stdout.write(formatSummary(summary, args.format || 'json'));
}

async function setClassificationLimit(args) {
  const configPath = path.resolve(args.config || defaultConfigPath());
  const config = await loadConfig(configPath);
  if (!config.classification) throw new Error('Classification is not enabled for this configuration. Re-run init with --classify.');
  config.classification.maxPerRun = positiveInteger(required(args, 'max'), '--max');
  await writePrivateJson(configPath, config);
  console.log(`Classification batch limit set to ${config.classification.maxPerRun} snapshots per run.`);
}

async function exportData(args) {
  const config = await loadConfig(path.resolve(args.config || defaultConfigPath()));
  const includeTranscripts = args['include-transcripts'] === true;
  const suffix = includeTranscripts ? '.tar.gz' : '.jsonl.gz';
  const outputPath = path.resolve(args.out || path.join(archiveHome(), 'exports', `agent-trace-export-${dateStamp()}${suffix}`));
  const exported = await exportArchive({
    archiveDirectory: config.archive.directory,
    outputPath,
    since: args.since,
    repo: args.repo,
    includeTranscripts,
  });
  console.log(`Exported ${exported.records} snapshots to ${exported.outputPath} (${exported.bytes} bytes, sha256 ${exported.sha256}).`);
  return exported;
}

async function exportToSlack(args) {
  const config = await loadConfig(path.resolve(args.config || defaultConfigPath()));
  const includeTranscripts = args['include-transcripts'] === true;
  const suffix = includeTranscripts ? '.tar.gz' : '.jsonl.gz';
  const outputPath = path.resolve(args.out || path.join(archiveHome(), 'exports', `agent-trace-export-${dateStamp()}${suffix}`));
  const exported = await exportArchive({ archiveDirectory: config.archive.directory, outputPath, since: args.since, repo: args.repo, includeTranscripts });
  const summary = await buildSummary(config.archive.directory, { since: args.since, repo: args.repo });
  const token = process.env[args['token-env'] || 'SLACK_BOT_TOKEN'];
  const uploaded = await uploadToSlack({
    filePath: outputPath,
    channelId: required(args, 'channel'),
    token,
    initialComment: (args.comment || `${includeTranscripts ? 'Raw transcript bundle attached.\n' : 'Metadata-only export attached.\n'}${formatSummary(summary, 'slack')}`).slice(0, 3900),
  });
  console.log(`Uploaded metadata export to Slack channel ${uploaded.channelId} as ${uploaded.fileId}: ${exported.outputPath}`);
}

async function findGitRoot(directory) {
  const result = spawnSync('git', ['-C', directory, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`Not a Git repository: ${directory}`);
  return canonicalDirectory(result.stdout.trim(), 'repository root');
}

function gitRemote(directory) {
  const result = spawnSync('git', ['-C', directory, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

async function gitWorktreeRoots(directory) {
  const result = spawnSync('git', ['-C', directory, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  if (result.status !== 0) return [directory];
  const candidates = result.stdout.split('\n').flatMap((line) => line.startsWith('worktree ') ? [line.slice('worktree '.length)] : []);
  const roots = await Promise.all(candidates.map((candidate) => canonicalDirectory(candidate, 'worktree')));
  return [...new Set(roots)].sort();
}

async function check(name, target, create = false) {
  try {
    if (create) await mkdir(target, { recursive: true, mode: 0o700 });
    const info = await stat(target);
    return { name, ok: info.isDirectory() || info.isFile(), detail: target };
  } catch (error) { return { name, ok: false, detail: error.message }; }
}

function printHelp() {
  console.log(`agent-trace-archive — opt-in, repository-scoped agent transcript archiving

Commands:
  init --engineer NAME --repo ID=/path [--repo ID=/path] [--endpoint URL] [--classify]
  run [--config PATH]                 Archive changed sessions now.
  doctor [--config PATH]              Check config, paths, and remote health.
  schedule [--config PATH]            Install the user-level schedule.
  unschedule                          Remove the user-level schedule.
  serve --root PATH                   Run a token-protected shared ingest service.
  report [--since ISO_DATE] [--format json|slack]
  export [--out PATH] [--since ISO_DATE] [--repo ID] [--include-transcripts]
  slack-export --channel CHANNEL_ID [--out PATH] [--since ISO_DATE] [--include-transcripts]
  classification-limit --max NUMBER   Set pending classifications per run.

By default init runs once and schedules every six hours. It archives only Codex
and Claude Code JSONL sessions whose recorded working directory is under an
explicit --repo root. Use TRACE_ARCHIVE_TOKEN with --endpoint for shared ingest.
Use --classify and OPENROUTER_API_KEY to add OpenRouter semantic tags.
`);
}

function dateStamp() { return new Date().toISOString().replace(/[:.]/g, '-'); }
