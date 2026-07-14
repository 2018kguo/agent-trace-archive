import { createReadStream } from 'node:fs';
import { chmod, copyFile, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { objectPath } from './archive.mjs';
import { ensurePrivateDirectory, writePrivateJson } from './config.mjs';

export function createRemote(remoteConfig) {
  if (remoteConfig.kind === 'filesystem') return createFilesystemRemote(remoteConfig.root);
  if (remoteConfig.kind === 'http') return createHttpRemote(remoteConfig);
  throw new Error(`Unsupported remote kind: ${remoteConfig.kind}`);
}

function createFilesystemRemote(root) {
  return {
    async upload({ archiveDirectory, metadata }) {
      await ensurePrivateDirectory(root);
      const sourceObject = objectPath(archiveDirectory, metadata.sha256);
      const targetObject = path.join(root, 'objects', `${metadata.sha256}.jsonl.gz`);
      const targetMetadata = path.join(root, 'metadata', `${metadata.sha256}.json`);
      await Promise.all([ensurePrivateDirectory(path.dirname(targetObject)), ensurePrivateDirectory(path.dirname(targetMetadata))]);
      if (path.resolve(sourceObject) !== path.resolve(targetObject)) await copyExclusive(sourceObject, targetObject);
      try {
        const existing = JSON.parse(await readFile(targetMetadata, 'utf8'));
        if (metadata.classification && JSON.stringify(existing.classification) !== JSON.stringify(metadata.classification)) {
          await writePrivateJson(targetMetadata, { ...existing, classification: metadata.classification });
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await writePrivateJson(targetMetadata, metadata);
      }
    },
  };
}

async function copyExclusive(source, target) {
  try {
    await copyFile(source, target, constants.COPYFILE_EXCL);
    await chmod(target, 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

function createHttpRemote({ url, token }) {
  const base = url.replace(/\/$/, '');
  return {
    async upload({ archiveDirectory, metadata }) {
      const object = await fetch(`${base}/v1/objects/${metadata.sha256}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/gzip' },
        body: createReadStream(objectPath(archiveDirectory, metadata.sha256)),
        duplex: 'half',
      });
      await ensureSuccess(object, 'upload object');
      const metadataResponse = await fetch(`${base}/v1/metadata/${metadata.sha256}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(metadata),
      });
      await ensureSuccess(metadataResponse, 'upload metadata');
    },
    async summary(query = {}) {
      const params = new URLSearchParams(Object.entries(query).filter(([, value]) => value !== undefined));
      const response = await fetch(`${base}/v1/reports/summary?${params}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      await ensureSuccess(response, 'read report');
      return response.json();
    },
  };
}

async function ensureSuccess(response, action) {
  if (response.ok) return;
  const detail = (await response.text()).slice(0, 500).replace(/\s+/g, ' ');
  throw new Error(`${action} failed (${response.status})${detail ? `: ${detail}` : ''}`);
}
