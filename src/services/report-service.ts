import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DraftItem, RuntimePaths, StructuredNoteRecord, WatchEvidenceRecord } from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import type { UsageLedger } from '../config/usage-ledger.js';
import { shanghaiDateString, writeFileAtomic } from '../config/paths.js';
import type { PersonaStore } from './persona-store.js';
import type { NotesStore } from './notes-store.js';
import type { DraftStore } from './draft-store.js';

const GENERATED_MARKER = /^<!-- douyin-agent-report sha256=([a-f0-9]{64}) -->\r?\n/;

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function buildReportMarkdown(options: {
  date: string;
  evidence: WatchEvidenceRecord[];
  archived: StructuredNoteRecord[];
  drafts: DraftItem[];
  usage: { watchedVideos: number; watchedSeconds: number; modelRequests: number; totalTokens: number };
}): string {
  const { date, evidence, archived, drafts, usage } = options;

  const tagCounts = new Map<string, number>();
  for (const item of evidence) {
    for (const tag of item.tags) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }
  const topTags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);

  const lines: string[] = [
    `# 抖音观看日报 · ${date}`,
    '',
    '## 今日概览',
    '',
    `- **统计日期（北京时间）**：${date}`,
    `- **观察作品数**：${evidence.length} 条（账本累计 ${usage.watchedVideos} 条）`,
    `- **累计观看时长**：${Math.floor(usage.watchedSeconds / 60)} 分 ${usage.watchedSeconds % 60} 秒`,
    `- **模型调用**：${usage.modelRequests} 次（已报告 ${usage.totalTokens} Token）`,
    `- **沉淀结构化笔记**：${archived.length} 篇 · **草稿工坊**：${drafts.length} 条`,
    '',
  ];

  if (topTags.length > 0) {
    lines.push('## 高频话题标签', '');
    for (const [tag, count] of topTags) {
      lines.push(`- \`#${tag}\`：${count} 条`);
    }
    lines.push('');
  }

  lines.push('## 观看作品清单', '');
  if (evidence.length === 0) {
    lines.push('> 当日暂无观看留存记录。', '');
  } else {
    for (const [idx, item] of evidence.entries()) {
      const ratioStr = item.watchRatio !== null ? `（观看 ${item.watchedSeconds}s / ${Math.round(item.watchRatio * 100)}%）` : `（观察 ${item.watchedSeconds}s）`;
      const actionStr = item.action === 'skipped' ? '划走' : item.action === 'archived' ? '重点沉淀' : '观看';
      lines.push(`${idx + 1}. **[${item.title}](${item.url})** — ${item.author} · ${actionStr}${ratioStr}`);
      if (item.summary) lines.push(`   - 摘要：${item.summary}`);
    }
    lines.push('');
  }

  if (archived.length > 0) {
    lines.push('## 已沉淀结构化笔记', '');
    for (const n of archived) {
      lines.push(`- **${n.title}**（${n.author} · 笔记编号：\`${n.id}\`）`);
      if (n.summary) lines.push(`  - 摘要：${n.summary.slice(0, 140)}`);
      if (n.keyTakeaways[0]) lines.push(`  - 要点：${n.keyTakeaways[0]}`);
    }
    lines.push('');
  }

  if (drafts.length > 0) {
    lines.push('## 草稿工坊记录', '');
    for (const d of drafts) {
      lines.push(`- [${d.kind} · ${d.status}] 《${d.videoTitle}》：${d.selectedText.replace(/\n+/g, ' ').slice(0, 100)}`);
    }
    lines.push('');
  }

  lines.push('---', '_由 DeepSeek Harness 插件 `dsh-plugin-douyin` 基于本机真实观看证据生成，不额外消耗模型额度。_', '');
  return lines.join('\n');
}

export class ReportService {
  private readonly paths: RuntimePaths;
  private readonly settingsStore: SettingsStore;
  private readonly personaStore: PersonaStore;
  private readonly notesStore: NotesStore;
  private readonly draftStore: DraftStore;
  private readonly ledger: UsageLedger;

  constructor(options: {
    paths: RuntimePaths;
    settingsStore: SettingsStore;
    personaStore: PersonaStore;
    notesStore: NotesStore;
    draftStore: DraftStore;
    ledger: UsageLedger;
  }) {
    this.paths = options.paths;
    this.settingsStore = options.settingsStore;
    this.personaStore = options.personaStore;
    this.notesStore = options.notesStore;
    this.draftStore = options.draftStore;
    this.ledger = options.ledger;
  }

  private reportPath(date: string): string {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new Error(`日报日期须为 YYYY-MM-DD：${date}`);
    }
    return path.join(this.paths.reportsDir, `${date}.md`);
  }

  listAvailableDates(): string[] {
    if (!fs.existsSync(this.paths.reportsDir)) return [];
    return fs
      .readdirSync(this.paths.reportsDir)
      .filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n))
      .map((n) => n.slice(0, 10))
      .sort()
      .reverse();
  }

  read(date: string = shanghaiDateString()): { date: string; exists: boolean; filePath: string; markdown: string } {
    const filePath = this.reportPath(date);
    if (!fs.existsSync(filePath)) return { date, exists: false, filePath, markdown: '' };
    return { date, exists: true, filePath, markdown: fs.readFileSync(filePath, 'utf8') };
  }

  generate(options: { date?: string; force?: boolean } = {}): {
    date: string;
    filePath: string;
    markdown: string;
    updated: boolean;
    conflict: boolean;
    message: string;
  } {
    this.settingsStore.assertFeatureEnabled('dailyReport', '每日观看日报');
    const date = options.date || shanghaiDateString();
    const filePath = this.reportPath(date);

    const evidence = this.personaStore.listEvidenceByDate(date);
    const archived = this.notesStore.list({ date, limit: 100 });
    const drafts = this.draftStore
      .list({ limit: 200 })
      .filter((d) => shanghaiDateString(new Date(d.createdAt)) === date);
    const usage = this.ledger.getDay(date);

    const body = buildReportMarkdown({ date, evidence, archived, drafts, usage });
    const digest = sha256(body);
    const full = `<!-- douyin-agent-report sha256=${digest} -->\n${body}`;

    if (fs.existsSync(filePath) && !options.force) {
      const existing = fs.readFileSync(filePath, 'utf8');
      if (existing === full) {
        return { date, filePath, markdown: body, updated: false, conflict: false, message: `日报 ${date} 已是最新。` };
      }
      const match = GENERATED_MARKER.exec(existing);
      const existingBody = match ? existing.slice(match[0].length) : existing;
      if (!match || sha256(existingBody) !== match[1]) {
        return {
          date,
          filePath,
          markdown: existing,
          updated: false,
          conflict: true,
          message: `检测到 ${date} 日报存在手工修改，为避免覆盖已保留原文件；如需重建请传 force=true。`,
        };
      }
    }

    writeFileAtomic(filePath, full);
    return {
      date,
      filePath,
      markdown: body,
      updated: true,
      conflict: false,
      message: `已生成 ${date} 抖音观看日报（涵盖 ${evidence.length} 条观察记录、${archived.length} 篇结构化笔记）。`,
    };
  }
}
