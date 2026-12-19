import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { chromium, type BrowserContext, type CDPSession, type Page, type Response } from 'playwright-core';
import type {
  CapturedFrame,
  DouyinChatContact,
  DouyinChatMessage,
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
  submitPublicComment(options: {
    text: string;
    expectedVideoId: string;
    signal?: AbortSignal;
  }): Promise<{
    outcome: 'confirmed' | 'uncertain' | 'not-sent';
    gate: GateStatus;
    message: string;
  }>;
  forwardVideoCard(options: {
    recipientName: string;
    isGroup: boolean;
    expectedVideoId: string;
    signal?: AbortSignal;
  }): Promise<{
    outcome: 'confirmed' | 'uncertain' | 'not-sent';
    gate: GateStatus;
    message: string;
  }>;
  composeStoryboard(
    frames: CapturedFrame[],
    signal?: AbortSignal,
  ): Promise<{ frame: CapturedFrame; cols: number; rows: number } | null>;
  recordVideoAudio(options?: { seconds?: number; signal?: AbortSignal }): Promise<{
    audioBase64: string;
    mimeType: string;
    durationSec: number;
    videoId: string | null;
    gate: GateStatus;
  }>;
  listChatContacts(signal?: AbortSignal): Promise<{
    gate: GateStatus;
    contacts: DouyinChatContact[];
  }>;
  readChatMessages(options: {
    contactName: string;
    isGroup: boolean;
    groupMentionNames?: string[];
    maxCount?: number;
    signal?: AbortSignal;
  }): Promise<{
    gate: GateStatus;
    found: boolean;
    messages: DouyinChatMessage[];
  }>;
  sendChatReply(options: {
    contactName: string;
    isGroup: boolean;
    text: string;
    signal?: AbortSignal;
  }): Promise<{
    outcome: 'confirmed' | 'uncertain' | 'not-sent';
    gate: GateStatus;
    message: string;
  }>;
  applySilentMode(
    silent: boolean,
    options?: { minimizeWindow?: boolean; signal?: AbortSignal },
  ): Promise<{ applied: boolean; silent: boolean; minimized: boolean; windowState: string; message: string }>;
  getLastState(): (DouyinPageState & { profileInitialized?: boolean }) | null;
  getLastComments(expectedVideoId?: string | null): DouyinComment[];
  isProfileInitialized?(): boolean;
  close(): Promise<void>;
}

export function computeChatMessageId(
  contactName: string,
  msg: { direction: string; senderName: string; text: string },
): string {
  return `msg:${createHash('sha256').update(`${contactName}\0${msg.direction}\0${msg.senderName}\0${msg.text}`).digest('hex').slice(0, 24)}`;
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
  private imPage: Page | null = null;
  private cdpSession: CDPSession | null = null;
  private actionChain: Promise<void> = Promise.resolve();
  private cachedSearchResults: DouyinSearchCard[] = [];
  private capturedAwemes = new Map<string, CapturedAwemeMeta>();
  private lastState: DouyinPageState | null = null;
  private lastComments: DouyinComment[] = [];
  private lastCommentsVideoId: string | null = null;

  constructor(paths: RuntimePaths, settingsStore: SettingsStore) {
    this.paths = paths;
    this.settingsStore = settingsStore;
  }

  isOpen(): boolean {
    return Boolean(this.context && this.page && !this.page.isClosed());
  }

  isProfileInitialized(): boolean {
    try {
      if (!fs.existsSync(this.paths.browserProfileDir)) return false;
      const entries = fs.readdirSync(this.paths.browserProfileDir);
      return entries.length > 0;
    } catch {
      return false;
    }
  }

  getLastState(): (DouyinPageState & { profileInitialized: boolean }) | null {
    if (!this.lastState) return null;
    return {
      ...structuredClone(this.lastState),
      profileInitialized: this.isProfileInitialized(),
    };
  }

  getLastComments(expectedVideoId?: string | null): DouyinComment[] {
    const currentId = expectedVideoId ?? this.lastState?.video?.id ?? this.lastState?.imagePost?.id ?? null;
    if (!currentId || !this.lastCommentsVideoId || this.lastCommentsVideoId !== currentId) {
      return [];
    }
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
      this.imPage = null;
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
      const excludedGateSelector = `${privateSelector},[data-e2e="video-desc"],[data-e2e="comment-list"]`;
      const privateChatVisible = [...document.querySelectorAll('[data-e2e="im-dialog"]')].some(visible);

      const collectOverlayText = (containerSelector: string): string => {
        const chunks: string[] = [];
        const containers = [...document.querySelectorAll(containerSelector)].filter(
          (c) => visible(c) && !c.closest(excludedGateSelector),
        );
        for (const container of containers) {
          for (const el of container.querySelectorAll('*')) {
            if (el.childElementCount !== 0 || !visible(el) || el.closest(excludedGateSelector)) continue;
            const t = clean((el as HTMLElement).innerText || el.textContent);
            if (t) chunks.push(t);
          }
          if (container.childElementCount === 0) {
            const t = clean((container as HTMLElement).innerText || container.textContent);
            if (t) chunks.push(t);
          }
        }
        return chunks.join('\n').slice(-7000);
      };

      const loginOverlaySelector =
        '#login-pannel, [id*="login-panel"], [class*="login-modal"], [data-e2e="login-modal"], [role="dialog"], [class*="modal"], [class*="dialog"], [class*="overlay"]';
      const captchaOverlaySelector =
        '#captcha_container,[id^="captcha_container"],[data-e2e="captcha-container"],[class*="captcha"],[id*="captcha"],[role="dialog"],[class*="modal"],[class*="overlay"]';

      const loginOverlayText = collectOverlayText(loginOverlaySelector);
      const captchaOverlayText = collectOverlayText(captchaOverlaySelector);

      const loginModalVisible = [
        ...document.querySelectorAll('#login-pannel, [id*="login-panel"], [class*="login-modal"], [data-e2e="login-modal"]'),
      ].some(visible);
      const loginRequired = loginModalVisible || /扫码登录|验证码登录|登录后即可|手机扫码登录/.test(loginOverlayText);
      const verificationRequired =
        [...document.querySelectorAll('#captcha_container,[id^="captcha_container"],[data-e2e="captcha-container"]')].some(
          visible,
        ) || /请完成下方验证|请完成验证|安全验证|拖动滑块/.test(captchaOverlayText);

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
    const activeWorkId = state.video?.id ?? state.imagePost?.id ?? null;
    if (this.lastCommentsVideoId && activeWorkId !== this.lastCommentsVideoId) {
      this.lastComments = [];
      this.lastCommentsVideoId = null;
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
        try {
          const cdp = await this.getCdpSession(page);
          const { targetInfo } = (await cdp.send('Target.getTargetInfo')) as { targetInfo: { targetId: string } };
          const { windowId, bounds } = (await cdp.send('Browser.getWindowForTarget', {
            targetId: targetInfo.targetId,
          })) as { windowId: number; bounds: { windowState?: string } };
          if (bounds?.windowState === 'minimized') {
            await cdp.send('Browser.setWindowBounds', {
              windowId,
              bounds: { windowState: 'normal' },
            });
          }
        } catch {
          // Non-fatal: still attempt bringToFront
        }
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
      this.lastComments = [];
      this.lastCommentsVideoId = null;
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
            this.lastComments = [];
            this.lastCommentsVideoId = null;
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

      const currentVideoId = state.video?.id ?? state.imagePost?.id ?? null;
      this.lastComments = comments;
      this.lastCommentsVideoId = currentVideoId;
      return { videoId: currentVideoId, gate: state.gate, comments };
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

  async submitPublicComment(options: { text: string; expectedVideoId: string; signal?: AbortSignal }) {
    const cleaned = options.text.trim().slice(0, 200);
    if (!cleaned) throw new Error('公开评论正文不能为空。');

    return this.withLock(async () => {
      const page = await this.ensurePage(options.signal);
      const state = await this.inspectPage(page);
      if (state.gate.loginRequired || state.gate.verificationRequired || state.gate.privateChatVisible) {
        return { outcome: 'not-sent' as const, gate: state.gate, message: state.gate.message || '当前界面受门禁保护，未发送评论。' };
      }
      const activeId = state.video?.id ?? state.imagePost?.id;
      if (!activeId || activeId !== options.expectedVideoId) {
        return { outcome: 'not-sent' as const, gate: state.gate, message: '作品已切换或未核实，已取消公开评论发布。' };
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
        return { outcome: 'not-sent' as const, gate: state.gate, message: '未找到可见的抖音公开评论输入框，已取消。' };
      }

      // Guard: refuse if a reply-to-user banner is active so public comments never accidentally reply to someone
      const isReplyMode = await page
        .evaluate(() => Boolean(document.querySelector('[data-e2e="comment-reply-target"]')))
        .catch(() => false);
      if (isReplyMode) {
        return { outcome: 'not-sent' as const, gate: state.gate, message: '当前评论框处于回复他人状态，未发起公开评论。' };
      }

      await composer.click({ timeout: 3_000 });
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.insertText(cleaned);
      await sleep(300, options.signal);

      // Find explicit submit button inside comment input container
      const clickedSubmit = await page.evaluate(() => {
        const container = document.querySelector('.comment-input-inner-container');
        if (!container) return false;
        const buttons = [...container.querySelectorAll<HTMLElement>('button, span[role="button"], .commentInput-right-ct > div:last-child, .commentInput-right-ct span')];
        const submit = buttons.find((el) => {
          const r = el.getBoundingClientRect();
          if (r.width < 12 || r.height < 12) return false;
          const label = (el.textContent || el.getAttribute('aria-label') || '').trim();
          return label === '发送' || label === '评论' || el.className.includes('submit');
        });
        if (submit) {
          submit.click();
          return true;
        }
        return false;
      });

      if (!clickedSubmit) {
        await page.keyboard.press('Enter').catch(() => {});
      }

      await sleep(1800, options.signal);
      const afterText = await composer.textContent().catch(() => '');
      const visibleInList = await page
        .evaluate((needle) => {
          const items = [...document.querySelectorAll('[data-e2e="comment-item"]')];
          return items.some((el) => (el.textContent || '').includes(needle));
        }, cleaned.slice(0, 24))
        .catch(() => false);

      const postGate = await this.inspectPage(page);
      if (visibleInList || (!afterText?.trim() && !postGate.gate.verificationRequired && !postGate.gate.loginRequired)) {
        return { outcome: 'confirmed' as const, gate: postGate.gate, message: '已确认公开评论发布。' };
      }
      return {
        outcome: 'uncertain' as const,
        gate: postGate.gate,
        message: '已触发提交但未能回读确认评论送达，已暂停后续自动评论并保留待人工核对收据。',
      };
    }, options.signal);
  }

  async forwardVideoCard(options: {
    recipientName: string;
    isGroup: boolean;
    expectedVideoId: string;
    signal?: AbortSignal;
  }) {
    return this.withLock(async () => {
      const page = await this.ensurePage(options.signal);
      const state = await this.inspectPage(page);
      if (state.gate.loginRequired || state.gate.verificationRequired || state.gate.privateChatVisible) {
        return { outcome: 'not-sent' as const, gate: state.gate, message: state.gate.message || '当前存在门禁遮挡，未执行分享。' };
      }
      const activeId = state.video?.id ?? state.imagePost?.id;
      if (!activeId || activeId !== options.expectedVideoId) {
        return { outcome: 'not-sent' as const, gate: state.gate, message: '当前播放作品与目标作品不一致，未执行分享。' };
      }

      const shareIcon = page
        .locator('[data-e2e="feed-active-video"] [data-e2e="video-player-share"], [data-e2e="video-player-share"]')
        .first();
      if ((await shareIcon.count()) === 0 || !(await shareIcon.isVisible().catch(() => false))) {
        return { outcome: 'not-sent' as const, gate: state.gate, message: '未找到抖音官方分享入口按钮。' };
      }

      await shareIcon.hover({ timeout: 3_000 }).catch(() => {});
      await shareIcon.click({ timeout: 3_000 }).catch(() => {});
      await sleep(900, options.signal);

      const sendResult = await page.evaluate(
        ({ name, isGroup }) => {
          const panel = [...document.querySelectorAll('[data-e2e="video-share-container"], .lC5eOSqy')].find((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 80 && r.height > 80;
          });
          if (!panel) return { status: 'no-panel' as const };

          const rows = [...panel.querySelectorAll<HTMLElement>('.otFjqQEX, [data-e2e="share-friend-row"], [data-e2e="share-group-row"]')];
          const matched = rows.filter((row) => {
            const rowName = (
              row.querySelector('.EnYt_IKl, [data-e2e="share-friend-name"], [data-e2e="share-group-name"]')?.textContent ||
              row.textContent ||
              ''
            ).trim();
            const rowIsGroup =
              row.getAttribute('data-is-group') === 'true' ||
              row.getAttribute('data-e2e') === 'share-group-row' ||
              Boolean(row.querySelector('[data-e2e="group-avatar"], [class*="GroupAvatar"]'));
            return rowName.includes(name) && rowIsGroup === isGroup;
          });
          if (matched.length === 0) return { status: 'not-found' as const };
          if (matched.length > 1) return { status: 'ambiguous' as const };
          const targetRow = matched[0]!;
          const btn = targetRow.querySelector<HTMLElement>('.xu0OjnsQ, [data-e2e="share-friend-send"], [data-e2e="share-group-send"], button');
          if (!btn) return { status: 'no-button' as const };
          if ((btn.textContent || '').includes('已分享') || (btn.textContent || '').includes('已发送')) {
            return { status: 'already-sent' as const };
          }
          btn.click();
          return { status: 'clicked' as const };
        },
        { name: options.recipientName, isGroup: options.isGroup },
      );

      if (sendResult.status !== 'clicked' && sendResult.status !== 'already-sent') {
        const reasons: Record<string, string> = {
          'no-panel': '未能打开抖音分享好友面板。',
          'not-found': `分享面板中未找到许可对象「${options.recipientName}」。`,
          ambiguous: `分享面板存在多个同名候选「${options.recipientName}」，为防误发已中止。`,
          'no-button': '未定位到该收件人的发送按钮。',
        };
        return { outcome: 'not-sent' as const, gate: state.gate, message: reasons[sendResult.status] || '未发起分享。' };
      }

      if (sendResult.status === 'already-sent') {
        return { outcome: 'confirmed' as const, gate: state.gate, message: `面板显示已向「${options.recipientName}」发送过该作品。` };
      }

      await sleep(1200, options.signal);
      const confirmed = await page
        .evaluate((name) => {
          const panel = document.querySelector('[data-e2e="video-share-container"], .lC5eOSqy');
          if (!panel) return false;
          const rows = [...panel.querySelectorAll('.otFjqQEX, [data-e2e="share-friend-row"], [data-e2e="share-group-row"]')];
          const row = rows.find((r) => (r.textContent || '').includes(name));
          return Boolean(row && /(?:已分享|已发送)/.test(row.textContent || ''));
        }, options.recipientName)
        .catch(() => false);

      return {
        outcome: confirmed ? ('confirmed' as const) : ('uncertain' as const),
        gate: (await this.inspectPage(page)).gate,
        message: confirmed
          ? `已确认通过官方面板将作品分享给「${options.recipientName}」。`
          : `已点击分享给「${options.recipientName}」但未能确认回执，已留待人工核对，不会自动重发。`,
      };
    }, options.signal);
  }

  async composeStoryboard(frames: CapturedFrame[], signal?: AbortSignal) {
    if (frames.length < 2) return null;
    return this.withLock(async () => {
      if (!this.isOpen() || !this.page) return null;
      const inputs = frames.slice(0, 6).map((f, idx) => ({
        dataUrl: `data:${f.mimeType};base64,${f.data}`,
        badge: `[${idx + 1}]${f.playbackTimeSec !== null && f.playbackTimeSec !== undefined ? ` ${f.playbackTimeSec}s` : ''}`,
      }));

      const composed = await this.page.evaluate(async (items) => {
        const imgs = await Promise.all(
          items.map(
            (item) =>
              new Promise<{ img: HTMLImageElement; badge: string } | null>((resolve) => {
                const img = new Image();
                img.onload = () => resolve({ img, badge: item.badge });
                img.onerror = () => resolve(null);
                img.src = item.dataUrl;
              }),
          ),
        );
        const valid = imgs.filter((x): x is { img: HTMLImageElement; badge: string } => Boolean(x && x.img.naturalWidth > 0));
        if (valid.length < 2) return null;

        const cols = valid.length <= 2 ? 2 : valid.length <= 4 ? 2 : 3;
        const rows = Math.ceil(valid.length / cols);
        const first = valid[0]!.img;
        const aspect = first.naturalWidth / Math.max(1, first.naturalHeight);
        // Keep total pixel budget around ~480,000 pixels for fast & cost-efficient VLM tokenization
        const targetPixels = 480_000;
        const cellPixels = targetPixels / (cols * rows);
        const cellH = Math.max(160, Math.min(420, Math.round(Math.sqrt(cellPixels / Math.max(0.4, Math.min(2.2, aspect))))));
        const cellW = Math.max(140, Math.min(480, Math.round(cellH * Math.max(0.45, Math.min(2.0, aspect)))));
        const gap = 6;
        const headerH = 22;

        const canvas = document.createElement('canvas');
        canvas.width = cols * cellW + (cols + 1) * gap;
        canvas.height = rows * (cellH + headerH) + (rows + 1) * gap;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;

        ctx.fillStyle = '#121212';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        for (let i = 0; i < valid.length; i++) {
          const col = i % cols;
          const row = Math.floor(i / cols);
          const x = gap + col * (cellW + gap);
          const y = gap + row * (cellH + headerH + gap);

          // Draw badge header bar
          ctx.fillStyle = '#242424';
          ctx.fillRect(x, y, cellW, headerH);
          ctx.fillStyle = '#f8fafc';
          ctx.font = 'bold 13px sans-serif';
          ctx.fillText(valid[i]!.badge, x + 6, y + 15);

          // Letterbox-fit image inside cell
          const img = valid[i]!.img;
          const scale = Math.min(cellW / img.naturalWidth, cellH / img.naturalHeight);
          const dw = Math.round(img.naturalWidth * scale);
          const dh = Math.round(img.naturalHeight * scale);
          const dx = x + Math.floor((cellW - dw) / 2);
          const dy = y + headerH + Math.floor((cellH - dh) / 2);
          ctx.fillStyle = '#000000';
          ctx.fillRect(x, y + headerH, cellW, cellH);
          ctx.drawImage(img, dx, dy, dw, dh);
        }

        const encoded = canvas.toDataURL('image/jpeg', 0.78);
        canvas.width = 0;
        canvas.height = 0;
        if (!encoded.startsWith('data:image/jpeg;base64,')) return null;
        return {
          data: encoded.slice('data:image/jpeg;base64,'.length),
          cols,
          rows,
        };
      }, inputs);

      if (!composed) return null;
      return {
        frame: {
          mimeType: 'image/jpeg' as const,
          data: composed.data,
          label: `分镜拼图（${frames.length} 格）`,
          videoId: frames[0]?.videoId ?? null,
          timestampMs: Date.now(),
        },
        cols: composed.cols,
        rows: composed.rows,
      };
    }, signal);
  }

  async recordVideoAudio(options: { seconds?: number; signal?: AbortSignal } = {}) {
    const seconds = Math.max(1, Math.min(10, options.seconds ?? 6));
    return this.withLock(async () => {
      const page = await this.ensurePage(options.signal);
      const state = await this.inspectPage(page);
      if (state.gate.loginRequired || state.gate.verificationRequired) {
        throw new Error(state.gate.message || '当前界面存在登录或验证门禁，未录制视频音轨。');
      }
      if (state.pageKind !== 'video' || !state.video) {
        throw new Error('当前页面没有正在播放的抖音视频，无法采集音轨。');
      }

      const recorded = await page.evaluate(async (durationSec) => {
        const videos = [...document.querySelectorAll('video')]
          .filter((v) => {
            const r = v.getBoundingClientRect();
            return r.width >= 100 && r.height >= 100 && v.readyState >= 2;
          })
          .sort((a, b) => {
            const ra = a.getBoundingClientRect();
            const rb = b.getBoundingClientRect();
            return rb.width * rb.height - ra.width * ra.height;
          });
        const video = videos[0] as (HTMLVideoElement & { captureStream?: () => MediaStream; mozCaptureStream?: () => MediaStream }) | undefined;
        if (!video) return { ok: false, error: '未找到可用的视频播放器元素。' };

        if (video.paused) {
          await video.play().catch(() => {});
        }

        const captureFn = video.captureStream || video.mozCaptureStream;
        if (typeof captureFn !== 'function') {
          return { ok: false, error: '当前浏览器不支持从视频元素提取音轨（captureStream 不可用）。' };
        }
        const stream = captureFn.call(video);
        const audioTracks = stream.getAudioTracks();
        if (audioTracks.length === 0) {
          return { ok: false, error: '当前视频未检测到可录制的音频轨道（可能无声或受跨域保护）。' };
        }
        const audioOnlyStream = new MediaStream(audioTracks);
        const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
          ? 'audio/webm;codecs=opus'
          : MediaRecorder.isTypeSupported('audio/webm')
            ? 'audio/webm'
            : '';
        const recorder = mime ? new MediaRecorder(audioOnlyStream, { mimeType: mime }) : new MediaRecorder(audioOnlyStream);
        const chunks: Blob[] = [];
        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };

        const done = new Promise<void>((resolve) => {
          recorder.onstop = () => resolve();
        });
        recorder.start(250);
        await new Promise((resolve) => setTimeout(resolve, durationSec * 1000));
        if (recorder.state !== 'inactive') recorder.stop();
        await done;
        audioTracks.forEach((t) => t.stop());

        const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size === 0) return { ok: false, error: '录取到的音轨为空（可能处于静音编码或无声片段）。' };
        const buf = await blob.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
        return {
          ok: true,
          audioBase64: btoa(binary),
          mimeType: blob.type || 'audio/webm',
        };
      }, seconds);

      if (!recorded.ok || !recorded.audioBase64) {
        throw new Error(recorded.error || '采集抖音视频音轨失败。');
      }

      return {
        audioBase64: recorded.audioBase64,
        mimeType: recorded.mimeType || 'audio/webm',
        durationSec: seconds,
        videoId: state.video.id,
        gate: state.gate,
      };
    }, options.signal);
  }

  private async ensureImPage(signal?: AbortSignal): Promise<Page> {
    await this.ensurePage(signal);
    if (!this.context) throw new Error('专用浏览器上下文尚未就绪。');
    if (this.imPage && !this.imPage.isClosed()) return this.imPage;
    const im = await this.context.newPage();
    await im.goto(DOUYIN_RECOMMEND_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await sleep(1600, signal);
    // Keep background video paused on IM page so it consumes zero audio/bandwidth
    await im.evaluate(() => {
      for (const v of document.querySelectorAll('video')) v.pause();
    }).catch(() => {});
    this.imPage = im;
    return im;
  }

  private async ensureImDialogOpen(im: Page, signal?: AbortSignal): Promise<GateStatus> {
    const gate = (await this.inspectPage(im)).gate;
    if (gate.loginRequired || gate.verificationRequired) return gate;

    const dialog = im.locator('[data-e2e="im-dialog"]').first();
    if ((await dialog.count()) === 0 || !(await dialog.isVisible().catch(() => false))) {
      const entry = im.locator('[data-e2e="im-entry"]').first();
      if ((await entry.count()) > 0 && (await entry.isVisible().catch(() => false))) {
        await entry.click({ timeout: 3_000 }).catch(() => {});
        await sleep(1200, signal);
      }
    }
    return (await this.inspectPage(im)).gate;
  }

  async listChatContacts(signal?: AbortSignal) {
    return this.withLock(async () => {
      const im = await this.ensureImPage(signal);
      const gate = await this.ensureImDialogOpen(im, signal);
      if (gate.loginRequired || gate.verificationRequired) {
        return { gate, contacts: [] };
      }

      const rawContacts = await im.evaluate(() => {
        const dialog = document.querySelector('[data-e2e="im-dialog"]');
        if (!dialog) return [];
        const items = [...dialog.querySelectorAll<HTMLElement>('[data-e2e="conversation-item"]')];
        const out: Array<{
          nativeId: string;
          displayName: string;
          isGroup: boolean;
          lastSnippet: string;
          unreadCount: number;
        }> = [];
        for (const row of items) {
          const texts = [...row.querySelectorAll('span, div, p')]
            .filter((el) => el.childElementCount === 0)
            .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
            .filter(Boolean);
          const displayName = texts[0] || '';
          if (!displayName) continue;
          const isGroup =
            row.getAttribute('data-is-group') === 'true' ||
            Boolean(row.querySelector('[data-e2e="group-avatar"], [class*="GroupAvatar"]')) ||
            /\(\d+\)$/.test(displayName);
          const nativeId =
            row.getAttribute('data-conversation-id') ||
            row.getAttribute('data-user-id') ||
            row.getAttribute('data-e2e-cid') ||
            '';
          const badgeText = (row.querySelector('[class*="badge"], [data-e2e="unread-count"]')?.textContent || '').trim();
          const unreadCount = /^\d+$/.test(badgeText) ? Number(badgeText) : 0;
          const lastSnippet = texts.slice(1).join(' ').slice(0, 120);
          out.push({ nativeId, displayName: displayName.slice(0, 100), isGroup, lastSnippet, unreadCount });
          if (out.length >= 40) break;
        }
        return out;
      });

      const contacts: DouyinChatContact[] = rawContacts.map((item) => {
        const identityKind = item.nativeId ? 'platform-id' : 'name-kind-binding';
        const seed = `${item.isGroup ? 'group' : 'direct'}\0${item.nativeId || item.displayName}`;
        const id = `conv:${createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 24)}`;
        return {
          id,
          displayName: item.displayName,
          isGroup: item.isGroup,
          identityKind,
          lastSnippet: item.lastSnippet,
          unreadCount: item.unreadCount,
        };
      });

      return { gate, contacts };
    }, signal);
  }

  async readChatMessages(options: {
    contactName: string;
    isGroup: boolean;
    groupMentionNames?: string[];
    maxCount?: number;
    signal?: AbortSignal;
  }) {
    const maxCount = Math.max(1, Math.min(30, options.maxCount ?? 15));
    return this.withLock(async () => {
      const im = await this.ensureImPage(options.signal);
      const gate = await this.ensureImDialogOpen(im, options.signal);
      if (gate.loginRequired || gate.verificationRequired) {
        return { gate, found: false, messages: [] };
      }

      const clicked = await im.evaluate(
        ({ name, isGroup }) => {
          const dialog = document.querySelector('[data-e2e="im-dialog"]');
          if (!dialog) return false;
          const rows = [...dialog.querySelectorAll<HTMLElement>('[data-e2e="conversation-item"]')];
          const match = rows.find((row) => {
            const title = (row.textContent || '').trim();
            const rowGroup =
              row.getAttribute('data-is-group') === 'true' ||
              Boolean(row.querySelector('[data-e2e="group-avatar"], [class*="GroupAvatar"]'));
            return title.includes(name) && rowGroup === isGroup;
          });
          if (!match) return false;
          match.click();
          return true;
        },
        { name: options.contactName, isGroup: options.isGroup },
      );

      if (!clicked) return { gate, found: false, messages: [] };
      await sleep(900, options.signal);

      const mentionTokens = (options.groupMentionNames ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean);
      const rawMessages = await im.evaluate(
        ({ limit, mentions }) => {
          const dialog = document.querySelector('[data-e2e="im-dialog"]');
          if (!dialog) return [];
          const boxes = [...dialog.querySelectorAll<HTMLElement>('[data-e2e="message-item"], [class*="MessageBox"]')];
          const out: Array<{
            direction: 'incoming' | 'outgoing' | 'unknown';
            senderName: string;
            text: string;
            timeText: string;
            mentionsSelf: boolean;
            sharedVideoUrl?: string;
          }> = [];
          for (const box of boxes.slice(-limit)) {
            const cls = box.className || '';
            const direction =
              /self|right|outgoing|mine/i.test(cls)
                ? ('outgoing' as const)
                : /other|left|incoming/i.test(cls)
                  ? ('incoming' as const)
                  : ('incoming' as const);
            const senderName = (
              box.querySelector('[data-e2e="message-sender"], [data-e2e="sender-name"], [class*="avatarName"]')?.textContent || ''
            ).trim();
            const text = (box.innerText || box.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 500);
            if (!text) continue;
            const link = box.querySelector<HTMLAnchorElement>('a[href*="/video/"]');
            const sharedVideoUrl = link?.href || undefined;
            const lower = text.toLowerCase();
            const mentionsSelf = mentions.some((m) => lower.includes(`@${m}`) || lower.includes(`＠${m}`) || lower.includes(m));
            out.push({
              direction,
              senderName: senderName || (direction === 'outgoing' ? '我' : '对方'),
              text,
              timeText: '',
              mentionsSelf,
              sharedVideoUrl,
            });
          }
          return out;
        },
        { limit: maxCount, mentions: mentionTokens },
      );

      const messages: DouyinChatMessage[] = rawMessages.map((m) => ({
        messageId: computeChatMessageId(options.contactName, m),
        ...m,
      }));
      return { gate, found: true, messages };
    }, options.signal);
  }

  async sendChatReply(options: { contactName: string; isGroup: boolean; text: string; signal?: AbortSignal }) {
    const cleaned = options.text.trim().slice(0, 400);
    if (!cleaned) throw new Error('回复正文不能为空。');

    return this.withLock(async () => {
      const im = await this.ensureImPage(options.signal);
      const gate = await this.ensureImDialogOpen(im, options.signal);
      if (gate.loginRequired || gate.verificationRequired) {
        return { outcome: 'not-sent' as const, gate, message: gate.message || '消息页需要登录或验证。' };
      }

      const opened = await im.evaluate(
        ({ name, isGroup }) => {
          const dialog = document.querySelector('[data-e2e="im-dialog"]');
          if (!dialog) return false;
          const rows = [...dialog.querySelectorAll<HTMLElement>('[data-e2e="conversation-item"]')];
          const match = rows.find((row) => {
            const title = (row.textContent || '').trim();
            const rowGroup =
              row.getAttribute('data-is-group') === 'true' ||
              Boolean(row.querySelector('[data-e2e="group-avatar"], [class*="GroupAvatar"]'));
            return title.includes(name) && rowGroup === isGroup;
          });
          if (!match) return false;
          match.click();
          return true;
        },
        { name: options.contactName, isGroup: options.isGroup },
      );

      if (!opened) {
        return { outcome: 'not-sent' as const, gate, message: `消息列表中未定位到许可会话「${options.contactName}」。` };
      }
      await sleep(700, options.signal);

      const input = im.locator('[data-e2e="im-dialog"] [contenteditable="true"], [data-e2e="im-dialog"] textarea').first();
      if ((await input.count()) === 0 || !(await input.isVisible().catch(() => false))) {
        return { outcome: 'not-sent' as const, gate, message: '未找到消息输入框。' };
      }

      await input.click({ timeout: 3_000 });
      await im.keyboard.insertText(cleaned);
      await sleep(250, options.signal);
      await im.keyboard.press('Enter');
      await sleep(1400, options.signal);

      const confirmed = await im
        .evaluate((snippet) => {
          const dialog = document.querySelector('[data-e2e="im-dialog"]');
          if (!dialog) return false;
          const failed = dialog.querySelector('[class*="sendFail"], [data-e2e="message-failed"]');
          if (failed) return false;
          return (dialog.textContent || '').includes(snippet);
        }, cleaned.slice(0, 24))
        .catch(() => false);

      return {
        outcome: confirmed ? ('confirmed' as const) : ('uncertain' as const),
        gate,
        message: confirmed ? `已向「${options.contactName}」发送回复并回读确认。` : `已触发发送给「${options.contactName}」，但未能确认送达，已暂停不自动重发。`,
      };
    }, options.signal);
  }

  async applySilentMode(silent: boolean, options: { minimizeWindow?: boolean; signal?: AbortSignal } = {}) {
    return this.withLock(async () => {
      if (!this.isOpen() || !this.page) {
        return { applied: false, silent, minimized: false, windowState: 'closed', message: '专用浏览器未打开，已保存静默设置，下次打开生效。' };
      }
      await this.syncMuteOnPage(this.page, silent);
      const state = await this.inspectPage(this.page);

      if (!silent || options.minimizeWindow === false) {
        return { applied: true, silent, minimized: false, windowState: 'normal', message: silent ? '已开启网页静音。' : '已关闭静默静音模式。' };
      }
      if (state.gate.loginRequired || state.gate.verificationRequired) {
        return { applied: true, silent, minimized: false, windowState: 'normal', message: '已开启网页静音；当前存在登录或安全验证，暂不最小化窗口。' };
      }

      try {
        const cdp = await this.getCdpSession(this.page);
        const { targetInfo } = (await cdp.send('Target.getTargetInfo')) as { targetInfo: { targetId: string } };
        const { windowId, bounds } = (await cdp.send('Browser.getWindowForTarget', {
          targetId: targetInfo.targetId,
        })) as { windowId: number; bounds: { windowState?: string } };

        if (bounds?.windowState === 'fullscreen') {
          return { applied: true, silent, minimized: false, windowState: 'fullscreen', message: '窗口当前为全屏状态，已静音但保留用户全屏状态。' };
        }
        if (bounds?.windowState === 'minimized') {
          return { applied: true, silent, minimized: true, windowState: 'minimized', message: '专用窗口已处于静默最小化状态。' };
        }

        await cdp.send('Browser.setWindowBounds', {
          windowId,
          bounds: { windowState: 'minimized' },
        });
        const verify = (await cdp.send('Browser.getWindowForTarget', {
          targetId: targetInfo.targetId,
        })) as { bounds: { windowState?: string } };
        const confirmed = verify?.bounds?.windowState === 'minimized';
        return {
          applied: true,
          silent,
          minimized: confirmed,
          windowState: verify?.bounds?.windowState || 'unknown',
          message: confirmed ? '已开启静音并将专用窗口最小化（仍为有窗口 Edge，非无头模式）。' : '已开启静音，但未能确认窗口最小化状态。',
        };
      } catch (err) {
        return {
          applied: true,
          silent,
          minimized: false,
          windowState: 'unknown',
          message: `已开启静音；窗口最小化未生效（${err instanceof Error ? err.message : String(err)}）。`,
        };
      }
    }, options.signal);
  }

  async close(): Promise<void> {
    const cdp = this.cdpSession;
    const im = this.imPage;
    const ctx = this.context;
    this.cdpSession = null;
    this.imPage = null;
    this.context = null;
    this.page = null;
    if (cdp) await cdp.detach().catch(() => {});
    if (im && !im.isClosed()) await im.close().catch(() => {});
    if (ctx) await ctx.close().catch(() => {});
  }
}

export { canonicalDouyinVideoUrl };
