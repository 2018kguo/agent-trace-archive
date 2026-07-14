import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir, platform, userInfo } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensurePrivateDirectory } from './config.mjs';

const LABEL = 'com.agenttracearchive.sync';

export async function installSchedule({ configPath, intervalSeconds, command, script }) {
  if (platform() === 'darwin') return installLaunchAgent({ configPath, intervalSeconds, command, script });
  if (platform() === 'linux') return installSystemdTimer({ configPath, intervalSeconds, command, script });
  throw new Error(`Automatic scheduling is not yet supported on ${platform()}. Use your system scheduler to run \`agent-trace-archive run --config ${configPath}\`.`);
}

export async function uninstallSchedule() {
  if (platform() === 'darwin') {
    const file = launchAgentPath();
    spawnSync('launchctl', ['bootout', `gui/${userInfo().uid}`, file], { stdio: 'ignore' });
    await rm(file, { force: true });
    return { kind: 'launchd', path: file };
  }
  if (platform() === 'linux') {
    const directory = systemdDirectory();
    spawnSync('systemctl', ['--user', 'disable', '--now', `${LABEL}.timer`], { stdio: 'ignore' });
    await Promise.all([rm(path.join(directory, `${LABEL}.service`), { force: true }), rm(path.join(directory, `${LABEL}.timer`), { force: true })]);
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
    return { kind: 'systemd', path: directory };
  }
  throw new Error(`Automatic scheduling is not yet supported on ${platform()}.`);
}

async function installLaunchAgent({ configPath, intervalSeconds, command, script }) {
  const file = launchAgentPath();
  const logs = path.join(path.dirname(configPath), 'logs');
  await ensurePrivateDirectory(logs);
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array>${[command, script, 'run', '--config', configPath].map((value) => `<string>${xml(value)}</string>`).join('')}</array>
<key>RunAtLoad</key><true/>
<key>StartInterval</key><integer>${intervalSeconds}</integer>
<key>ProcessType</key><string>Background</string>
<key>StandardOutPath</key><string>${xml(path.join(logs, 'sync.log'))}</string>
<key>StandardErrorPath</key><string>${xml(path.join(logs, 'sync-error.log'))}</string>
</dict></plist>
`;
  await mkdir(path.dirname(file), { recursive: true });
  spawnSync('launchctl', ['bootout', `gui/${userInfo().uid}`, file], { stdio: 'ignore' });
  await writeFile(file, body, { mode: 0o600 });
  const result = spawnSync('launchctl', ['bootstrap', `gui/${userInfo().uid}`, file], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`launchctl could not install the schedule: ${result.stderr || result.stdout}`.trim());
  return { kind: 'launchd', path: file };
}

async function installSystemdTimer({ configPath, intervalSeconds, command, script }) {
  const directory = systemdDirectory();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const escaped = [command, script, 'run', '--config', configPath].map(systemdEscape).join(' ');
  await writeFile(path.join(directory, `${LABEL}.service`), `[Unit]\nDescription=Archive agent transcripts\n\n[Service]\nType=oneshot\nExecStart=${escaped}\n`, { mode: 0o600 });
  await writeFile(path.join(directory, `${LABEL}.timer`), `[Unit]\nDescription=Periodically archive agent transcripts\n\n[Timer]\nOnBootSec=2m\nOnUnitActiveSec=${intervalSeconds}s\nPersistent=true\n\n[Install]\nWantedBy=timers.target\n`, { mode: 0o600 });
  let result = spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`systemctl could not reload user units: ${result.stderr || result.stdout}`.trim());
  result = spawnSync('systemctl', ['--user', 'enable', '--now', `${LABEL}.timer`], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`systemctl could not enable the timer: ${result.stderr || result.stdout}`.trim());
  return { kind: 'systemd', path: path.join(directory, `${LABEL}.timer`) };
}

function launchAgentPath() { return path.join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`); }
function systemdDirectory() { return path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'systemd', 'user'); }
function xml(value) { return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;'); }
function systemdEscape(value) { return /[\s"\\]/.test(value) ? `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : value; }
