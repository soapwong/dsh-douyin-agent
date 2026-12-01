import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureRuntimeDirectories, resolveRuntimePaths } from '../src/config/paths.js';
import { SettingsStore, validateTimeWindow } from '../src/config/settings-store.js';
import { isWithinScheduleWindows, UsageLedger } from '../src/config/usage-ledger.js';
import {
  buildFallbackWorkId,
  extractDouyinWorkId,
  isValidDouyinWorkUrl,
  matchesWatchTopicScope,
  parseDouyinAwemeFeedPayload,
} from '../src/browser/douyin-helpers.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('SettingsStore, Schedule & Douyin Helpers', () => {
  it('persists switches/policies and enforces nested draft switches', () => {
    const tmp = makeTempDir('douyin-cfg-');
    try {
      const paths = resolveRuntimePaths(tmp);
      ensureRuntimeDirectories(paths);
      const store = new SettingsStore(paths.settingsFile);

      assert.equal(store.get().switches.autoWatch, false);
      assert.equal(store.get().switches.assistFillComment, false);
      assert.throws(() => store.assertFeatureEnabled('autoWatch', '自主刷抖音'), /已关闭/);

      const saved = store.update({
        switches: { autoWatch: true, draftStudio: false, silentWatch: true },
        watchScope: { mode: 'topic', topics: ['摄影', 'AI工具', '摄影'], excludeKeywords: ['广告'] },
        schedule: { windows: ['00:00-09:00', '22:00-01:00'], dailyMaxMinutes: null, dailyMaxRequests: 50 },
      });

      assert.deepEqual(saved.watchScope.topics, ['摄影', 'AI工具']);
      assert.equal(saved.schedule.dailyMaxMinutes, null);
      assert.throws(() => store.assertFeatureEnabled('draftComment', '评论草稿'), /草稿工坊/);

      const reloaded = new SettingsStore(paths.settingsFile).get();
      assert.equal(reloaded.switches.silentWatch, true);
      assert.equal(reloaded.schedule.dailyMaxRequests, 50);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('validates Douyin URLs, topic filters, time windows, and daily ledger quotas', () => {
    assert.equal(isValidDouyinWorkUrl('https://www.douyin.com/video/7412345678901234567'), true);
    assert.equal(isValidDouyinWorkUrl('https://evil.example/video/12345'), false);
    assert.equal(extractDouyinWorkId('https://www.douyin.com/video/7412345678901234567'), '7412345678901234567');

    const awemes = parseDouyinAwemeFeedPayload({
      aweme_list: [
        {
          aweme_id: '7455555555555555555',
          desc: '极简桌面改造分享 #效率',
          author: { nickname: '极客小王' },
          duration: 32500,
          statistics: { digg_count: 820, comment_count: 45, collect_count: 210 },
        },
      ],
    });
    assert.equal(awemes.length, 1);
    assert.equal(awemes[0]?.awemeId, '7455555555555555555');
    assert.equal(awemes[0]?.durationSec, 32.5);
    assert.ok(buildFallbackWorkId({ title: '测试视频', author: '作者', duration: 20 }).startsWith('dom_'));

    assert.equal(
      matchesWatchTopicScope(
        { title: 'AI 摄影后期调色技巧', author: '摄影师小陈', tags: ['摄影'] },
        { mode: 'topic', topics: ['摄影'], excludeKeywords: ['广告'] },
      ).matched,
      true,
    );
    assert.equal(
      matchesWatchTopicScope(
        { title: '摄影器材推广广告', author: '带货号', tags: [] },
        { mode: 'topic', topics: ['摄影'], excludeKeywords: ['广告'] },
      ).matched,
      false,
    );

    assert.equal(validateTimeWindow('23:00-02:00'), '23:00-02:00');
    assert.throws(() => validateTimeWindow('12:00-12:00'));

    const late = new Date('2026-12-01T15:30:00Z'); // 23:30 Asia/Shanghai
    assert.equal(isWithinScheduleWindows({ windows: ['22:00-02:00'], weekendAllDay: false }, late).allowed, true);
    assert.equal(isWithinScheduleWindows({ windows: ['09:00-22:00'], weekendAllDay: false }, late).allowed, false);

    const tmp = makeTempDir('douyin-ledger-');
    try {
      const paths = resolveRuntimePaths(tmp);
      ensureRuntimeDirectories(paths);
      const ledger = new UsageLedger(paths.ledgerFile);
      ledger.recordWatchedVideo(late);
      ledger.recordWatchedSeconds(610, late);
      ledger.recordModelUsage('workbuddy/wb-vision', { inputTokens: 150, outputTokens: 80 }, late);

      const quota = ledger.checkQuota({ dailyMaxMinutes: 10, dailyMaxRequests: 30, dailyMaxVideos: 30 }, late);
      assert.equal(quota.ok, false);
      assert.equal(ledger.today(late).totalTokens, 230);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
