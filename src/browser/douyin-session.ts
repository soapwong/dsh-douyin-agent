import { chromium, type BrowserContext, type Page } from 'playwright-core';
import type {
  CapturedFrame,
  DouyinComment,
  DouyinPageState,
  DouyinSearchCard,
  GateStatus,
  RuntimePaths,
} from '../types.js';
import type { SettingsStore } from '../config/settings-store.js';
import { detectBrowserExecutable } from './browser-finder.js';
import {
  buildDouyinSearchUrl,
  canonicalDouyinVideoUrl,
  DOUYIN_RECOMMEND_URL,
  extractHashtags,
  isValidDouyinWorkUrl,
} from './douyin-helpers.js';

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('操作已取消。'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('操作已取消。'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface DouyinBrowserAdapter {
  isOpen(): boolean;
  openBrowser(signal?: AbortSignal): Promise<{ opened: boolean; state: DouyinPageState; message: string }>;
  getState(signal?: AbortSignal): Promise<DouyinPageState>;
  search(options: { query: string; limit?: number; signal?: AbortSignal }): Promise<{
    query: string;
    state: DouyinPageState;
    results: DouyinSearchCard[];
  }>;
  openVideo(options: { index?: number; url?: string; signal?: AbortSignal }): Promise<{
    state: DouyinPageState;
  }>;
  nextVideo(signal?: AbortSignal): Promise<{
    changed: boolean;
    previousId: string | null;
    currentId: string | null;
    state: DouyinPageState;
  }>;
  previousVideo(signal?: AbortSignal): Promise<{
    changed: boolean;
    previousId: string | null;
    currentId: string | null;
    state: DouyinPageState;
  }>;
  play(signal?: AbortSignal): Promise<{ state: DouyinPageState }>;
  pause(signal?: AbortSignal): Promise<{ state: DouyinPageState }>;
  observe(options?: { seconds?: number; maxFrames?: number; signal?: AbortSignal }): Promise<{
    state: DouyinPageState;
    frames: CapturedFrame[];
    watchedSeconds: number;
    playbackProgressed: boolean;
    observationSummary: string;
  }>;
  captureScreenshot(signal?: AbortSignal): Promise<{
    state: DouyinPageState;
    frames: CapturedFrame[];
  }>;
  readComments(options?: { maxCount?: number; signal?: AbortSignal }): Promise<{
    videoId: string | null;
    gate: GateStatus;
    comments: DouyinComment[];
  }>;
  assistFillComment(options: { text: string; signal?: AbortSignal }): Promise<{
    filled: boolean;
    submitted: false;
    gate: GateStatus;
    message: string;
  }>;
  applySilentMode(silent: boolean, signal?: AbortSignal): Promise<{ applied: boolean; silent: boolean }>;
  getLastState(): DouyinPageState | null;
  getLastComments(): DouyinComment[];
  close(): Promise<void>;
}

export class DouyinSession implements DouyinBrowserAdapter {
  private readonly paths: RuntimePaths;
  private readonly settingsStore: SettingsStore;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private actionChain: Promise<void> = Promise.resolve();
  private cachedSearchResults: DouyinSearchCard[] = [];
  private lastState: DouyinPageState | null = null;
  private lastComments: DouyinComment[] = [];

  constructor(paths: RuntimePaths, settingsStore: SettingsStore) {
    this.paths = paths;
    this.settingsStore = settingsStore;
  }

  isOpen(): boolean {
    return Boolean(this.context && this.page && !this.page.isClosed());
  }

  getLastState(): DouyinPageState | null {
    return this.lastState ? structuredClone(this.lastState) : null;
  }

  getLastComments(): DouyinComment[] {
    return structuredClone(this.lastComments);
  }

  private async withLock<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const prev = this.actionChain;
    let release!: () => void;
    this.actionChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      signal?.throwIfAborted();
      return await task();
    } finally {
      release();
    }
  }

  private async ensurePage(signal?: AbortSignal): Promise<Page> {
    signal?.throwIfAborted();
    if (this.context && this.page && !this.page.isClosed()) {
      return this.page;
    }

    const settings = this.settingsStore.get();
    const detected = detectBrowserExecutable(settings.browser.executablePath);
    if (!detected) {
      throw new Error(
        '未找到 Microsoft Edge 或 Google Chrome 浏览器。请先安装 Edge/Chrome，或在「设置 → 抖音助手 → 模型与风格」指定浏览器路径。',
      );
    }

    const args = ['--disable-infobars'];
    if (settings.switches.silentWatch) {
      args.push('--mute-audio');
    }

    this.context = await chromium.launchPersistentContext(this.paths.browserProfileDir, {
      executablePath: detected.executablePath,
      headless: false,
      viewport: {
        width: settings.browser.viewportWidth,
        height: settings.browser.viewportHeight,
      },
      args,
    });

    this.context.on('close', () => {
      this.context = null;
      this.page = null;
    });

    const pages = this.context.pages();
    this.page = pages[0] ?? (await this.context.newPage());
    return this.page;
  }

  private async syncMuteOnPage(page: Page, silent: boolean): Promise<void> {
    await page
      .evaluate((mute) => {
        for (const v of document.querySelectorAll('video')) {
          v.muted = mute;
        }
      }, silent)
      .catch(() => {});
  }

  private async inspectPage(page: Page): Promise<DouyinPageState> {
    const raw = await page.evaluate(() => {
      const origin = location.origin;
      const directLive = origin === 'https://live.douyin.com' && /^\/\d{4,30}\/?$/.test(location.pathname);
      if (origin !== 'https://www.douyin.com' && !directLive) {
        return {
          url: location.href,
          pageTitle: document.title,
          pageKind: 'unknown' as const,
          video: null,
          imagePost: null,
          liveRoomId: null,
          searchResults: [],
          gate: { loginRequired: false, verificationRequired: false, privateChatVisible: false },
          unsupportedPage: true,
        };
      }

      const visible = (el: Element | null): boolean => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return (
          r.width > 0 &&
          r.height > 0 &&
          r.bottom > 0 &&
          r.right > 0 &&
          r.top < innerHeight &&
          r.left < innerWidth &&
          s.display !== 'none' &&
          s.visibility !== 'hidden'
        );
      };

      const videoVisible = (el: Element): boolean => {
        if (!visible(el)) return false;
        for (let node: Element | null = el; node; node = node.parentElement) {
          if (Number(getComputedStyle(node).opacity) === 0) return false;
        }
        return true;
      };

      const clean = (val: string | null | undefined): string => (val ?? '').replace(/\s+/g, ' ').trim();
      const workId = (href: string): string | null => {
        try {
          const u = new URL(href, location.href);
          return (
            /\/(?:video|note)\/(\d+)/.exec(u.pathname)?.[1] ||
            u.searchParams.get('modal_id') ||
            u.searchParams.get('aweme_id')
          );
        } catch {
          return null;
        }
      };

      const privateSelector = '[data-e2e="im-dialog"],[data-e2e="conversation-item"]';
      const privateChatVisible = [...document.querySelectorAll('[data-e2e="im-dialog"]')].some(visible);

      const visibleLeafText = [...document.querySelectorAll('body *')]
        .filter((e) => e.childElementCount === 0 && visible(e) && !e.closest(privateSelector))
        .map((e) => clean((e as HTMLElement).innerText || e.textContent))
        .filter(Boolean)
        .join('\n')
        .slice(-7000);

      const loginRequired = /扫码登录|验证码登录|登录后即可|手机扫码登录/.test(visibleLeafText);
      const verificationRequired =
        [...document.querySelectorAll('#captcha_container,[id^="captcha_container"],[data-e2e="captcha-container"]')].some(
          visible,
        ) || /请完成下方验证|请完成验证|安全验证|拖动滑块/.test(visibleLeafText);

      const videos = [...document.querySelectorAll('video')]
        .filter((v) => videoVisible(v) && !v.closest(privateSelector))
        .map((element) => {
          const r = element.getBoundingClientRect();
          const area =
            Math.max(0, Math.min(innerWidth, r.right) - Math.max(0, r.left)) *
            Math.max(0, Math.min(innerHeight, r.bottom) - Math.max(0, r.top));
          return { element, area };
        })
        .sort((a, b) => b.area - a.area);

      const activeVideoEl = videos[0]?.element ?? null;
      let activeContainer: Element | null = null;
      let video: {
        id: string | null;
        url: string | null;
        title: string | null;
        author: string | null;
        authorUrl: string | null;
        time: number;
        duration: number | null;
        paused: boolean;
        muted: boolean;
        ended: boolean;
        readyState: number;
        width: number;
        height: number;
        likesText: string;
        commentsText: string;
        collectsText: string;
      } | null = null;

      if (activeVideoEl) {
        activeContainer = activeVideoEl.closest('[data-e2e="feed-active-video"],[data-e2e="video-detail"]');
        if (!activeContainer) {
          let p = activeVideoEl.parentElement;
          for (let i = 0; p?.parentElement && i < 8; i++) {
            if (p.querySelector('[data-e2e="video-desc"],[class*="video-info-detail"]')) {
              activeContainer = p;
              break;
            }
            p = p.parentElement;
          }
        }
        const playerClass = activeVideoEl.closest('[data-e2e="player-container"]')?.className ?? '';
        const activeClass = activeContainer?.className ?? '';
        const playerId = /(?:^|\s)video_(\d+)(?:\s|$)/.exec(playerClass)?.[1] ?? null;
        const containerId = /(?:^|\s)video_(\d+)(?:\s|$)/.exec(activeClass)?.[1] ?? null;
        const links = [...(activeContainer?.querySelectorAll<HTMLAnchorElement>('a[href]') ?? [])].filter(
          (a) => visible(a) && !a.closest(privateSelector),
        );
        const id =
          playerId ||
          containerId ||
          links.map((a) => workId(a.href)).find(Boolean) ||
          workId(location.href) ||
          null;

        const titleEl = activeContainer?.querySelector(
          '[data-e2e="video-desc"],[data-e2e="video-title"],[data-e2e="detail-video-info"],[class*="video-info-detail"]',
        );
        const authorLink = links.find((a) => /\/user\//.test(a.href));
        const authorSpan = [...(activeContainer?.querySelectorAll('span,div') ?? [])].find(
          (e) => e.childElementCount === 0 && /^@/.test(clean(e.textContent)) && visible(e),
        );
        const authorRaw = clean(authorLink?.textContent || authorSpan?.textContent || '').replace(/^@\s*/, '');

        const likesText = clean(
          activeContainer?.querySelector('[data-e2e="video-player-digg"],[data-e2e="feed-digg-icon"]')?.textContent,
        );
        const commentsText = clean(
          activeContainer?.querySelector('[data-e2e="feed-comment-icon"],[data-e2e="video-player-comment"]')?.textContent,
        );
        const collectsText = clean(
          activeContainer?.querySelector('[data-e2e="video-player-collect"],[data-e2e="feed-collect-icon"]')?.textContent,
        );

        video = {
          id,
          url: id ? `https://www.douyin.com/video/${id}` : null,
          title: clean(titleEl?.textContent).slice(0, 1000) || null,
          author: authorRaw || null,
          authorUrl: authorLink?.href || null,
          time: Number.isFinite(activeVideoEl.currentTime) ? activeVideoEl.currentTime : 0,
          duration: Number.isFinite(activeVideoEl.duration) ? activeVideoEl.duration : null,
          paused: activeVideoEl.paused,
          muted: activeVideoEl.muted,
          ended: activeVideoEl.ended,
          readyState: activeVideoEl.readyState,
          width: activeVideoEl.videoWidth,
          height: activeVideoEl.videoHeight,
          likesText,
          commentsText,
          collectsText,
        };
      }

      // Check image post / note carousel when no primary video
      let imagePost: {
        id: string;
        url: string;
        title: string | null;
        author: string | null;
        slideIndex: number | null;
        slideTotal: number | null;
      } | null = null;

      const noteContainer =
        activeContainer ||
        [...document.querySelectorAll('[data-e2e="feed-active-video"],[data-e2e="note-detail"],[data-e2e="image-detail"]')].find(
          (el) => visible(el) && !el.closest(privateSelector),
        ) ||
        null;

      if (!video && noteContainer && !loginRequired && !verificationRequired) {
        const isImageMarker =
          noteContainer.matches('[data-e2e="note-detail"],[data-e2e="image-detail"]') ||
          location.pathname.startsWith('/note/') ||
          Boolean(noteContainer.querySelector('.dySwiperSlide,[data-e2e="photo-image"],[data-e2e="note-image"]'));
        if (isImageMarker) {
          const id =
            /(?:^|\s)video_(\d{10,30})(?:\s|$)/.exec(noteContainer.className || '')?.[1] ||
            noteContainer.getAttribute('data-aweme-id') ||
            workId(location.href);
          if (id) {
            const titleEl = noteContainer.querySelector('[data-e2e="video-desc"],[data-e2e="video-title"]');
            const authorEl = noteContainer.querySelector('a[href*="/user/"]');
            const cur = Number(noteContainer.querySelector('.swiper-pagination-current,[data-e2e="image-current"]')?.textContent);
            const tot = Number(noteContainer.querySelector('.swiper-pagination-total,[data-e2e="image-total"]')?.textContent);
            imagePost = {
              id,
              url: `https://www.douyin.com/note/${id}`,
              title: clean(titleEl?.textContent).slice(0, 1000) || null,
              author: clean(authorEl?.textContent).replace(/^@\s*/, '') || null,
              slideIndex: Number.isSafeInteger(cur) && cur > 0 ? cur : null,
              slideTotal: Number.isSafeInteger(tot) && tot > 0 ? tot : null,
            };
          }
        }
      }

      // Check live room or live preview
      let liveRoomId: string | null = null;
      if (directLive) {
        liveRoomId = /^\/(\d{4,30})/.exec(location.pathname)?.[1] ?? null;
      } else if (!video?.id && !imagePost && noteContainer) {
        const liveLink = [...noteContainer.querySelectorAll<HTMLAnchorElement>('a[href*="live.douyin.com/"]')].find(visible);
        if (liveLink) {
          liveRoomId = /live\.douyin\.com\/(\d{4,30})/.exec(liveLink.href)?.[1] ?? null;
        } else if (noteContainer.matches('[data-e2e="feed-live-card"],[data-e2e="feed-live"]')) {
          liveRoomId = noteContainer.getAttribute('data-room-id') || noteContainer.getAttribute('data-live-room-id') || 'live';
        }
      }

      // Search results extraction when on /search/
      const searchResults: Array<{
        index: number;
        videoId: string | null;
        url: string | null;
        title: string;
        author: string;
        likesText: string;
      }> = [];

      if (location.pathname.startsWith('/search/')) {
        const nodes = [
          ...document.querySelectorAll(
            '.search-result-card,[data-e2e="search-card"],[data-e2e="search-result"],a[href*="/video/"],a[href*="modal_id="]',
          ),
        ].filter(visible);
        const used = new Set<string>();
        for (const node of nodes) {
          const anchor = (node.matches('a') ? node : node.querySelector('a[href*="/video/"],a[href*="modal_id="]')) as HTMLAnchorElement | null;
          const card = node.closest('.search-result-card,[data-e2e="search-card"],[data-e2e="search-result"]') || node;
          const id =
            (anchor?.href ? workId(anchor.href) : null) ||
            card.getAttribute('data-aweme-id') ||
            /waterfall_item_(\d+)/.exec(card.closest('[id^="waterfall_item_"]')?.id ?? '')?.[1] ||
            null;
          const title =
            clean(card.querySelector('[data-e2e="video-desc"],[data-e2e="video-title"]')?.textContent) ||
            clean(card.textContent).slice(0, 140);
          const dedupe = id || title;
          if (!title || used.has(dedupe)) continue;
          used.add(dedupe);
          const author =
            clean(card.querySelector('a[href*="/user/"]')?.textContent).replace(/^@\s*/, '') ||
            /@([^\n·]+)/.exec((card as HTMLElement).innerText || '')?.[1]?.trim() ||
            '未知作者';
          const likesText = clean(card.querySelector('[data-e2e="video-player-digg"],[class*="like"]')?.textContent);
          searchResults.push({
            index: searchResults.length,
            videoId: id,
            url: id ? `https://www.douyin.com/video/${id}` : null,
            title: title.slice(0, 300),
            author,
            likesText,
          });
          if (searchResults.length >= 20) break;
        }
      }

      const pageKind = directLive
        ? ('live-room' as const)
        : liveRoomId
          ? ('live-preview' as const)
          : imagePost
            ? ('image-post' as const)
            : video?.id
              ? ('video' as const)
              : location.pathname.startsWith('/search/')
                ? ('search' as const)
                : ('unknown' as const);

      return {
        url: location.href,
        pageTitle: document.title,
        pageKind,
        video,
        imagePost,
        liveRoomId,
        searchResults,
        gate: {
          loginRequired,
          verificationRequired,
          privateChatVisible,
          message: verificationRequired
            ? '抖音出现安全验证/滑块，请在专用浏览器窗口手动完成后重试。'
            : loginRequired
              ? '抖音需要登录，请在专用浏览器窗口手动扫码或登录后重试。'
              : privateChatVisible
                ? '检测到私信面板处于打开状态，为保护隐私未采集画面。'
                : undefined,
        },
        unsupportedPage: false,
      };
    });

    const state: DouyinPageState = {
      browserOpen: true,
      url: raw.url,
      pageTitle: raw.pageTitle,
      pageKind: raw.pageKind,
      video: raw.video
        ? {
            ...raw.video,
            tags: extractHashtags(raw.video.title),
          }
        : null,
      imagePost: raw.imagePost,
      liveRoomId: raw.liveRoomId,
      searchResults: raw.searchResults,
      gate: raw.gate,
      unsupportedPage: raw.unsupportedPage,
      observedAt: new Date().toISOString(),
    };

    if (state.searchResults.length > 0) {
      this.cachedSearchResults = state.searchResults;
    }
    this.lastState = state;
    return structuredClone(state);
  }

  async openBrowser(signal?: AbortSignal) {
    return this.withLock(async () => {
      const page = await this.ensurePage(signal);
      const url = page.url();
      if (!url || url === 'about:blank' || !url.includes('douyin.com')) {
        await page.goto(DOUYIN_RECOMMEND_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await sleep(1600, signal);
      }
      if (this.settingsStore.get().switches.silentWatch) {
        await this.syncMuteOnPage(page, true);
      }
      await page.bringToFront().catch(() => {});
      const state = await this.inspectPage(page);
      return {
        opened: true,
        state,
        message:
          state.gate.loginRequired || state.gate.verificationRequired
            ? state.gate.message || '已打开抖音专用窗口，请先完成登录或验证。'
            : '已打开抖音专用持久化窗口，未自动启动刷视频轮次。',
      };
    }, signal);
  }

  async getState(signal?: AbortSignal): Promise<DouyinPageState> {
    return this.withLock(async () => {
      if (!this.isOpen() || !this.page) {
        return {
          browserOpen: false,
          url: '',
          pageTitle: '',
          pageKind: 'unknown',
          video: null,
          imagePost: null,
          liveRoomId: null,
          searchResults: this.cachedSearchResults,
          gate: { loginRequired: false, verificationRequired: false, privateChatVisible: false },
          unsupportedPage: false,
          observedAt: new Date().toISOString(),
        };
      }
      return this.inspectPage(this.page);
    }, signal);
  }

  async search(options: { query: string; limit?: number; signal?: AbortSignal }) {
    const limit = Math.max(1, Math.min(20, options.limit ?? 15));
    return this.withLock(async () => {
      const page = await this.ensurePage(options.signal);
      await page.goto(buildDouyinSearchUrl(options.query), { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await sleep(2200, options.signal);
      const state = await this.inspectPage(page);
      const results = state.searchResults.slice(0, limit);
      this.cachedSearchResults = results;
      return { query: options.query, state, results };
    }, options.signal);
  }

  async openVideo(options: { index?: number; url?: string; signal?: AbortSignal }) {
    return this.withLock(async () => {
      const page = await this.ensurePage(options.signal);
      let targetUrl = options.url?.trim();
      if (options.index !== undefined) {
        const card = this.cachedSearchResults[options.index];
        if (!card?.url) {
          throw new Error(`索引 ${options.index} 在最近一次搜索结果中不可用或缺少有效视频链接。`);
        }
        targetUrl = card.url;
      }
      if (!targetUrl || !isValidDouyinWorkUrl(targetUrl)) {
        throw new Error('请提供有效的抖音公开作品链接（https://www.douyin.com/video/作品ID）。');
      }
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await sleep(1800, options.signal);
      if (this.settingsStore.get().switches.silentWatch) {
        await this.syncMuteOnPage(page, true);
      }
      const state = await this.inspectPage(page);
      return { state };
    }, options.signal);
  }

  private async switchVideo(direction: 'next' | 'prev', signal?: AbortSignal) {
    return this.withLock(async () => {
      const page = await this.ensurePage(signal);
      const before = await this.inspectPage(page);
      const beforeId = before.video?.id ?? before.imagePost?.id ?? before.liveRoomId ?? null;

      if (before.gate.loginRequired || before.gate.verificationRequired) {
        return { changed: false, previousId: beforeId, currentId: beforeId, state: before };
      }

      const arrowSel = `[data-e2e="video-switch-${direction}-arrow"]`;
      const arrow = page.locator(arrowSel).first();
      if ((await arrow.count()) > 0 && (await arrow.isVisible().catch(() => false))) {
        await arrow.click({ timeout: 3_000 }).catch(() => {});
      } else {
        await page.keyboard.press(direction === 'next' ? 'ArrowDown' : 'ArrowUp');
      }

      await sleep(1200, signal);
      if (this.settingsStore.get().switches.silentWatch) {
        await this.syncMuteOnPage(page, true);
      }
      let after = await this.inspectPage(page);
      let afterId = after.video?.id ?? after.imagePost?.id ?? after.liveRoomId ?? null;

      // Fallback once with keyboard if arrow click didn't trigger switch
      if (beforeId && afterId === beforeId) {
        await page.keyboard.press(direction === 'next' ? 'ArrowDown' : 'ArrowUp');
        await sleep(1200, signal);
        after = await this.inspectPage(page);
        afterId = after.video?.id ?? after.imagePost?.id ?? after.liveRoomId ?? null;
      }

      return {
        changed: Boolean(afterId && afterId !== beforeId) || (!beforeId && Boolean(afterId)),
        previousId: beforeId,
        currentId: afterId,
        state: after,
      };
    }, signal);
  }

  async nextVideo(signal?: AbortSignal) {
    return this.switchVideo('next', signal);
  }

  async previousVideo(signal?: AbortSignal) {
    return this.switchVideo('prev', signal);
  }

  async play(signal?: AbortSignal) {
    return this.withLock(async () => {
      const page = await this.ensurePage(signal);
      const silent = this.settingsStore.get().switches.silentWatch;
      await page.evaluate(async (mute) => {
        const video = [...document.querySelectorAll('video')].find((v) => v.getBoundingClientRect().width > 100);
        if (video) {
          video.muted = mute;
          await video.play().catch(() => {});
        }
      }, silent);
      await sleep(500, signal);
      return { state: await this.inspectPage(page) };
    }, signal);
  }

  async pause(signal?: AbortSignal) {
    return this.withLock(async () => {
      const page = await this.ensurePage(signal);
      await page.evaluate(() => {
        for (const v of document.querySelectorAll('video')) {
          v.pause();
        }
      });
      await sleep(300, signal);
      return { state: await this.inspectPage(page) };
    }, signal);
  }

  async observe(options: { seconds?: number; maxFrames?: number; signal?: AbortSignal } = {}) {
    const seconds = Math.max(1, Math.min(10, options.seconds ?? 4));
    const maxFrames = Math.max(1, Math.min(5, options.maxFrames ?? 3));

    return this.withLock(async () => {
      const page = await this.ensurePage(options.signal);
      if (this.settingsStore.get().switches.silentWatch) {
        await this.syncMuteOnPage(page, true);
      }

      const initial = await this.inspectPage(page);
      if (initial.gate.loginRequired || initial.gate.verificationRequired || initial.gate.privateChatVisible) {
        return {
          state: initial,
          frames: [],
          watchedSeconds: 0,
          playbackProgressed: false,
          observationSummary: initial.gate.message || '当前界面受门禁或私信保护，未采集画面。',
        };
      }

      const startTime = initial.video?.time ?? 0;
      const startId = initial.video?.id ?? initial.imagePost?.id ?? null;
      const frames: CapturedFrame[] = [];
      const intervalMs = Math.max(600, Math.round((seconds * 1000) / maxFrames));

      const takeFrame = async (idx: number, label: string, currentState: DouyinPageState): Promise<boolean> => {
        options.signal?.throwIfAborted();
        if (currentState.gate.loginRequired || currentState.gate.verificationRequired || currentState.gate.privateChatVisible) {
          return false;
        }
        const player = page.locator('[data-e2e="feed-active-video"] video, [data-e2e="video-detail"] video, [data-e2e="player-container"]').first();
        let buffer: Buffer;
        if ((await player.count()) > 0 && (await player.isVisible().catch(() => false))) {
          buffer = await player.screenshot({ type: 'jpeg', quality: 76 });
        } else {
          buffer = await page.screenshot({ type: 'jpeg', quality: 74 });
        }
        frames.push({
          mimeType: 'image/jpeg',
          data: buffer.toString('base64'),
          label,
          index: idx,
          videoId: currentState.video?.id ?? currentState.imagePost?.id ?? null,
          playbackTimeSec: currentState.video ? Number(currentState.video.time.toFixed(1)) : null,
          timestampMs: Date.now(),
        });
        return true;
      };

      let latest = initial;
      for (let i = 0; i < maxFrames; i++) {
        if (i > 0) {
          if (initial.pageKind === 'image-post') {
            const nextSlide = page.locator('[data-e2e="image-next"],[data-e2e="photo-next"],.swiper-button-next').first();
            if ((await nextSlide.count()) > 0 && (await nextSlide.isVisible().catch(() => false))) {
              await nextSlide.click({ timeout: 2_000 }).catch(() => {});
            }
          }
          await sleep(intervalMs, options.signal);
          latest = await this.inspectPage(page);
          const nowId = latest.video?.id ?? latest.imagePost?.id ?? null;
          if (startId && nowId && nowId !== startId) break;
        }
        const ok = await takeFrame(i + 1, `第 ${i + 1}/${maxFrames} 帧`, latest);
        if (!ok) break;
      }

      const endTime = latest.video?.time ?? startTime;
      const watchedSeconds =
        latest.video && latest.video.id === initial.video?.id
          ? Math.max(0, Number((endTime - startTime).toFixed(1)))
          : Number(seconds.toFixed(1));
      const playbackProgressed = latest.video ? watchedSeconds >= 0.4 || (!latest.video.paused && latest.video.readyState >= 2) : frames.length > 0;

      const safeFrames =
        latest.gate.loginRequired || latest.gate.verificationRequired || latest.gate.privateChatVisible ? [] : frames;

      const summary =
        latest.pageKind === 'image-post'
          ? `已对抖音图文作品采样 ${safeFrames.length} 张真实画面（未包含音频理解）。`
          : `已观察视频约 ${watchedSeconds} 秒，采样 ${safeFrames.length} 帧真实画面（播放位置 ${startTime.toFixed(1)}s → ${endTime.toFixed(1)}s，未包含音轨转写）。`;

      return {
        state: latest,
        frames: safeFrames,
        watchedSeconds: watchedSeconds > 0 ? watchedSeconds : seconds,
        playbackProgressed,
        observationSummary: summary,
      };
    }, options.signal);
  }

  async captureScreenshot(signal?: AbortSignal) {
    return this.withLock(async () => {
      const page = await this.ensurePage(signal);
      const state = await this.inspectPage(page);
      if (state.gate.loginRequired || state.gate.verificationRequired || state.gate.privateChatVisible) {
        return { state, frames: [] };
      }
      const buffer = await page.screenshot({ type: 'jpeg', quality: 76 });
      return {
        state,
        frames: [
          {
            mimeType: 'image/jpeg' as const,
            data: buffer.toString('base64'),
            label: '抖音当前页面截图',
            index: 1,
            videoId: state.video?.id ?? state.imagePost?.id ?? null,
            playbackTimeSec: state.video ? Number(state.video.time.toFixed(1)) : null,
            timestampMs: Date.now(),
          },
        ],
      };
    }, signal);
  }

  async readComments(options: { maxCount?: number; signal?: AbortSignal } = {}) {
    const maxCount = Math.max(1, Math.min(40, options.maxCount ?? 15));
    return this.withLock(async () => {
      const page = await this.ensurePage(options.signal);
      const state = await this.inspectPage(page);
      if (state.gate.loginRequired || state.gate.verificationRequired) {
        return { videoId: state.video?.id ?? null, gate: state.gate, comments: [] };
      }

      const commentList = page.locator('[data-e2e="comment-list"]').first();
      if ((await commentList.count()) === 0 || !(await commentList.isVisible().catch(() => false))) {
        const icon = page.locator('[data-e2e="feed-active-video"] [data-e2e="feed-comment-icon"], [data-e2e="feed-comment-icon"]').first();
        if ((await icon.count()) > 0 && (await icon.isVisible().catch(() => false))) {
          await icon.click({ timeout: 3_000 }).catch(() => {});
          await sleep(1200, options.signal);
        }
      }

      const comments = await page.evaluate((limit) => {
        const results: Array<{ commentId: string; author: string; content: string; likesText: string; timeText: string }> = [];
        const items = document.querySelectorAll('[data-e2e="comment-item"]');
        let idx = 0;
        for (const item of items) {
          const textBlocks = [...item.querySelectorAll('span,p,div')]
            .filter((el) => el.childElementCount === 0)
            .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
            .filter(Boolean);
          const author = (item.querySelector('a[href*="/user/"]')?.textContent || textBlocks[0] || '抖音用户').trim();
          const content =
            (item.querySelector('[data-e2e="comment-item-content"], .comment-content')?.textContent || '').trim() ||
            textBlocks.find((t) => t !== author && t.length >= 2 && !/^\d+$|^\d+.*前$|^回复$|^赞$/.test(t)) ||
            '';
          if (!content) continue;
          idx += 1;
          results.push({
            commentId: item.getAttribute('data-comment-id') || `dy-c-${idx}`,
            author,
            content: content.slice(0, 300),
            likesText: (item.querySelector('[data-e2e="comment-digg"]')?.textContent || '').trim(),
            timeText: textBlocks.find((t) => /前$|^\d{2}-\d{2}/.test(t)) || '',
          });
          if (results.length >= limit) break;
        }
        return results;
      }, maxCount);

      this.lastComments = comments;
      return {
        videoId: state.video?.id ?? state.imagePost?.id ?? null,
        gate: state.gate,
        comments,
      };
    }, options.signal);
  }

  async assistFillComment(options: { text: string; signal?: AbortSignal }) {
    const cleaned = options.text.trim();
    if (!cleaned) throw new Error('填入评论框的草稿内容不能为空。');

    return this.withLock(async () => {
      const page = await this.ensurePage(options.signal);
      const state = await this.inspectPage(page);
      if (state.gate.loginRequired || state.gate.verificationRequired || state.gate.privateChatVisible) {
        return {
          filled: false,
          submitted: false as const,
          gate: state.gate,
          message: state.gate.message || '当前界面存在登录、验证或私信遮挡，未填入评论草稿。',
        };
      }

      const composer = page
        .locator('.comment-input-inner-container [contenteditable="true"], .public-DraftEditor-content[contenteditable="true"]')
        .first();

      if ((await composer.count()) === 0 || !(await composer.isVisible().catch(() => false))) {
        const icon = page.locator('[data-e2e="feed-active-video"] [data-e2e="feed-comment-icon"], [data-e2e="feed-comment-icon"]').first();
        if ((await icon.count()) > 0 && (await icon.isVisible().catch(() => false))) {
          await icon.click({ timeout: 3_000 }).catch(() => {});
          await sleep(1000, options.signal);
        }
      }

      if ((await composer.count()) === 0 || !(await composer.isVisible().catch(() => false))) {
        return {
          filled: false,
          submitted: false as const,
          gate: state.gate,
          message: '当前页面未找到可见的抖音公开评论输入框，请先打开目标视频评论区。草稿已保留在草稿箱。',
        };
      }

      await composer.click({ timeout: 3_000 });
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.insertText(cleaned);
      await page.bringToFront().catch(() => {});

      return {
        filled: true,
        submitted: false as const,
        gate: state.gate,
        message: '已将选定草稿填入抖音公开评论输入框（未点击发送）。请在浏览器核对后自行决定是否发布。',
      };
    }, options.signal);
  }

  async applySilentMode(silent: boolean, signal?: AbortSignal) {
    return this.withLock(async () => {
      if (!this.isOpen() || !this.page) {
        return { applied: false, silent };
      }
      await this.syncMuteOnPage(this.page, silent);
      return { applied: true, silent };
    }, signal);
  }

  async close(): Promise<void> {
    const ctx = this.context;
    this.context = null;
    this.page = null;
    if (ctx) {
      await ctx.close().catch(() => {});
    }
  }
}

export { canonicalDouyinVideoUrl };
