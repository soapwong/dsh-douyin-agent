import { randomUUID } from 'node:crypto';
import type { CapturedFrame, StoryboardManifest } from '../types.js';
import type { DouyinBrowserAdapter } from '../browser/douyin-session.js';
import type { SettingsStore } from '../config/settings-store.js';

interface CachedSample {
  sampleId: string;
  videoId: string | null;
  frames: CapturedFrame[];
  createdAtMs: number;
}

const SAMPLE_TTL_MS = 60_000;
const MAX_CACHED_SAMPLES = 24;

export class StoryboardService {
  private readonly settingsStore: SettingsStore;
  private readonly cache = new Map<string, CachedSample>();

  constructor(settingsStore: SettingsStore) {
    this.settingsStore = settingsStore;
  }

  private prune(nowMs: number = Date.now()): void {
    for (const [key, entry] of this.cache.entries()) {
      if (nowMs - entry.createdAtMs > SAMPLE_TTL_MS) {
        this.cache.delete(key);
      }
    }
    while (this.cache.size > MAX_CACHED_SAMPLES) {
      const oldest = this.cache.keys().next().value;
      if (oldest) this.cache.delete(oldest);
      else break;
    }
  }

  async packFrames(
    browser: DouyinBrowserAdapter,
    frames: CapturedFrame[],
    signal?: AbortSignal,
  ): Promise<{ frames: CapturedFrame[]; manifest: StoryboardManifest; summary: string }> {
    this.prune();
    if (!this.settingsStore.get().switches.storyboardGrid || frames.length < 2) {
      return {
        frames,
        manifest: {
          status: 'original',
          inputImages: frames.length,
          outputImages: frames.length,
          reason: frames.length < 2 ? 'single-or-empty' : 'storyboard-disabled',
        },
        summary: '',
      };
    }

    const videoId = frames[0]?.videoId ?? null;
    const sameVideo = frames.every((f) => f.videoId === videoId);
    if (!sameVideo) {
      return {
        frames,
        manifest: { status: 'original', inputImages: frames.length, outputImages: frames.length, reason: 'mixed-videos' },
        summary: '',
      };
    }

    const composed = await browser.composeStoryboard(frames, signal).catch(() => null);
    if (!composed) {
      return {
        frames,
        manifest: { status: 'original', inputImages: frames.length, outputImages: frames.length, reason: 'compose-fallback' },
        summary: '',
      };
    }

    const sampleId = randomUUID();
    this.cache.set(sampleId, {
      sampleId,
      videoId,
      frames: structuredClone(frames),
      createdAtMs: Date.now(),
    });
    this.prune();

    const cells = frames.map((f, idx) => ({
      cell: idx + 1,
      label: f.label || `第 ${idx + 1} 帧`,
      videoId: f.videoId ?? null,
      playbackTimeSec: f.playbackTimeSec ?? null,
    }));

    const manifest: StoryboardManifest = {
      status: 'storyboard',
      sampleId,
      videoId,
      inputImages: frames.length,
      outputImages: 1,
      cols: composed.cols,
      rows: composed.rows,
      cells,
    };

    const cellDesc = cells
      .map((c) => `[${c.cell}]${c.playbackTimeSec !== null ? ` ${c.playbackTimeSec}s` : ''}`)
      .join('、');

    return {
      frames: [composed.frame],
      manifest,
      summary: `已将 ${frames.length} 帧真实画面合并为 1 张分镜网格（${cellDesc}），如需看清某格小字可调用 douyin_video_zoom(sampleId="${sampleId}", cell=格号, videoId="${videoId || ''}")。`,
    };
  }

  zoom(options: {
    sampleId: string;
    cell: number;
    videoId: string;
    activeVideoId: string | null;
  }): { frame: CapturedFrame; cell: number; totalCells: number; videoId: string } {
    this.prune();
    const entry = this.cache.get(options.sampleId);
    if (!entry) {
      throw new Error('该分镜采样已过期（仅保留最近 60 秒）或不存在，请重新调用 douyin_observe。');
    }
    if (!entry.videoId || entry.videoId !== options.videoId) {
      throw new Error('分镜采样与传入的 videoId 不匹配，已拒绝放大读取。');
    }
    if (options.activeVideoId && options.activeVideoId !== options.videoId) {
      throw new Error('当前浏览器已切换到其他作品，不能再放大上一条作品的分镜。');
    }
    const frame = entry.frames[options.cell - 1];
    if (!frame) {
      throw new Error(`分镜格号 ${options.cell} 超出范围（共 ${entry.frames.length} 格）。`);
    }
    return {
      frame: structuredClone(frame),
      cell: options.cell,
      totalCells: entry.frames.length,
      videoId: entry.videoId,
    };
  }

  clear(): void {
    this.cache.clear();
  }
}
