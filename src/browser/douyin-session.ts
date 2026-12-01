import { chromium, type BrowserContext, type CDPSession, type Page, type Response } from 'playwright-core';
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
  buildFallbackWorkId,
  canonicalDouyinVideoUrl,
  DOUYIN_RECOMMEND_URL,
  extractHashtags,
  isValidDouyinWorkUrl,
  parseDouyinAwemeFeedPayload,
  type CapturedAwemeMeta,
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
  openBrowser(
    signal?: AbortSignal,
    options?: { focus?: boolean; ensureRecommend?: boolean },
  ): Promise<{ opened: boolean; state: DouyinPageState; message: string }>;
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
  readComments(options?: { maxCount?: number; closeAfter?: boolean; signal?: AbortSignal }): Promise<{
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

function workSignature(state: DouyinPageState): string | null {
  if (state.video) {
    return (
      state.video.id ||
      [state.video.title || '', state.video.author || '', state.video.duration ? Math.round(state.video.duration) : ''].join('|') ||
      null
    );
  }
  if (state.imagePost) return state.imagePost.id;
  if (state.liveRoomId) return `live:${state.liveRoomId}`;
  return null;
}

export class DouyinSession implements DouyinBrowserAdapter {
  private readonly paths: RuntimePaths;
  private readonly settingsStore: SettingsStore;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private cdpSession: CDPSession | null = null;
  private actionChain: Promise<void> = Promise.resolve();
  private cachedSearchResults: DouyinSearchCard[] = [];
  private capturedAwemes = new Map<string, CapturedAwemeMeta>();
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

  private attachPassiveNetworkObserver(page: Page): void {
    page.on('response', (response: Response) => {
      void this.onPassiveResponse(response);
    });
  }

  private async onPassiveResponse(response: Response): Promise<void> {
    try {
      const url = response.url();
      if (!url.includes('/aweme/v1/web/')) return;
      if (response.status() !== 200) return;
      const ct = response.headers()['content-type'] || '';
      if (!ct.includes('application/json')) return;
      const json = await response.json().catch(() => null);
      if (!json) return;
      const items = parseDouyinAwemeFeedPayload(json);
      for (const item of items) {
        this.capturedAwemes.set(item.awemeId, item);
      }
      if (this.capturedAwemes.size > 300) {
        const oldestKeys = [...this.capturedAwemes.keys()].slice(0, this.capturedAwemes.size - 250);
        for (const k of oldestKeys) this.capturedAwemes.delete(k);
      }
    } catch {
      // Passive capture must never affect playback
    }
  }

  private matchCapturedAweme(title: string | null, author: string | null, duration: number | null): CapturedAwemeMeta | null {
    if (this.capturedAwemes.size === 0) return null;
    const normTitle = (title || '').replace(/\s+/g, '').toLowerCase();
    const normAuthor = (author || '').replace(/^@/, '').replace(/\s+/g, '').toLowerCase();

    for (const meta of [...this.capturedAwemes.values()].reverse()) {
      const mAuthor = meta.author.replace(/\s+/g, '').toLowerCase();
      const mDesc = meta.desc.replace(/\s+/g, '').toLowerCase();
      const authorHit = Boolean(normAuthor && mAuthor && (mAuthor === normAuthor || normAuthor.includes(mAuthor)));
      const titleHit = Boolean(
        normTitle.length >= 6 &&
          mDesc.length >= 6 &&
          (mDesc.includes(normTitle.slice(0, 18)) || normTitle.includes(mDesc.slice(0, 18))),
      );
      const durHit =
        duration !== null && meta.durationSec !== null && Math.abs(duration - meta.durationSec) <= 1.5;

      if ((authorHit && titleHit) || (titleHit && durHit) || (authorHit && durHit && normTitle.length === 0)) {
        return meta;
      }
    }
    return null;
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

    // Use native desktop window sizing (viewport: null) to eliminate Windows HiDPI emulation flicker!
    const width = Math.max(1024, Math.min(1920, settings.browser.viewportWidth || 1280));
    const height = Math.max(700, Math.min(1200, settings.browser.viewportHeight || 820));
    const args = [
      '--disable-infobars',
      '--autoplay-policy=no-user-gesture-required',
      `--window-size=${width},${height}`,
    ];
    if (settings.switches.silentWatch) {
      args.push('--mute-audio');
    }

    this.context = await chromium.launchPersistentContext(this.paths.browserProfileDir, {
      executablePath: detected.executablePath,
      headless: false,
      viewport: null,
      ignoreDefaultArgs: settings.switches.silentWatch ? [] : ['--mute-audio'],
      args,
    });

    this.context.on('close', () => {
      this.context = null;
      this.page = null;
      this.cdpSession = null;
    });

    const pages = this.context.pages();
    const page = pages[0] ?? (await this.context.newPage());
    this.attachPassiveNetworkObserver(page);
    this.page = page;
    this.cdpSession = null;
    return page;
  }

  private async getCdpSession(page: Page): Promise<CDPSession> {
    if (!this.cdpSession) {
      this.cdpSession = await page.context().newCDPSession(page);
    }
    return this.cdpSession;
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
      const workIdFromUrl = (href: string): string | null => {
        try {
          const u = new URL(href, location.href);
          return (
            /\/(?:video|note)\/(\d{6,32})/.exec(u.pathname)?.[1] ||
            u.searchParams.get('modal_id') ||
            u.searchParams.get('aweme_id')
          );
        } catch {
          return null;
        }
      };

      const idFromElementTree = (el: Element | null): string | null => {
        let cur: Element | null = el;
        for (let depth = 0; cur && depth < 12; depth++) {
          for (const attr of ['data-e2e-vid', 'data-aweme-id', 'data-vid', 'data-item-id', 'data-video-id']) {
            const val = cur.getAttribute(attr);
            if (val && /^\d{6,32}$/.test(val.trim())) return val.trim();
          }
          const cls = typeof cur.className === 'string' ? cur.className : '';
          const clsMatch = /(?:^|\s)video_(\d{6,32})(?:\s|$)/.exec(cls);
          if (clsMatch?.[1]) return clsMatch[1];
          const idAttr = cur.getAttribute('id') || '';
          const idMatch = /(\d{15,25})/.exec(idAttr);
          if (idMatch?.[1]) return idMatch[1];
          cur = cur.parentElement;
        }
        return null;
      };

      const privateSelector = '[data-e2e="im-dialog"],[data-e2e="conversation-item"]';
      const privateChatVisible = [...document.querySelectorAll('[data-e2e="im-dialog"]')].some(visible);

      const visibleLeafText = [...document.querySelectorAll('body *')]
        .filter((e) => e.childElementCount === 0 && visible(e) && !e.closest(privateSelector))
        .map((e) => clean((e as HTMLElement).innerText || e.textContent))
        .filter(Boolean)
        .join('\n')
        .slice(-7000);

      const loginModalVisible = [...document.querySelectorAll('#login-pannel, [id*="login-panel"], [class*="login-modal"], [data-e2e="login-modal"]')].some(visible);
      const loginRequired = loginModalVisible || /扫码登录|验证码登录|登录后即可|手机扫码登录/.test(visibleLeafText);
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
        .filter((item) => item.area >= 40_000)
        .sort((a, b) => b.area - a.area);

      const activeVideoEl = videos[0]?.element ?? null;
      let activeContainer: Element | null = null;
      let video: {
        id: string | null;
        url: string | null;
        title: string | null;
        author: string | null;
        authorUrl: string | null;
        src: string;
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
        activeContainer = activeVideoEl.closest(
          '[data-e2e="feed-active-video"],[data-e2e="video-detail"],.swiper-slide-active',
        );
        if (!activeContainer) {
          let p = activeVideoEl.parentElement;
          for (let i = 0; p?.parentElement && i < 10; i++) {
            if (p.querySelector('[data-e2e="video-desc"],[data-e2e="video-title"],[class*="video-info-detail"]')) {
              activeContainer = p;
              break;
            }
            p = p.parentElement;
          }
        }
        const links = [...(activeContainer?.querySelectorAll<HTMLAnchorElement>('a[href]') ?? [])].filter(
          (a) => visible(a) && !a.closest(privateSelector),
        );
        const id =
          idFromElementTree(activeVideoEl) ||
          idFromElementTree(activeContainer) ||
          links.map((a) => workIdFromUrl(a.href)).find(Boolean) ||
          workIdFromUrl(location.href) ||
          null;

        const titleEl = activeContainer?.querySelector(
          '[data-e2e="video-desc"],[data-e2e="video-title"],[data-e2e="detail-video-info"],[class*="video-info-detail"],[class*="desc"]',
        );
        const authorLink = links.find((a) => /\/user\//.test(a.href));
        const authorSpan = [...(activeContainer?.querySelectorAll('span,div,a') ?? [])].find(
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

        const rawTitle = clean(titleEl?.textContent)
          .replace(/相关搜索[：:].*$/g, '')
          .replace(/(?:……|\.{2,3})?\s*(?:展开|收起)\s*$/g, '')
          .trim();

        video = {
          id,
          url: id ? `https://www.douyin.com/video/${id}` : null,
          title: rawTitle.slice(0, 1000) || null,
          author: authorRaw || null,
          authorUrl: authorLink?.href || null,
          src: activeVideoEl.currentSrc || activeVideoEl.src || '',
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

      // Check image post / note carousel when no active video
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
          const id = idFromElementTree(noteContainer) || workIdFromUrl(location.href);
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
      } else if (!video && !imagePost && noteContainer) {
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
            (anchor?.href ? workIdFromUrl(anchor.href) : null) ||
            idFromElementTree(card) ||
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

      return {
        url: location.href,
        pageTitle: document.title,
        directLive,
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

    // Enrich video ID / metadata from passive network responses, or compute stable fallback fingerprint if actively playing
    let resolvedVideo = raw.video
      ? {
          id: raw.video.id,
          url: raw.video.url,
          title: raw.video.title,
          author: raw.video.author,
          authorUrl: raw.video.authorUrl,
          tags: extractHashtags(raw.video.title),
          time: raw.video.time,
          duration: raw.video.duration,
          paused: raw.video.paused,
          muted: raw.video.muted,
          ended: raw.video.ended,
          readyState: raw.video.readyState,
          width: raw.video.width,
          height: raw.video.height,
          likesText: raw.video.likesText,
          commentsText: raw.video.commentsText,
          collectsText: raw.video.collectsText,
        }
      : null;

    if (resolvedVideo && !resolvedVideo.id) {
      const matched = this.matchCapturedAweme(resolvedVideo.title, resolvedVideo.author, resolvedVideo.duration);
      if (matched) {
        resolvedVideo.id = matched.awemeId;
        resolvedVideo.url = canonicalDouyinVideoUrl(matched.awemeId);
        if (!resolvedVideo.title && matched.desc) {
          resolvedVideo.title = matched.desc;
          resolvedVideo.tags = extractHashtags(matched.desc);
        }
        if (!resolvedVideo.author && matched.author) resolvedVideo.author = matched.author;
        if (!resolvedVideo.likesText && matched.likesText) resolvedVideo.likesText = matched.likesText;
        if (!resolvedVideo.commentsText && matched.commentsText) resolvedVideo.commentsText = matched.commentsText;
        if (!resolvedVideo.collectsText && matched.collectsText) resolvedVideo.collectsText = matched.collectsText;
      } else if (resolvedVideo.readyState >= 2 || resolvedVideo.width >= 100 || resolvedVideo.title) {
        resolvedVideo.id = buildFallbackWorkId({
          title: resolvedVideo.title,
          author: resolvedVideo.author,
          duration: resolvedVideo.duration,
          src: raw.video?.src,
        });
        resolvedVideo.url = raw.url;
      }
    }

    const pageKind = raw.directLive
      ? ('live-room' as const)
      : raw.liveRoomId
        ? ('live-preview' as const)
        : raw.imagePost
          ? ('image-post' as const)
          : resolvedVideo?.id
            ? ('video' as const)
            : raw.url.includes('/search/')
              ? ('search' as const)
              : ('unknown' as const);

    const state: DouyinPageState = {
      browserOpen: true,
      url: raw.url,
      pageTitle: raw.pageTitle,
      pageKind,
      video: resolvedVideo,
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

  private async ensureRecommendPlayer(page: Page, signal?: AbortSignal): Promise<DouyinPageState> {
    let state = await this.inspectPage(page);
    if (state.gate.loginRequired || state.gate.verificationRequired) return state;

    const isFeedPath = (() => {
      try {
        const u = new URL(state.url);
        return (
          u.origin === 'https://www.douyin.com' &&
          ['/', '/recommend', '/recommend/'].includes(u.pathname) &&
          !u.searchParams.get('modal_id')
        );
      } catch {
        return false;
      }
    })();

    if (isFeedPath && (state.pageKind === 'video' || state.pageKind === 'image-post')) {
      return state;
    }

    // Navigate explicitly to Douyin recommend feed if on /video/<id> detail page, jingxuan grid, profile, or search
    await page.goto(DOUYIN_RECOMMEND_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await sleep(2200, signal);
    state = await this.inspectPage(page);
    if (state.pageKind === 'video' || state.pageKind === 'image-post' || state.gate.loginRequired || state.gate.verificationRequired) {
      return state;
    }

    // If Douyin still showed a grid/精选 tab instead of vertical player, click "推荐" sidebar nav
    const recTab = page
      .locator('[data-e2e="douyin-navigation"] a, nav a, [class*="nav"] a')
      .filter({ hasText: /^推荐$/ })
      .first();
    if ((await recTab.count()) > 0 && (await recTab.isVisible().catch(() => false))) {
      await recTab.click({ timeout: 3_000 }).catch(() => {});
      await sleep(2200, signal);
      state = await this.inspectPage(page);
    }

    return state;
  }

  /**
   * Zero-flicker frame capture with black-frame detection:
   * 1) For <video>, draw onto an offscreen <canvas> and verify sampled pixels are not all-black
   *    (Windows Edge hardware-decoded MSE videos can return a black buffer on drawImage without throwing).
   * 2) If black, CORS-tainted, or non-video, capture via raw CDP Page.captureScreenshot clipped to the
   *    visible video viewport (fromSurface: true, no scroll/layout mutation, zero flicker).
   */
  private async captureFrameFlickerFree(page: Page, state: DouyinPageState): Promise<string | null> {
    let videoClip: { x: number; y: number; width: number; height: number } | null = null;

    if (state.pageKind === 'video') {
      const canvasResult = await page.evaluate(() => {
        const visibleArea = (el: Element): number => {
          const r = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          if (s.display === 'none' || s.visibility === 'hidden') return 0;
          for (let node: Element | null = el; node; node = node.parentElement) {
            if (Number(getComputedStyle(node).opacity) === 0) return 0;
          }
          const w = Math.max(0, Math.min(innerWidth, r.right) - Math.max(0, r.left));
          const h = Math.max(0, Math.min(innerHeight, r.bottom) - Math.max(0, r.top));
          return w * h;
        };

        const activeRoot = [...document.querySelectorAll('[data-e2e="feed-active-video"], [data-e2e="video-detail"]')]
          .filter((el) => visibleArea(el) >= 40_000)
          .sort((a, b) => visibleArea(b) - visibleArea(a))[0];

        const pool = activeRoot
          ? [...activeRoot.querySelectorAll('video')]
          : [...document.querySelectorAll('video')];

        const videos = pool
          .filter((v) => !v.closest('[data-e2e="im-dialog"],[data-e2e="conversation-item"]'))
          .map((v) => ({ v, area: visibleArea(v) }))
          .filter(({ v, area }) => area >= 40_000 && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0)
          .sort((a, b) => b.area - a.area);

        const video = videos[0]?.v;
        if (!video) return { ok: false, reason: 'no-visible-video', clip: null };

        const r = video.getBoundingClientRect();
        const x = Math.max(0, Math.floor(r.left));
        const y = Math.max(0, Math.floor(r.top));
        const width = Math.max(0, Math.floor(Math.min(innerWidth, r.right) - x));
        const height = Math.max(0, Math.floor(Math.min(innerHeight, r.bottom) - y));
        const clip = width >= 60 && height >= 60 ? { x, y, width, height } : null;

        const maxSide = 720;
        const ratio = Math.min(1, maxSide / Math.max(video.videoWidth, video.videoHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(2, Math.floor(video.videoWidth * ratio));
        canvas.height = Math.max(2, Math.floor(video.videoHeight * ratio));
        try {
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          if (!ctx) return { ok: false, reason: 'no-ctx', clip };
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

          // Sample a 5x5 grid of pixels to detect hardware-decoder black frames
          const sample = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          let nonBlack = 0;
          let totalChecked = 0;
          for (let gy = 1; gy <= 5; gy++) {
            const py = Math.min(canvas.height - 1, Math.floor((canvas.height * gy) / 6));
            for (let gx = 1; gx <= 5; gx++) {
              const px = Math.min(canvas.width - 1, Math.floor((canvas.width * gx) / 6));
              const offset = (py * canvas.width + px) * 4;
              const rVal = sample[offset] ?? 0;
              const gVal = sample[offset + 1] ?? 0;
              const bVal = sample[offset + 2] ?? 0;
              totalChecked += 1;
              if (rVal + gVal + bVal > 24) nonBlack += 1;
            }
          }
          if (totalChecked > 0 && nonBlack <= 1) {
            return { ok: false, reason: 'black-frame', clip };
          }

          const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
          if (!dataUrl.startsWith('data:image/jpeg;base64,')) return { ok: false, reason: 'bad-encode', clip };
          return { ok: true, data: dataUrl.slice('data:image/jpeg;base64,'.length), clip };
        } catch (err) {
          return { ok: false, reason: (err as Error)?.name || 'canvas-error', clip };
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      });

      videoClip = canvasResult.clip;
      if (canvasResult.ok && typeof canvasResult.data === 'string' && canvasResult.data.length > 0) {
        return canvasResult.data;
      }
    }

    // Fallback: direct CDP Page.captureScreenshot (captures real GPU video surface without scrolling/flicker)
    try {
      const cdp = await this.getCdpSession(page);
      const res = await cdp.send('Page.captureScreenshot', {
        format: 'jpeg',
        quality: 72,
        ...(videoClip ? { clip: { ...videoClip, scale: 1 } } : {}),
        captureBeyondViewport: false,
        fromSurface: true,
      });
      return typeof res?.data === 'string' && res.data.length > 0 ? res.data : null;
    } catch {
      const buf = await page.screenshot({ type: 'jpeg', quality: 70, animations: 'allow' });
      return buf.toString('base64');
    }
  }

  private async closeCommentDrawerIfOpen(page: Page, signal?: AbortSignal): Promise<void> {
    const isOpen = await page
      .evaluate(() => {
        const list = document.querySelector('[data-e2e="comment-list"]');
        if (!list) return false;
        const r = list.getBoundingClientRect();
        const s = getComputedStyle(list);
        return r.width > 40 && r.height > 40 && s.display !== 'none' && s.visibility !== 'hidden';
      })
      .catch(() => false);
    if (!isOpen) return;

    const closedByBtn = await page
      .evaluate(() => {
        const selectors = [
          '#videoSideBar [class*="close"]',
          '[data-e2e="comment-close-btn"]',
          '.comment-mainContent [class*="close"]',
          '[aria-label="关闭"]',
        ];
        for (const sel of selectors) {
          for (const el of document.querySelectorAll<HTMLElement>(sel)) {
            const r = el.getBoundingClientRect();
            if (r.width >= 10 && r.height >= 10 && r.right > 0 && r.left < innerWidth) {
              el.click();
              return true;
            }
          }
        }
        return false;
      })
      .catch(() => false);

    if (!closedByBtn) {
      await page.keyboard.press('Escape').catch(() => {});
    }
    await sleep(350, signal);
  }

  async openBrowser(signal?: AbortSignal, options: { focus?: boolean; ensureRecommend?: boolean } = {}) {
    const focus = options.focus !== false;
    const ensureRecommend = options.ensureRecommend === true;
    return this.withLock(async () => {
      const page = await this.ensurePage(signal);
      const url = page.url();
      if (!url || url === 'about:blank' || !url.includes('douyin.com')) {
        await page.goto(DOUYIN_RECOMMEND_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        await sleep(1800, signal);
      }
      if (this.settingsStore.get().switches.silentWatch) {
        await this.syncMuteOnPage(page, true);
      }
      if (focus) {
        await page.bringToFront().catch(() => {});
      }
      const state = ensureRecommend ? await this.ensureRecommendPlayer(page, signal) : await this.inspectPage(page);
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
      // Close comment drawer first so mouse wheel & arrow buttons hit the video player, not the comment panel!
      await this.closeCommentDrawerIfOpen(page, signal);

      const before = await this.inspectPage(page);
      const beforeSig = workSignature(before);
      const beforeId = before.video?.id ?? before.imagePost?.id ?? before.liveRoomId ?? null;

      if (before.gate.loginRequired || before.gate.verificationRequired) {
        return { changed: false, previousId: beforeId, currentId: beforeId, state: before };
      }

      const pollUntilChanged = async (maxWaitMs = 3200): Promise<{ changed: boolean; state: DouyinPageState }> => {
        const deadline = Date.now() + maxWaitMs;
        let latest = before;
        while (Date.now() < deadline) {
          await sleep(320, signal);
          latest = await this.inspectPage(page);
          if (latest.gate.loginRequired || latest.gate.verificationRequired) {
            return { changed: false, state: latest };
          }
          const afterSig = workSignature(latest);
          if (afterSig && afterSig !== beforeSig) {
            if (this.settingsStore.get().switches.silentWatch) {
              await this.syncMuteOnPage(page, true);
            }
            // Wait briefly for the newly switched video's first frame to decode so canvas never sees a blank/stale frame
            if (latest.pageKind === 'video' && (latest.video?.readyState ?? 0) < 2) {
              await sleep(600, signal);
              latest = await this.inspectPage(page);
            }
            return { changed: true, state: latest };
          }
        }
        return { changed: false, state: latest };
      };

      // Strategy 1: Find the truly visible, hit-testable native Douyin switch arrow
      const arrowPoint = await page.evaluate((dir) => {
        const nodes = [...document.querySelectorAll<HTMLElement>(`[data-e2e="video-switch-${dir}-arrow"]`)];
        for (const node of nodes) {
          const r = node.getBoundingClientRect();
          const s = getComputedStyle(node);
          if (
            r.width < 2 ||
            r.height < 2 ||
            s.display === 'none' ||
            s.visibility === 'hidden' ||
            Number(s.opacity) === 0 ||
            node.closest('[data-e2e="im-dialog"], [aria-hidden="true"]')
          ) {
            continue;
          }
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          if (cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight) continue;
          const hit = document.elementFromPoint(cx, cy);
          if (hit && (hit === node || node.contains(hit))) {
            return { x: Math.round(cx), y: Math.round(cy) };
          }
        }
        return null;
      }, direction);

      if (arrowPoint) {
        await page.mouse.click(arrowPoint.x, arrowPoint.y);
        const check1 = await pollUntilChanged(3200);
        if (check1.changed) {
          return {
            changed: true,
            previousId: beforeId,
            currentId: check1.state.video?.id ?? check1.state.imagePost?.id ?? check1.state.liveRoomId ?? null,
            state: check1.state,
          };
        }
      }

      // Strategy 2: Mouse wheel over the center of the largest visible <video> (verified not over comments/IM)
      const videoPoint = await page.evaluate(() => {
        const videos = [...document.querySelectorAll('video')]
          .map((v) => {
            const r = v.getBoundingClientRect();
            const left = Math.max(0, r.left);
            const top = Math.max(0, r.top);
            const right = Math.min(innerWidth, r.right);
            const bottom = Math.min(innerHeight, r.bottom);
            return { left, top, width: right - left, height: bottom - top };
          })
          .filter((b) => b.width > 120 && b.height > 120)
          .sort((a, b) => b.width * b.height - a.width * a.height);
        const best = videos[0];
        if (!best) return { x: Math.round(innerWidth * 0.4), y: Math.round(innerHeight * 0.5) };
        const x = Math.round(best.left + best.width * 0.45);
        const y = Math.round(best.top + best.height * 0.5);
        return { x, y };
      });

      await page.mouse.move(videoPoint.x, videoPoint.y);
      await page.mouse.wheel(0, direction === 'next' ? 750 : -750);
      const check2 = await pollUntilChanged(3200);
      if (check2.changed) {
        return {
          changed: true,
          previousId: beforeId,
          currentId: check2.state.video?.id ?? check2.state.imagePost?.id ?? check2.state.liveRoomId ?? null,
          state: check2.state,
        };
      }

      // Strategy 3: Keyboard ArrowDown / ArrowUp (ensure body/player focus, not input)
      await page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) {
          active.blur();
        }
      });
      await page.keyboard.press(direction === 'next' ? 'ArrowDown' : 'ArrowUp');
      const check3 = await pollUntilChanged(2800);
      return {
        changed: check3.changed,
        previousId: beforeId,
        currentId: check3.state.video?.id ?? check3.state.imagePost?.id ?? check3.state.liveRoomId ?? null,
        state: check3.state,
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
      const silent = this.settingsStore.get().switches.silentWatch;
      if (silent) {
        await this.syncMuteOnPage(page, true);
      }

      let initial = await this.inspectPage(page);
      if (initial.gate.loginRequired || initial.gate.verificationRequired || initial.gate.privateChatVisible) {
        return {
          state: initial,
          frames: [],
          watchedSeconds: 0,
          playbackProgressed: false,
          observationSummary: initial.gate.message || '当前界面受门禁或私信保护，未采集画面。',
        };
      }

      // If active video is paused (e.g., paused at the end of a previous watch run), resume playback before sampling frames!
      if (initial.pageKind === 'video' && initial.video?.paused) {
        await page
          .evaluate(async (mute) => {
            const videos = [...document.querySelectorAll('video')]
              .filter((v) => {
                const r = v.getBoundingClientRect();
                return r.width >= 100 && r.height >= 100;
              })
              .sort((a, b) => {
                const ra = a.getBoundingClientRect();
                const rb = b.getBoundingClientRect();
                return rb.width * rb.height - ra.width * ra.height;
              });
            const v = videos[0];
            if (v) {
              v.muted = mute;
              await v.play().catch(() => {});
            }
          }, silent)
          .catch(() => {});
        await sleep(550, options.signal);
        initial = await this.inspectPage(page);
      }

      const startTime = initial.video?.time ?? 0;
      const startSig = workSignature(initial);
      const frames: CapturedFrame[] = [];
      const intervalMs = Math.max(700, Math.round((seconds * 1000) / maxFrames));

      let latest = initial;
      for (let i = 0; i < maxFrames; i++) {
        options.signal?.throwIfAborted();
        if (i > 0) {
          if (initial.pageKind === 'image-post') {
            const nextSlide = page.locator('[data-e2e="image-next"],[data-e2e="photo-next"],.swiper-button-next').first();
            if ((await nextSlide.count()) > 0 && (await nextSlide.isVisible().catch(() => false))) {
              await nextSlide.click({ timeout: 2_000 }).catch(() => {});
            }
          }
          await sleep(intervalMs, options.signal);
          latest = await this.inspectPage(page);
          if (latest.gate.loginRequired || latest.gate.verificationRequired || latest.gate.privateChatVisible) break;
          const nowSig = workSignature(latest);
          if (startSig && nowSig && nowSig !== startSig) break;
        }
        const b64 = await this.captureFrameFlickerFree(page, latest);
        if (b64) {
          frames.push({
            mimeType: 'image/jpeg',
            data: b64,
            label: `第 ${i + 1}/${maxFrames} 帧`,
            index: i + 1,
            videoId: latest.video?.id ?? latest.imagePost?.id ?? null,
            playbackTimeSec: latest.video ? Number(latest.video.time.toFixed(1)) : null,
            timestampMs: Date.now(),
          });
        }
      }

      const endTime = latest.video?.time ?? startTime;
      const watchedSeconds =
        latest.video && workSignature(latest) === startSig
          ? Math.max(0, Number((endTime - startTime).toFixed(1)))
          : Number(seconds.toFixed(1));
      const playbackProgressed = latest.video
        ? watchedSeconds >= 0.4 || (!latest.video.paused && latest.video.readyState >= 2)
        : frames.length > 0;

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
      const b64 = await this.captureFrameFlickerFree(page, state);
      return {
        state,
        frames: b64
          ? [
              {
                mimeType: 'image/jpeg' as const,
                data: b64,
                label: '抖音当前页面截图',
                index: 1,
                videoId: state.video?.id ?? state.imagePost?.id ?? null,
                playbackTimeSec: state.video ? Number(state.video.time.toFixed(1)) : null,
                timestampMs: Date.now(),
              },
            ]
          : [],
      };
    }, signal);
  }

  async readComments(options: { maxCount?: number; closeAfter?: boolean; signal?: AbortSignal } = {}) {
    const maxCount = Math.max(1, Math.min(40, options.maxCount ?? 15));
    return this.withLock(async () => {
      const page = await this.ensurePage(options.signal);
      const state = await this.inspectPage(page);
      if (state.gate.loginRequired || state.gate.verificationRequired) {
        return { videoId: state.video?.id ?? null, gate: state.gate, comments: [] };
      }

      let openedHere = false;
      const commentList = page.locator('[data-e2e="comment-list"]').first();
      if ((await commentList.count()) === 0 || !(await commentList.isVisible().catch(() => false))) {
        const icon = page.locator('[data-e2e="feed-active-video"] [data-e2e="feed-comment-icon"], [data-e2e="feed-comment-icon"]').first();
        if ((await icon.count()) > 0 && (await icon.isVisible().catch(() => false))) {
          await icon.click({ timeout: 3_000 }).catch(() => {});
          openedHere = true;
          await sleep(1100, options.signal);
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

      if (options.closeAfter && openedHere) {
        await this.closeCommentDrawerIfOpen(page, options.signal);
      }

      this.lastComments = comments;
      return { videoId: state.video?.id ?? state.imagePost?.id ?? null, gate: state.gate, comments };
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
      if (!this.isOpen() || !this.page) return { applied: false, silent };
      await this.syncMuteOnPage(this.page, silent);
      return { applied: true, silent };
    }, signal);
  }

  async close(): Promise<void> {
    const cdp = this.cdpSession;
    const ctx = this.context;
    this.cdpSession = null;
    this.context = null;
    this.page = null;
    if (cdp) await cdp.detach().catch(() => {});
    if (ctx) await ctx.close().catch(() => {});
  }
}

export { canonicalDouyinVideoUrl };
