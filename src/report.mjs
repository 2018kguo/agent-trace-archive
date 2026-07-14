import { listMetadata } from './archive.mjs';

export async function buildSummary(archiveDirectory, { since, repo } = {}) {
  const after = since ? new Date(since) : undefined;
  if (after && Number.isNaN(after.valueOf())) throw new Error(`Invalid --since date: ${since}`);
  const metadata = (await listMetadata(archiveDirectory)).filter((item) => {
    const timestamp = new Date(item.startedAt || item.sourceModifiedAt || item.archivedAt);
    return (!after || timestamp >= after) && (!repo || item.repo === repo);
  });
  const summary = {
    generatedAt: new Date().toISOString(),
    since: after?.toISOString(),
    sessions: metadata.length,
    bytes: metadata.reduce((total, item) => total + (Number(item.bytes) || 0), 0),
    byEngineer: group(metadata, (item) => item.engineer),
    byRepo: group(metadata, (item) => item.repo),
    byProvider: group(metadata, (item) => item.provider),
    byCategory: group(metadata.filter((item) => item.classification), (item) => item.classification.category),
    byDay: group(metadata, (item) => dateKey(item.startedAt || item.sourceModifiedAt || item.archivedAt)),
  };
  return summary;
}

function group(items, selector) {
  const output = {};
  for (const item of items) {
    const key = selector(item) || 'unknown';
    output[key] = (output[key] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(output).sort(([left], [right]) => left.localeCompare(right)));
}

function dateKey(value) {
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? 'unknown' : parsed.toISOString().slice(0, 10);
}

export function formatSummary(summary, format = 'json') {
  if (format === 'json') return `${JSON.stringify(summary, null, 2)}\n`;
  if (format !== 'slack') throw new Error(`Unsupported report format: ${format}`);
  const lines = [`*Agent transcript archive* — ${summary.sessions} session snapshot${summary.sessions === 1 ? '' : 's'} (${formatBytes(summary.bytes)})`];
  if (summary.since) lines.push(`Since ${summary.since.slice(0, 10)}`);
  for (const [label, entries] of [['Engineers', summary.byEngineer], ['Repositories', summary.byRepo], ['Providers', summary.byProvider], ['Categories', summary.byCategory || {}]]) {
    const detail = Object.entries(entries).map(([key, count]) => `${key}: ${count}`).join(', ');
    if (detail) lines.push(`• ${label}: ${detail}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}
