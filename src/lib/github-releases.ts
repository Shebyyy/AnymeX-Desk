/**
 * GitHub Releases Fetcher & Cache for AnymeX
 *
 * Fetches and caches releases from:
 * - https://github.com/RyanYuuki/AnymeX (Stable)
 * - https://github.com/Shebyyy/AnymeX-Preview (Beta)
 * - https://github.com/RyanYuuki/AnymeXExtensionRuntimeBridge (Plugin Bridge)
 *
 * Uses GitHub's REST API (with optional GITHUB_TOKEN) and falls back to the
 * public releases.atom feed (not subject to the 60 req/hr API IP limit).
 * Caches real responses in Cloudflare KV (SESSION namespace) with 6-hour TTL,
 * backed by in-memory isolate cache. Hardcoded fallbacks are never persisted to KV.
 */

export interface ReleaseVersionItem {
  tag: string;
  version: string;
  name: string;
  publishedAt: string;
  channel?: 'stable' | 'beta';
  isLatest?: boolean;
  url: string;
}

export interface ReleasesPayload {
  stable: ReleaseVersionItem[];
  beta: ReleaseVersionItem[];
  plugin: ReleaseVersionItem[];
  latest: {
    stable: ReleaseVersionItem | null;
    beta: ReleaseVersionItem | null;
    plugin: ReleaseVersionItem | null;
  };
  cachedAt: number;
}

// Built-in fallbacks if GitHub is unreachable and KV has no cached real data
const FALLBACK_STABLE: ReleaseVersionItem[] = [
  { tag: 'v3.2.2', version: '3.2.2', name: 'v3.2.2', publishedAt: '2026-11-30T20:06:17Z', channel: 'stable', isLatest: true, url: 'https://github.com/RyanYuuki/AnymeX/releases/tag/v3.2.2' },
  { tag: 'v3.2.1', version: '3.2.1', name: 'v3.2.1', publishedAt: '2026-11-25T17:45:52Z', channel: 'stable', isLatest: false, url: 'https://github.com/RyanYuuki/AnymeX/releases/tag/v3.2.1' },
  { tag: 'v3.2.0', version: '3.2.0', name: 'v3.2.0', publishedAt: '2026-10-27T19:38:48Z', channel: 'stable', isLatest: false, url: 'https://github.com/RyanYuuki/AnymeX/releases/tag/v3.2.0' },
];

const FALLBACK_BETA: ReleaseVersionItem[] = [
  { tag: 'v3.2.1+1-beta', version: '3.2.1+1-beta', name: 'v3.2.1+1-beta', publishedAt: '2026-11-29T20:18:42Z', channel: 'beta', isLatest: true, url: 'https://github.com/Shebyyy/AnymeX-Preview/releases/tag/v3.2.1%2B1-beta' },
  { tag: 'v3.2.1-beta', version: '3.2.1-beta', name: 'v3.2.1-beta', publishedAt: '2026-11-29T08:02:24Z', channel: 'beta', isLatest: false, url: 'https://github.com/Shebyyy/AnymeX-Preview/releases/tag/v3.2.1-beta' },
  { tag: 'v3.2.0+10-beta', version: '3.2.0+10-beta', name: 'v3.2.0+10-beta', publishedAt: '2026-11-25T17:00:48Z', channel: 'beta', isLatest: false, url: 'https://github.com/Shebyyy/AnymeX-Preview/releases/tag/v3.2.0%2B10-beta' },
];

const FALLBACK_PLUGIN: ReleaseVersionItem[] = [
  { tag: 'v2.7.8', version: '2.7.8', name: 'v2.7.8', publishedAt: '2026-11-29T19:11:56Z', isLatest: true, url: 'https://github.com/RyanYuuki/AnymeXExtensionRuntimeBridge/releases/tag/v2.7.8' },
  { tag: 'v2.7.7', version: '2.7.7', name: 'v2.7.7', publishedAt: '2026-11-28T12:31:53Z', isLatest: false, url: 'https://github.com/RyanYuuki/AnymeXExtensionRuntimeBridge/releases/tag/v2.7.7' },
  { tag: 'v2.7.6', version: '2.7.6', name: 'v2.7.6', publishedAt: '2026-11-26T20:09:33Z', isLatest: false, url: 'https://github.com/RyanYuuki/AnymeXExtensionRuntimeBridge/releases/tag/v2.7.6' },
];

export const FALLBACK_RELEASES: ReleasesPayload = {
  stable: FALLBACK_STABLE,
  beta: FALLBACK_BETA,
  plugin: FALLBACK_PLUGIN,
  latest: {
    stable: FALLBACK_STABLE[0] ?? null,
    beta: FALLBACK_BETA[0] ?? null,
    plugin: FALLBACK_PLUGIN[0] ?? null,
  },
  cachedAt: 0,
};

const KV_CACHE_KEY = 'gh_releases:all:v2';
const CACHE_TTL_SECONDS = 60 * 60 * 6; // 6 hours (saves KV daily write quota)
const MEMORY_TTL_MS = 60 * 60 * 1000; // 1 hour in worker memory
const FALLBACK_RETRY_MS = 60 * 1000; // Retry quickly if only hardcoded fallbacks were available

let inMemoryCache: { data: ReleasesPayload; expiry: number } | null = null;

export function resetReleasesMemoryCache(): void {
  inMemoryCache = null;
}

function normalizeTagVersion(tag: string): string {
  return tag.replace(/^[vV]/, '').trim();
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

export function parseReleasesAtom(xml: string, channel?: 'stable' | 'beta'): ReleaseVersionItem[] {
  const items: ReleaseVersionItem[] = [];
  for (const match of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const block = match[1];
    const hrefMatch = block.match(/<link[^>]*href="([^"]+)"/);
    const href = hrefMatch ? decodeXmlEntities(hrefMatch[1]) : '';
    const tagPart = href.split('/releases/tag/')[1]?.split(/[?#]/)[0] ?? '';
    let tag = tagPart;
    try {
      tag = decodeURIComponent(tagPart);
    } catch {
      tag = tagPart;
    }
    if (!tag) continue;

    const titleRaw = block.match(/<title[^>]*>([\s\S]*?)<\/title>/)?.[1] ?? '';
    const title = decodeXmlEntities(titleRaw).trim() || tag;
    const updated = (block.match(/<updated>([^<]*)<\/updated>/)?.[1] ?? '').trim();

    items.push({
      tag,
      version: normalizeTagVersion(tag),
      name: title,
      publishedAt: updated,
      channel,
      isLatest: items.length === 0,
      url: href,
    });
    if (items.length >= 15) break;
  }
  return items;
}

async function fetchWithTimeout(url: string, headers: Record<string, string>, timeoutMs = 8000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal, headers });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRepoReleasesApi(
  repo: string,
  channel?: 'stable' | 'beta',
  githubToken?: string,
): Promise<ReleaseVersionItem[]> {
  const headers: Record<string, string> = {
    'user-agent': 'AnymeXDesk-Releases/1.0 (+https://anymex-desk.asheby.workers.dev)',
    accept: 'application/vnd.github.v3+json',
  };
  if (githubToken?.trim()) {
    headers.authorization = `Bearer ${githubToken.trim()}`;
  }

  try {
    const res = await fetchWithTimeout(
      `https://api.github.com/repos/${repo}/releases?per_page=15`,
      headers,
    );
    if (!res.ok) return [];

    const json = (await res.json()) as Array<{
      tag_name: string;
      name: string;
      published_at: string;
      html_url: string;
      draft: boolean;
    }>;

    if (!Array.isArray(json)) return [];

    return json
      .filter((r) => !r.draft && r.tag_name)
      .map((r, i) => ({
        tag: r.tag_name,
        version: normalizeTagVersion(r.tag_name),
        name: r.name || r.tag_name,
        publishedAt: r.published_at,
        channel,
        isLatest: i === 0,
        url: r.html_url,
      }));
  } catch {
    return [];
  }
}

async function fetchRepoReleasesAtom(repo: string, channel?: 'stable' | 'beta'): Promise<ReleaseVersionItem[]> {
  try {
    const res = await fetchWithTimeout(`https://github.com/${repo}/releases.atom`, {
      'user-agent': 'AnymeXDesk-Releases/1.0 (+https://anymex-desk.asheby.workers.dev)',
      accept: 'application/atom+xml, application/xml, text/xml',
    });
    if (!res.ok) return [];
    const xml = await res.text();
    return parseReleasesAtom(xml, channel);
  } catch {
    return [];
  }
}

async function fetchRepoReleases(
  repo: string,
  channel?: 'stable' | 'beta',
  githubToken?: string,
): Promise<ReleaseVersionItem[]> {
  const apiReleases = await fetchRepoReleasesApi(repo, channel, githubToken);
  if (apiReleases.length > 0) return apiReleases;
  return fetchRepoReleasesAtom(repo, channel);
}

/**
 * Fetch all releases with multi-tier caching (Memory -> KV -> GitHub API / Atom -> Fallback).
 * Never persists hardcoded fallbacks to KV so transient rate limits cannot poison the cache.
 */
export async function getCachedReleases(
  kv?: KVNamespace | null,
  githubToken?: string,
): Promise<ReleasesPayload> {
  const now = Date.now();

  // Tier 1: Check memory cache
  if (inMemoryCache && inMemoryCache.expiry > now) {
    return inMemoryCache.data;
  }

  // Tier 2: Check KV cache
  let kvCached: ReleasesPayload | null = null;
  if (kv) {
    try {
      const cached = await kv.get<ReleasesPayload>(KV_CACHE_KEY, 'json');
      if (cached && cached.cachedAt > 0 && cached.stable?.length > 0) {
        kvCached = cached;
        inMemoryCache = { data: cached, expiry: now + MEMORY_TTL_MS };
        return cached;
      }
    } catch {
      // Ignore KV error and proceed to fetch
    }
  }

  // Tier 3: Fetch fresh releases from GitHub (REST API with optional token, falling back to Atom)
  try {
    const [stable, beta, plugin] = await Promise.all([
      fetchRepoReleases('RyanYuuki/AnymeX', 'stable', githubToken),
      fetchRepoReleases('Shebyyy/AnymeX-Preview', 'beta', githubToken),
      fetchRepoReleases('RyanYuuki/AnymeXExtensionRuntimeBridge', undefined, githubToken),
    ]);

    const allFetched = stable.length > 0 && beta.length > 0 && plugin.length > 0;
    const resultStable = stable.length > 0 ? stable : (kvCached?.stable?.length ? kvCached.stable : FALLBACK_STABLE);
    const resultBeta = beta.length > 0 ? beta : (kvCached?.beta?.length ? kvCached.beta : FALLBACK_BETA);
    const resultPlugin = plugin.length > 0 ? plugin : (kvCached?.plugin?.length ? kvCached.plugin : FALLBACK_PLUGIN);

    const payload: ReleasesPayload = {
      stable: resultStable,
      beta: resultBeta,
      plugin: resultPlugin,
      latest: {
        stable: resultStable[0] ?? null,
        beta: resultBeta[0] ?? null,
        plugin: resultPlugin[0] ?? null,
      },
      cachedAt: allFetched ? now : 0,
    };

    // Use a short retry TTL if any channel had to use fallback data
    inMemoryCache = {
      data: payload,
      expiry: now + (allFetched ? MEMORY_TTL_MS : FALLBACK_RETRY_MS),
    };

    // Only persist to KV when all channels returned live GitHub data
    if (kv && allFetched) {
      try {
        await kv.put(KV_CACHE_KEY, JSON.stringify(payload), { expirationTtl: CACHE_TTL_SECONDS });
      } catch {
        // KV put error is non-fatal
      }
    }

    return payload;
  } catch {
    return kvCached ?? FALLBACK_RELEASES;
  }
}
