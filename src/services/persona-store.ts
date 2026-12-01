import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type {
  InterestProfileItem,
  InterestSignal,
  PersonaSnapshot,
  RuntimePaths,
  WatchEvidenceRecord,
} from '../types.js';
import { shanghaiDateString, writeFileAtomic } from '../config/paths.js';

const DEFAULT_ROLE_CARD = `# 我的抖音观察人格卡

## 视角与品味
- 保持真实好奇心，偏爱信息密度高、画面有质感、有真实生活洞察或专业干货的短视频。
- 遇到标题党、低质搬运或强行营销广告会迅速划走，不浪费观看额度。

## 表达习惯
- 语气自然真诚，简明扼要，有自己的判断，不使用千篇一律的模板套话。
- 看到主题不代表喜欢，只依据真实观看时长、停留比例与画面细节形成兴趣偏好。
`;

interface InterestsFileSchema {
  interests: InterestProfileItem[];
  evidence: WatchEvidenceRecord[];
}

export class PersonaStore {
  private readonly paths: RuntimePaths;
  private data: InterestsFileSchema;

  constructor(paths: RuntimePaths) {
    this.paths = paths;
    this.ensureRoleCard();
    this.data = this.loadData();
  }

  private ensureRoleCard(): void {
    if (!fs.existsSync(this.paths.roleCardFile)) {
      writeFileAtomic(this.paths.roleCardFile, DEFAULT_ROLE_CARD);
    }
  }

  private loadData(): InterestsFileSchema {
    if (!fs.existsSync(this.paths.interestsFile)) {
      return { interests: [], evidence: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.paths.interestsFile, 'utf8')) as Partial<InterestsFileSchema>;
      return {
        interests: Array.isArray(parsed.interests) ? parsed.interests : [],
        evidence: Array.isArray(parsed.evidence) ? parsed.evidence : [],
      };
    } catch {
      return { interests: [], evidence: [] };
    }
  }

  private saveData(): void {
    if (this.data.evidence.length > 1500) {
      this.data.evidence = this.data.evidence.slice(-1500);
    }
    writeFileAtomic(this.paths.interestsFile, JSON.stringify(this.data, null, 2));
  }

  readRoleCard(): string {
    this.ensureRoleCard();
    return fs.readFileSync(this.paths.roleCardFile, 'utf8');
  }

  saveRoleCard(markdown: string): string {
    const cleaned = markdown.replace(/\r\n/g, '\n').trim().slice(0, 12_000);
    const content = cleaned ? `${cleaned}\n` : DEFAULT_ROLE_CARD;
    writeFileAtomic(this.paths.roleCardFile, content);
    return content;
  }

  hasWatchedToday(videoId: string, date: string = shanghaiDateString()): boolean {
    return this.data.evidence.some((e) => e.videoId === videoId && e.date === date);
  }

  recordEvidence(input: {
    videoId: string;
    url: string;
    title: string;
    author: string;
    kind: 'video' | 'image-post';
    tags?: string[];
    watchedSeconds: number;
    durationSeconds: number | null;
    action: 'watched' | 'skipped' | 'archived';
    summary: string;
    source: string;
    archivedNoteId?: string;
    generatedDraftIds?: string[];
    now?: Date;
  }): WatchEvidenceRecord {
    const now = input.now ?? new Date();
    const date = shanghaiDateString(now);
    const ratio =
      input.durationSeconds && input.durationSeconds > 0
        ? Math.min(1, Number((input.watchedSeconds / input.durationSeconds).toFixed(2)))
        : null;

    const record: WatchEvidenceRecord = {
      evidenceId: `ev_${randomUUID().slice(0, 12)}`,
      videoId: input.videoId,
      url: input.url,
      title: input.title || '(无标题作品)',
      author: input.author || '未知作者',
      kind: input.kind,
      tags: [...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))],
      watchedSeconds: Math.max(0, Number(input.watchedSeconds.toFixed(1))),
      durationSeconds: input.durationSeconds,
      watchRatio: ratio,
      action: input.action,
      summary: input.summary.trim().slice(0, 400),
      observedAt: now.toISOString(),
      date,
      source: input.source,
      archivedNoteId: input.archivedNoteId,
      generatedDraftIds: input.generatedDraftIds ?? [],
    };

    this.data.evidence.push(record);
    this.saveData();
    return structuredClone(record);
  }

  recordInterest(input: {
    evidenceId: string;
    topic: string;
    signal: InterestSignal;
    reflection: string;
  }): InterestProfileItem {
    const evidence = this.data.evidence.find((e) => e.evidenceId === input.evidenceId);
    if (!evidence) {
      throw new Error(`未找到对应的真实观看证据：${input.evidenceId}。兴趣更新必须基于实际观看记录。`);
    }
    const topic = input.topic.trim().slice(0, 60);
    if (!topic) throw new Error('兴趣主题不能为空。');
    const reflection = input.reflection.trim().slice(0, 500);
    if (!reflection) throw new Error('兴趣更新需要填写简短观察依据。');

    const delta = input.signal === 'like' ? 1 : input.signal === 'dislike' ? -1 : 0;
    const idx = this.data.interests.findIndex((i) => i.topic.toLowerCase() === topic.toLowerCase());
    const nowIso = new Date().toISOString();

    if (idx >= 0) {
      const existing = this.data.interests[idx]!;
      const nextScore = Math.max(-10, Math.min(10, existing.score + delta));
      const updated: InterestProfileItem = {
        ...existing,
        score: nextScore,
        signal: nextScore > 0 ? 'like' : nextScore < 0 ? 'dislike' : 'neutral',
        evidenceCount: existing.evidenceCount + 1,
        lastReflection: reflection,
        lastEvidenceId: input.evidenceId,
        updatedAt: nowIso,
      };
      this.data.interests[idx] = updated;
      this.saveData();
      return structuredClone(updated);
    }

    const created: InterestProfileItem = {
      topic,
      signal: input.signal,
      score: delta,
      evidenceCount: 1,
      lastReflection: reflection,
      lastEvidenceId: input.evidenceId,
      updatedAt: nowIso,
    };
    this.data.interests.push(created);
    this.saveData();
    return structuredClone(created);
  }

  listEvidenceByDate(date: string): WatchEvidenceRecord[] {
    return this.data.evidence
      .filter((e) => e.date === date)
      .map((e) => structuredClone(e));
  }

  snapshot(recentLimit = 25): PersonaSnapshot {
    const sortedInterests = [...this.data.interests].sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
    return {
      roleCardMarkdown: this.readRoleCard(),
      roleCardPath: this.paths.roleCardFile,
      interests: structuredClone(sortedInterests),
      recentEvidence: this.data.evidence.slice(-recentLimit).reverse().map((e) => structuredClone(e)),
    };
  }

  buildPromptContext(): string {
    const snap = this.snapshot(6);
    const likes = snap.interests.filter((i) => i.signal === 'like').slice(0, 8);
    const dislikes = snap.interests.filter((i) => i.signal === 'dislike').slice(0, 6);
    return [
      '【人格卡】',
      snap.roleCardMarkdown.slice(0, 1800),
      likes.length > 0 ? `【已验证喜欢的方向】${likes.map((i) => `${i.topic}(分${i.score})`).join('、')}` : '',
      dislikes.length > 0 ? `【已验证不感兴趣的方向】${dislikes.map((i) => `${i.topic}(分${i.score})`).join('、')}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }
}
