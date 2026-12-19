import fs from 'node:fs';
import path from 'node:path';
import type { RuntimePaths, StructuredNoteRecord } from '../types.js';
import { shanghaiDateString, writeFileAtomic } from '../config/paths.js';

interface NotesIndexFile {
  items: StructuredNoteRecord[];
}

function escapeYaml(val: string): string {
  return JSON.stringify(val.replace(/\r?\n/g, ' ').trim());
}

export function renderDouyinNoteMarkdown(record: StructuredNoteRecord): string {
  const lines: string[] = [
    '---',
    `video_id: ${escapeYaml(record.videoId)}`,
    `title: ${escapeYaml(record.title)}`,
    `author: ${escapeYaml(record.author)}`,
    `kind: ${escapeYaml(record.kind)}`,
    `url: ${escapeYaml(record.url)}`,
    `date: ${escapeYaml(record.date)}`,
    `saved_at: ${escapeYaml(record.savedAt)}`,
    `watched_seconds: ${record.watchedSeconds}`,
    ...(record.durationSeconds !== null ? [`duration_seconds: ${record.durationSeconds}`] : []),
    `tags: [${record.tags.map((t) => escapeYaml(t)).join(', ')}]`,
    '---',
    '',
    `# ${record.title}`,
    '',
    `- **作者**：${record.author}`,
    `- **类型**：${record.kind === 'image-post' ? '抖音图文' : '抖音视频'}`,
    `- **原链接**：${record.url}`,
    `- **观察时长**：${record.watchedSeconds} 秒${record.durationSeconds ? ` / 总长 ${Math.round(record.durationSeconds)} 秒` : ''}`,
    ...(record.tags.length > 0 ? [`- **标签**：${record.tags.map((t) => `#${t}`).join(' ')}`] : []),
    '',
    '## 核心摘要',
    '',
    record.summary || '（暂无摘要）',
    '',
    '## 关键要点',
    '',
    ...(record.keyTakeaways.length > 0 ? record.keyTakeaways.map((i) => `- ${i}`) : ['- （待补充）']),
    '',
  ];

  if (record.visualHighlights.length > 0) {
    lines.push('## 视觉画面拆解', '');
    for (const v of record.visualHighlights) lines.push(`- ${v}`);
    lines.push('');
  }
  if (record.commentInsights.length > 0) {
    lines.push('## 评论区观点', '');
    for (const c of record.commentInsights) lines.push(`- ${c}`);
    lines.push('');
  }
  if (record.personalReflection.trim()) {
    lines.push('## 延伸思考', '', record.personalReflection.trim(), '');
  }
  if (record.audioTranscript?.trim()) {
    lines.push('## 音轨转写摘录', '', '> 以下内容为前数秒采样音轨的自动转写摘录，非完整视频字幕。', '', record.audioTranscript.trim(), '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export class NotesStore {
  private readonly paths: RuntimePaths;
  private items: StructuredNoteRecord[];

  constructor(paths: RuntimePaths) {
    this.paths = paths;
    this.items = this.load();
  }

  private load(): StructuredNoteRecord[] {
    if (!fs.existsSync(this.paths.notesIndexFile)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.paths.notesIndexFile, 'utf8')) as Partial<NotesIndexFile>;
      return Array.isArray(parsed.items) ? parsed.items : [];
    } catch {
      return [];
    }
  }

  private saveIndex(): void {
    writeFileAtomic(this.paths.notesIndexFile, JSON.stringify({ items: this.items }, null, 2));
  }

  saveNote(input: {
    videoId: string;
    title: string;
    author: string;
    url: string;
    kind: 'video' | 'image-post';
    tags?: string[];
    summary: string;
    keyTakeaways?: string[];
    visualHighlights?: string[];
    commentInsights?: string[];
    personalReflection?: string;
    audioTranscript?: string;
    watchedSeconds?: number;
    durationSeconds?: number | null;
    now?: Date;
  }): StructuredNoteRecord {
    const now = input.now ?? new Date();
    const date = shanghaiDateString(now);
    const slug = input.videoId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || `vid_${Date.now()}`;
    const existing = this.items.find((n) => n.videoId === input.videoId);
    const filePath = existing?.filePath || path.join(this.paths.notesDir, date, `${slug}.md`);

    const cleanedTranscript = input.audioTranscript?.trim() || undefined;
    const record: StructuredNoteRecord = {
      id: existing?.id || `dn_${slug}`,
      videoId: input.videoId,
      date: existing?.date || date,
      title: input.title || '(无标题作品)',
      author: input.author || '未知作者',
      url: input.url,
      kind: input.kind,
      tags: [...new Set((input.tags ?? []).map((t) => t.trim().replace(/^#/, '')).filter(Boolean))],
      summary: input.summary.trim(),
      keyTakeaways: (input.keyTakeaways ?? []).map((s) => s.trim()).filter(Boolean),
      visualHighlights: (input.visualHighlights ?? []).map((s) => s.trim()).filter(Boolean),
      commentInsights: (input.commentInsights ?? []).map((s) => s.trim()).filter(Boolean),
      personalReflection: (input.personalReflection ?? '').trim(),
      ...(cleanedTranscript ? { audioTranscript: cleanedTranscript } : {}),
      watchedSeconds: Number((input.watchedSeconds ?? 0).toFixed(1)),
      durationSeconds: input.durationSeconds ?? null,
      filePath,
      savedAt: now.toISOString(),
    };

    writeFileAtomic(filePath, renderDouyinNoteMarkdown(record));
    const idx = this.items.findIndex((n) => n.videoId === record.videoId);
    if (idx >= 0) this.items[idx] = record;
    else this.items.push(record);
    this.saveIndex();
    return structuredClone(record);
  }

  list(options: { query?: string; date?: string; limit?: number } = {}): StructuredNoteRecord[] {
    const limit = Math.max(1, Math.min(100, options.limit ?? 30));
    const q = options.query?.trim().toLowerCase() || '';
    return this.items
      .filter((n) => {
        if (options.date && n.date !== options.date) return false;
        if (!q) return true;
        return [n.title, n.author, n.summary, ...n.tags, ...n.keyTakeaways].join(' ').toLowerCase().includes(q);
      })
      .slice(-limit)
      .reverse()
      .map((n) => structuredClone(n));
  }

  readMarkdown(idOrVideoId: string): { record: StructuredNoteRecord; markdown: string } | null {
    const found = this.items.find((n) => n.id === idOrVideoId || n.videoId === idOrVideoId);
    if (!found) return null;
    const markdown = fs.existsSync(found.filePath)
      ? fs.readFileSync(found.filePath, 'utf8')
      : renderDouyinNoteMarkdown(found);
    return { record: structuredClone(found), markdown };
  }

  deleteNote(id: string): boolean {
    const idx = this.items.findIndex((n) => n.id === id || n.videoId === id);
    if (idx < 0) return false;
    const [removed] = this.items.splice(idx, 1);
    this.saveIndex();
    if (removed?.filePath) {
      try {
        if (fs.existsSync(removed.filePath)) fs.unlinkSync(removed.filePath);
      } catch {
        // Ignore file unlink errors after index deletion
      }
    }
    return true;
  }
}
