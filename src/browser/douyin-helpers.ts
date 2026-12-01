import type { WatchTopicScope } from '../types.js';

export const DOUYIN_ORIGIN = 'https://www.douyin.com';
export const DOUYIN_RECOMMEND_URL = `${DOUYIN_ORIGIN}/?recommend=1&from_nav=1`;

export function buildDouyinSearchUrl(query: string): string {
  return `${DOUYIN_ORIGIN}/search/${encodeURIComponent(query.trim())}`;
}

export function isValidDouyinWorkUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'www.douyin.com' && host !== 'douyin.com') return false;
    return /^\/(?:video|note)\/\d{4,32}\/?$/.test(parsed.pathname) || Boolean(parsed.searchParams.get('modal_id'));
  } catch {
    return false;
  }
}

export function extractDouyinWorkId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const match = /\/(?:video|note)\/(\d{4,32})/.exec(parsed.pathname);
    if (match?.[1]) return match[1];
    const modal = parsed.searchParams.get('modal_id') || parsed.searchParams.get('aweme_id');
    return modal && /^\d{4,32}$/.test(modal) ? modal : null;
  } catch {
    return null;
  }
}

export function canonicalDouyinVideoUrl(videoId: string): string {
  return `${DOUYIN_ORIGIN}/video/${videoId}`;
}

export function extractHashtags(text: string | null | undefined): string[] {
  if (!text) return [];
  const tags = new Set<string>();
  const regex = /#([^#\s\n@]{1,40})/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    const clean = m[1]?.trim();
    if (clean) tags.add(clean);
  }
  return [...tags];
}

export function matchesWatchTopicScope(
  candidate: { title?: string | null; author?: string | null; tags?: string[] },
  scope: Pick<WatchTopicScope, 'mode' | 'topics' | 'excludeKeywords'>,
): { matched: boolean; reason: string } {
  const haystack = [candidate.title || '', candidate.author || '', ...(candidate.tags ?? [])]
    .join(' ')
    .toLowerCase();

  for (const excluded of scope.excludeKeywords) {
    const token = excluded.trim().toLowerCase();
    if (token && haystack.includes(token)) {
      return { matched: false, reason: `命中排除关键词「${excluded}」。` };
    }
  }

  if (scope.mode === 'topic' && scope.topics.length > 0) {
    const matchedTopic = scope.topics.find((t) => {
      const token = t.trim().toLowerCase();
      return token && haystack.includes(token);
    });
    if (!matchedTopic) {
      return { matched: false, reason: `未命中目标主题 [${scope.topics.join('、')}]。` };
    }
    return { matched: true, reason: `命中主题「${matchedTopic}」。` };
  }

  return { matched: true, reason: '符合推荐流观看范围。' };
}
