import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { MediaBackend, RuntimePaths } from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import type { DouyinBrowserAdapter } from '../browser/douyin-session.js';

const execFileAsync = promisify(execFile);

const BACKEND_ENV_VAR: Record<Exclude<MediaBackend, 'local-whisper'>, string> = {
  'openai-compatible': 'DOUYIN_ASR_API_KEY',
  mimo: 'XIAOMI_API_KEY',
  minimax: 'MINIMAX_API_KEY',
};

const DEFAULT_ENDPOINTS: Record<Exclude<MediaBackend, 'local-whisper'>, { url: string; model: string }> = {
  'openai-compatible': { url: 'https://api.openai.com/v1/audio/transcriptions', model: 'whisper-1' },
  mimo: { url: 'https://api.xiaomimimo.com/v1/audio/transcriptions', model: 'mimo-audio' },
  minimax: { url: 'https://api.minimax.chat/v1/audio/transcriptions', model: 'speech-asr' },
};

function parseSimpleEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export class MediaService {
  private readonly paths: RuntimePaths;
  private readonly settingsStore: SettingsStore;

  constructor(paths: RuntimePaths, settingsStore: SettingsStore) {
    this.paths = paths;
    this.settingsStore = settingsStore;
  }

  private readEnvFile(): Record<string, string> {
    if (!fs.existsSync(this.paths.mediaEnvFile)) return {};
    try {
      return parseSimpleEnv(fs.readFileSync(this.paths.mediaEnvFile, 'utf8'));
    } catch {
      return {};
    }
  }

  private resolveKey(backend: Exclude<MediaBackend, 'local-whisper'>): { value: string; source: 'env' | 'file' | 'none' } {
    const envName = BACKEND_ENV_VAR[backend];
    const fromEnv = process.env[envName]?.trim();
    if (fromEnv) return { value: fromEnv, source: 'env' };
    const saved = this.readEnvFile()[envName]?.trim();
    if (saved) return { value: saved, source: 'file' };
    return { value: '', source: 'none' };
  }

  saveCredential(backend: Exclude<MediaBackend, 'local-whisper'>, apiKey: string): {
    backend: string;
    configured: boolean;
    message: string;
  } {
    const envName = BACKEND_ENV_VAR[backend];
    if (!envName) throw new Error(`不支持保存该音频后端密钥：${backend}`);
    const cleaned = apiKey.replace(/[\r\n]/g, '').trim();
    if (!cleaned || cleaned.length > 4096) {
      throw new Error('API Key 不能为空且不超过 4096 字符。');
    }

    const existing = this.readEnvFile();
    existing[envName] = cleaned;
    const serialized =
      Object.entries(existing)
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
        .join('\n') + '\n';

    fs.mkdirSync(path.dirname(this.paths.mediaEnvFile), { recursive: true });
    const tmp = `${this.paths.mediaEnvFile}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
    fs.writeFileSync(tmp, serialized, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.paths.mediaEnvFile);

    // Never echo secret back
    return {
      backend,
      configured: true,
      message: `${backend} 音频 API Key 已安全保存至本机凭据文件（不回显，也不会自动开启音频开关）。`,
    };
  }

  status(): {
    enabled: boolean;
    backend: MediaBackend;
    whisperModel: string;
    whisperCommand: string;
    customBaseUrl: string;
    customModel: string;
    credentials: Record<Exclude<MediaBackend, 'local-whisper'>, { configured: boolean; source: 'env' | 'file' | 'none' }>;
  } {
    const settings = this.settingsStore.get();
    const credStatus = (backend: Exclude<MediaBackend, 'local-whisper'>) => {
      const k = this.resolveKey(backend);
      return { configured: Boolean(k.value), source: k.source };
    };
    return {
      enabled: settings.switches.audioTranscribe,
      backend: settings.media.backend,
      whisperModel: settings.media.whisperModel,
      whisperCommand: settings.media.whisperCommand,
      customBaseUrl: settings.media.customBaseUrl,
      customModel: settings.media.customModel,
      credentials: {
        'openai-compatible': credStatus('openai-compatible'),
        mimo: credStatus('mimo'),
        minimax: credStatus('minimax'),
      },
    };
  }

  async listenAndTranscribe(
    browser: DouyinBrowserAdapter,
    options: { seconds?: number; signal?: AbortSignal } = {},
  ): Promise<{
    videoId: string | null;
    backend: MediaBackend;
    durationSec: number;
    transcript: string;
    hasSpeech: boolean;
    note: string;
  }> {
    this.settingsStore.assertFeatureEnabled('audioTranscribe', '视频音轨转写');
    this.settingsStore.assertFeatureEnabled('browserControl', '浏览器观察控制');

    const seconds = Math.max(1, Math.min(10, options.seconds ?? 6));
    const recorded = await browser.recordVideoAudio({ seconds, signal: options.signal });
    const audioBuffer = Buffer.from(recorded.audioBase64, 'base64');
    const mediaCfg = this.settingsStore.get().media;

    if (mediaCfg.backend === 'local-whisper') {
      const text = await this.transcribeLocalWhisper(audioBuffer, mediaCfg.whisperCommand, mediaCfg.whisperModel, options.signal);
      return {
        videoId: recorded.videoId,
        backend: 'local-whisper',
        durationSec: recorded.durationSec,
        transcript: text,
        hasSpeech: text.length > 0,
        note: text ? '已通过本机 Whisper 转写视频片段对白（仅限录取片段，不含整条音频）。' : '有效音轨片段中未识别到明确对白。',
      };
    }

    const key = this.resolveKey(mediaCfg.backend);
    if (!key.value) {
      throw new Error(`音频后端 ${mediaCfg.backend} 尚未配置 API Key，请先在「设置 → 抖音助手 → 音频与密钥」中保存。`);
    }

    const defaults = DEFAULT_ENDPOINTS[mediaCfg.backend];
    const endpoint = mediaCfg.backend === 'openai-compatible' && mediaCfg.customBaseUrl ? mediaCfg.customBaseUrl : defaults.url;
    const model = mediaCfg.backend === 'openai-compatible' && mediaCfg.customModel ? mediaCfg.customModel : defaults.model;

    const form = new FormData();
    form.append('file', new Blob([audioBuffer], { type: recorded.mimeType }), 'clip.webm');
    form.append('model', model);

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key.value}` },
      body: form,
      signal: options.signal ?? AbortSignal.timeout(45_000),
    });
    if (!res.ok) {
      throw new Error(`云端音频转写返回 HTTP ${res.status}，请核对后端地址与 API Key。`);
    }
    const body = (await res.json().catch(() => ({}))) as { text?: string; transcript?: string };
    const transcript = (body.text || body.transcript || '').trim();
    return {
      videoId: recorded.videoId,
      backend: mediaCfg.backend,
      durationSec: recorded.durationSec,
      transcript,
      hasSpeech: transcript.length > 0,
      note: transcript ? `已通过 ${mediaCfg.backend} 转写 ${seconds} 秒视频对白。` : '该片段未识别到人声对白。',
    };
  }

  private async transcribeLocalWhisper(
    audioBuffer: Buffer,
    command: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-douyin-audio-'));
    const audioFile = path.join(tempDir, 'clip.webm');
    try {
      fs.writeFileSync(audioFile, audioBuffer);
      await execFileAsync(
        command || 'whisper',
        [audioFile, '--model', model || 'base', '--output_format', 'txt', '--output_dir', tempDir, '--fp16', 'False'],
        { timeout: 120_000, signal },
      );
      const txtFile = path.join(tempDir, 'clip.txt');
      if (fs.existsSync(txtFile)) {
        return fs.readFileSync(txtFile, 'utf8').trim();
      }
      return '';
    } catch (err) {
      throw new Error(
        `本机 Whisper 转写失败（请确认已安装 whisper CLI 与 ffmpeg）：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}
