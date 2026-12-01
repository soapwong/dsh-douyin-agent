import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { MemoryItem } from '../types.js';
import { writeFileAtomic } from '../config/paths.js';

interface MemoryFileSchema {
  items: MemoryItem[];
}

const SECRET_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gho_[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{16,}|(?:api[-_]?key|secret|password|cookie|token)\s*[:=]\s*\S{8,})/i;

export class MemoryStore {
  private readonly filePath: string;
  private items: MemoryItem[];

  constructor(filePath: string) {
    this.filePath = filePath;
    this.items = this.load();
  }

  private load(): MemoryItem[] {
    if (!fs.existsSync(this.filePath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<MemoryFileSchema>;
      return Array.isArray(parsed.items) ? parsed.items : [];
    } catch {
      return [];
    }
  }

  private save(): void {
    if (this.items.length > 1000) this.items = this.items.slice(-1000);
    writeFileAtomic(this.filePath, JSON.stringify({ items: this.items }, null, 2));
  }

  remember(content: string, kind = 'general'): MemoryItem {
    const cleaned = content.replace(/\r\n/g, '\n').trim().slice(0, 4000);
    if (!cleaned) throw new Error('记忆内容不能为空。');
    if (SECRET_PATTERN.test(cleaned)) {
      throw new Error('拒绝将疑似 API Key、密码或凭据写入本地记忆库。');
    }
    const cleanKind = kind.trim().slice(0, 40) || 'general';

    const existing = this.items.find((i) => i.content === cleaned && i.kind === cleanKind);
    if (existing) return structuredClone(existing);

    const item: MemoryItem = {
      id: `mem_${randomUUID().slice(0, 12)}`,
      content: cleaned,
      kind: cleanKind,
      createdAt: new Date().toISOString(),
    };
    this.items.push(item);
    this.save();
    return structuredClone(item);
  }

  recall(query?: string, limit = 10): MemoryItem[] {
    const cap = Math.max(1, Math.min(20, limit));
    const q = query?.trim().toLowerCase() || '';
    if (!q) {
      return this.items.slice(-cap).reverse().map((i) => structuredClone(i));
    }

    const terms = q.split(/\s+/).filter(Boolean);
    const scored = this.items
      .map((item) => {
        const hay = `${item.kind} ${item.content}`.toLowerCase();
        let score = 0;
        if (hay.includes(q)) score += 5;
        for (const t of terms) {
          if (hay.includes(t)) score += 2;
        }
        return { item, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || b.item.createdAt.localeCompare(a.item.createdAt));

    return scored.slice(0, cap).map((s) => structuredClone(s.item));
  }

  delete(id: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.id !== id);
    if (this.items.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  count(): number {
    return this.items.length;
  }
}
