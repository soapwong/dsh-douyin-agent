import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRuntimeDirectories, resolveRuntimePaths } from '../src/config/paths.js';
import { SettingsStore } from '../src/config/settings-store.js';
import { UsageLedger } from '../src/config/usage-ledger.js';
import { LlmBridge } from '../src/services/llm-bridge.js';
import { PersonaStore } from '../src/services/persona-store.js';
import { NotesStore } from '../src/services/notes-store.js';
import { DraftStore } from '../src/services/draft-store.js';
import { ReportService } from '../src/services/report-service.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('PersonaStore, NotesStore, DraftStore & ReportService', () => {
  it('enforces real evidence for interests, saves notes/drafts, and protects hand-edited reports', async () => {
    const tmp = makeTempDir('douyin-stores-');
    try {
      const paths = resolveRuntimePaths(tmp);
      ensureRuntimeDirectories(paths);
      const settingsStore = new SettingsStore(paths.settingsFile);
      const ledger = new UsageLedger(paths.ledgerFile);
      const llmBridge = new LlmBridge({
        getLlm: () => undefined,
        getAttachments: () => undefined,
        settingsStore,
        ledger,
      });
      const personaStore = new PersonaStore(paths);
      const notesStore = new NotesStore(paths);
      const draftStore = new DraftStore({ filePath: paths.draftsFile, settingsStore, llmBridge });
      const reportService = new ReportService({ paths, settingsStore, personaStore, notesStore, draftStore, ledger });

      // Must reject fabricated evidence IDs
      assert.throws(
        () => personaStore.recordInterest({ evidenceId: 'fake_id', topic: '摄影', signal: 'like', reflection: '猜测' }),
        /未找到对应的真实观看证据/,
      );

      const now = new Date('2026-12-01T05:00:00Z');
      const ev = personaStore.recordEvidence({
        videoId: '7412345678901234567',
        url: 'https://www.douyin.com/video/7412345678901234567',
        title: '街头光影构图三步法 #摄影',
        author: '镜头记录者',
        kind: 'video',
        tags: ['摄影', '构图'],
        watchedSeconds: 28,
        durationSeconds: 35,
        action: 'archived',
        summary: '拆解了三分法与前景虚化在傍晚街拍中的实操技巧。',
        source: 'recommend',
        now,
      });

      const interest = personaStore.recordInterest({
        evidenceId: ev.evidenceId,
        topic: '街拍摄影',
        signal: 'like',
        reflection: '完整观看 80%，案例清晰有实操价值。',
      });
      assert.equal(interest.score, 1);
      assert.equal(interest.signal, 'like');

      const note = notesStore.saveNote({
        videoId: ev.videoId,
        title: ev.title,
        author: ev.author,
        url: ev.url,
        kind: 'video',
        tags: ev.tags,
        summary: ev.summary,
        keyTakeaways: ['利用逆光轮廓突出主体', '前景虚化增强纵深'],
        watchedSeconds: 28,
        durationSeconds: 35,
        now,
      });
      assert.ok(fs.existsSync(note.filePath));
      assert.ok(notesStore.readMarkdown(note.id)?.markdown.includes('## 关键要点'));

      const draft = await draftStore.createDraft({
        kind: 'comment',
        video: { videoId: ev.videoId, title: ev.title, author: ev.author, url: ev.url, tags: ev.tags },
      });
      assert.equal(draft.status, 'pending');
      assert.ok(draft.selectedText.length > 0);

      const r1 = reportService.generate({ date: '2026-12-01' });
      assert.equal(r1.updated, true);
      assert.ok(r1.markdown.includes('街头光影构图三步法'));

      const r2 = reportService.generate({ date: '2026-12-01' });
      assert.equal(r2.updated, false);
      assert.equal(r2.conflict, false);

      fs.appendFileSync(r1.filePath, '\n\n## 我的个人复盘\n今天重点记下这个构图思路。\n', 'utf8');
      const r3 = reportService.generate({ date: '2026-12-01' });
      assert.equal(r3.conflict, true);
      assert.equal(r3.updated, false);

      const r4 = reportService.generate({ date: '2026-12-01', force: true });
      assert.equal(r4.conflict, false);
      assert.equal(r4.updated, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
