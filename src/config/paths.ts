import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RuntimePaths } from '../types.js';

export function resolveRuntimePaths(customRoot?: string): RuntimePaths {
  const envRoot = process.env.DSH_DOUYIN_HOME?.trim();
  const rootDir = path.resolve(
    customRoot?.trim() || envRoot || path.join(os.homedir(), '.dsh', 'douyin-agent'),
  );
  const configDir = path.join(rootDir, 'config');
  const personaDir = path.join(rootDir, 'persona');
  const memoryDir = path.join(rootDir, 'memory');
  const stateDir = path.join(rootDir, 'state');
  const notesDir = path.join(rootDir, 'notes');
  const draftsDir = path.join(rootDir, 'drafts');
  const reportsDir = path.join(rootDir, 'reports');
  const logsDir = path.join(rootDir, 'logs');
  const browserProfileDir = path.join(rootDir, 'browser-profile');

  return {
    rootDir,
    configDir,
    personaDir,
    memoryDir,
    stateDir,
    notesDir,
    draftsDir,
    reportsDir,
    logsDir,
    browserProfileDir,
    settingsFile: path.join(configDir, 'settings.json'),
    mediaEnvFile: path.join(configDir, 'media-keys.env'),
    roleCardFile: path.join(personaDir, 'role-card.md'),
    interestsFile: path.join(personaDir, 'interests.json'),
    memoriesFile: path.join(memoryDir, 'memories.json'),
    ledgerFile: path.join(stateDir, 'ledger.json'),
    notesIndexFile: path.join(stateDir, 'notes-index.json'),
    draftsFile: path.join(draftsDir, 'drafts.json'),
    commentReceiptsFile: path.join(stateDir, 'comment-receipts.json'),
    shareReceiptsFile: path.join(stateDir, 'share-receipts.json'),
    chatStateFile: path.join(stateDir, 'chat-state.json'),
    watchLogFile: path.join(logsDir, 'watch-runs.jsonl'),
  };
}

export function ensureRuntimeDirectories(paths: RuntimePaths): void {
  for (const dir of [
    paths.rootDir,
    paths.configDir,
    paths.personaDir,
    paths.memoryDir,
    paths.stateDir,
    paths.notesDir,
    paths.draftsDir,
    paths.reportsDir,
    paths.logsDir,
    paths.browserProfileDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, content, 'utf8');
  fs.renameSync(tempPath, filePath);
}

export function shanghaiDateString(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function shanghaiClockParts(now: Date = new Date()): {
  date: string;
  hour: number;
  minute: number;
  dayOfWeek: number;
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false,
  }).formatToParts(now);

  const pick = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  const hourRaw = Number.parseInt(pick('hour'), 10);
  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  return {
    date: `${pick('year')}-${pick('month')}-${pick('day')}`,
    hour: hourRaw === 24 ? 0 : hourRaw,
    minute: Number.parseInt(pick('minute'), 10),
    dayOfWeek: weekdayMap[pick('weekday')] ?? 0,
  };
}
