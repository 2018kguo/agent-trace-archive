import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';

const SLACK_API = 'https://slack.com/api';

export async function uploadToSlack({ filePath, channelId, token, initialComment, fetchImpl = fetch }) {
  if (!token) throw new Error('Set SLACK_BOT_TOKEN (or pass --token-env) before uploading to Slack.');
  if (!channelId || !/^[CGD][A-Z0-9]+$/.test(channelId)) throw new Error('Pass a Slack channel ID (for example C01234567), not a channel name.');
  const details = await stat(filePath);
  const ticket = await slackCall(fetchImpl, 'files.getUploadURLExternal', token, new URLSearchParams({ filename: path.basename(filePath), length: String(details.size) }));
  const upload = await fetchImpl(ticket.upload_url, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: createReadStream(filePath),
    duplex: 'half',
  });
  if (!upload.ok) throw new Error(`Slack file transfer failed (${upload.status}).`);
  const completed = await slackCall(fetchImpl, 'files.completeUploadExternal', token, {
    files: [{ id: ticket.file_id, title: path.basename(filePath) }],
    channel_id: channelId,
    initial_comment: initialComment,
  });
  return { fileId: completed.files?.[0]?.id || ticket.file_id, channelId };
}

async function slackCall(fetchImpl, method, token, body) {
  const formRequest = body instanceof URLSearchParams;
  const url = formRequest ? `${SLACK_API}/${method}?${body}` : `${SLACK_API}/${method}`;
  const response = await fetchImpl(url, {
    method: formRequest ? 'GET' : 'POST',
    headers: formRequest ? { authorization: `Bearer ${token}` } : { authorization: `Bearer ${token}`, 'content-type': 'application/json;charset=utf-8' },
    body: formRequest ? undefined : JSON.stringify(body),
  });
  let payload;
  try { payload = await response.json(); } catch { throw new Error(`Slack ${method} returned invalid JSON (${response.status}).`); }
  if (!response.ok || !payload.ok) throw new Error(`Slack ${method} failed: ${payload.error || response.status}`);
  return payload;
}
