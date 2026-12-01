import fs from 'node:fs';
import type { DailyUsageSnapshot, WatchSchedulePolicy } from '../types.js';
import { shanghaiClockParts, shanghaiDateString, writeFileAtomic } from './paths.js';

interface LedgerFileData {
  days: Record<string, DailyUsageSnapshot>;
}

function emptyDay(date: string): DailyUsageSnapshot {
  return {
    date,
    watchedVideos: 0,
    watchedSeconds: 0,
    modelRequests: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    unknownTokenRequests: 0,
    byModel: {},
  };
}

export function isWithinScheduleWindows(
  policy: Pick<WatchSchedulePolicy, 'windows' | 'weekendAllDay'>,
  now: Date = new Date(),
): { allowed: boolean; reason: string; date: string } {
  const clock = shanghaiClockParts(now);
  if (policy.weekendAllDay && (clock.dayOfWeek === 0 || clock.dayOfWeek === 6)) {
    return { allowed: true, reason: '周末全天允许观看（北京时间）。', date: clock.date };
  }
  const currentMinutes = clock.hour * 60 + clock.minute;
  for (const win of policy.windows) {
    const [startStr, endStr] = win.split('-');
    if (!startStr || !endStr) continue;
    const [sh = 0, sm = 0] = startStr.split(':').map(Number);
    const [eh = 0, em = 0] = endStr.split(':').map(Number);
    const startMin = sh * 60 + sm;
    const endMin = eh * 60 + em;
    if (startMin < endMin) {
      if (currentMinutes >= startMin && currentMinutes < endMin) {
        return { allowed: true, reason: `当前处于允许观看时段 ${win}（北京时间）。`, date: clock.date };
      }
    } else if (currentMinutes >= startMin || currentMinutes < endMin) {
      return { allowed: true, reason: `当前处于跨午夜允许时段 ${win}（北京时间）。`, date: clock.date };
    }
  }
  return {
    allowed: false,
    reason: `当前时间（${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')} 北京时间）不在允许时段 [${policy.windows.join(', ')}] 内。`,
    date: clock.date,
  };
}

export class UsageLedger {
  private readonly filePath: string;
  private data: LedgerFileData;
  private inFlightRequests = 0;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.data = this.load();
  }

  private load(): LedgerFileData {
    if (!fs.existsSync(this.filePath)) return { days: {} };
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<LedgerFileData>;
      if (parsed && typeof parsed.days === 'object' && parsed.days !== null) {
        return { days: parsed.days };
      }
    } catch {
      // Fall back safely if corrupted
    }
    return { days: {} };
  }

  private save(): void {
    const keys = Object.keys(this.data.days).sort();
    if (keys.length > 45) {
      for (const stale of keys.slice(0, keys.length - 45)) {
        delete this.data.days[stale];
      }
    }
    writeFileAtomic(this.filePath, JSON.stringify(this.data, null, 2));
  }

  private ensureDay(date: string): DailyUsageSnapshot {
    if (!this.data.days[date]) {
      this.data.days[date] = emptyDay(date);
    }
    return this.data.days[date];
  }

  today(now: Date = new Date()): DailyUsageSnapshot {
    const date = shanghaiDateString(now);
    return structuredClone(this.data.days[date] ?? emptyDay(date));
  }

  getDay(date: string): DailyUsageSnapshot {
    return structuredClone(this.data.days[date] ?? emptyDay(date));
  }

  inFlight(): number {
    return this.inFlightRequests;
  }

  beginRequest(): () => void {
    this.inFlightRequests += 1;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.inFlightRequests = Math.max(0, this.inFlightRequests - 1);
    };
  }

  recordWatchedVideo(now: Date = new Date()): DailyUsageSnapshot {
    const day = this.ensureDay(shanghaiDateString(now));
    day.watchedVideos += 1;
    this.save();
    return structuredClone(day);
  }

  recordWatchedSeconds(seconds: number, now: Date = new Date()): DailyUsageSnapshot {
    if (!Number.isFinite(seconds) || seconds <= 0) return this.today(now);
    const day = this.ensureDay(shanghaiDateString(now));
    day.watchedSeconds += Math.round(seconds);
    this.save();
    return structuredClone(day);
  }

  recordModelUsage(
    modelKey: string,
    usage?: { inputTokens?: number | null; outputTokens?: number | null; totalTokens?: number | null },
    now: Date = new Date(),
  ): DailyUsageSnapshot {
    const day = this.ensureDay(shanghaiDateString(now));
    day.modelRequests += 1;
    const input = typeof usage?.inputTokens === 'number' && Number.isFinite(usage.inputTokens) ? usage.inputTokens : null;
    const output = typeof usage?.outputTokens === 'number' && Number.isFinite(usage.outputTokens) ? usage.outputTokens : null;
    const total =
      typeof usage?.totalTokens === 'number' && Number.isFinite(usage.totalTokens)
        ? usage.totalTokens
        : input !== null && output !== null
          ? input + output
          : null;

    if (total === null) {
      day.unknownTokenRequests += 1;
    } else {
      day.inputTokens += input ?? 0;
      day.outputTokens += output ?? 0;
      day.totalTokens += total;
    }

    const key = modelKey || 'unknown';
    const bucket = day.byModel[key] ?? { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    bucket.requests += 1;
    bucket.inputTokens += input ?? 0;
    bucket.outputTokens += output ?? 0;
    bucket.totalTokens += total ?? 0;
    day.byModel[key] = bucket;

    this.save();
    return structuredClone(day);
  }

  checkQuota(
    policy: Pick<WatchSchedulePolicy, 'dailyMaxMinutes' | 'dailyMaxRequests' | 'dailyMaxVideos'>,
    now: Date = new Date(),
  ): { ok: boolean; reason: string; usage: DailyUsageSnapshot } {
    const usage = this.today(now);
    if (policy.dailyMaxMinutes !== null && usage.watchedSeconds >= policy.dailyMaxMinutes * 60) {
      return {
        ok: false,
        reason: `今日已观看 ${Math.floor(usage.watchedSeconds / 60)} 分钟，达到每日上限 ${policy.dailyMaxMinutes} 分钟。`,
        usage,
      };
    }
    if (policy.dailyMaxRequests !== null && usage.modelRequests >= policy.dailyMaxRequests) {
      return {
        ok: false,
        reason: `今日模型请求已用 ${usage.modelRequests} 次，达到每日上限 ${policy.dailyMaxRequests} 次。`,
        usage,
      };
    }
    if (policy.dailyMaxVideos !== null && usage.watchedVideos >= policy.dailyMaxVideos) {
      return {
        ok: false,
        reason: `今日已浏览 ${usage.watchedVideos} 条作品，达到每日上限 ${policy.dailyMaxVideos} 条。`,
        usage,
      };
    }
    return { ok: true, reason: '今日观看配额充足。', usage };
  }
}
