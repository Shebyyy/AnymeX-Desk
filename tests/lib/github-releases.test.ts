import { describe, expect, test } from 'bun:test';
import {
  getCachedReleases,
  parseReleasesAtom,
  resetReleasesMemoryCache,
} from '../../src/lib/github-releases';

describe('parseReleasesAtom', () => {
  test('parses release entries including encoded + tags', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <updated>2026-11-29T20:18:42Z</updated>
          <link rel="alternate" type="text/html" href="https://github.com/Shebyyy/AnymeX-Preview/releases/tag/v3.2.1%2B1-beta"/>
          <title>v3.2.1+1-beta</title>
        </entry>
        <entry>
          <updated>2026-11-29T08:02:24Z</updated>
          <link rel="alternate" type="text/html" href="https://github.com/Shebyyy/AnymeX-Preview/releases/tag/v3.2.1-beta"/>
          <title>v3.2.1-beta</title>
        </entry>
      </feed>`;

    const items = parseReleasesAtom(xml, 'beta');
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      tag: 'v3.2.1+1-beta',
      version: '3.2.1+1-beta',
      channel: 'beta',
      isLatest: true,
    });
    expect(items[1].isLatest).toBe(false);
  });
});

describe('getCachedReleases', () => {
  test('returns valid stable, beta, and plugin release structures with fallbacks', async () => {
    resetReleasesMemoryCache();
    // Calling with null kv returns data (either fetched or fallback)
    const releases = await getCachedReleases(null);
    expect(releases).toBeDefined();
    expect(Array.isArray(releases.stable)).toBe(true);
    expect(Array.isArray(releases.beta)).toBe(true);
    expect(Array.isArray(releases.plugin)).toBe(true);

    expect(releases.stable.length).toBeGreaterThan(0);
    expect(releases.beta.length).toBeGreaterThan(0);
    expect(releases.plugin.length).toBeGreaterThan(0);

    expect(releases.latest.stable).toBeDefined();
    expect(releases.latest.beta).toBeDefined();
    expect(releases.latest.plugin).toBeDefined();

    // Verify tag formats
    expect(releases.latest.stable?.tag).toMatch(/^v?\d/);
    expect(releases.latest.beta?.tag).toMatch(/^v?\d/);
    expect(releases.latest.plugin?.tag).toMatch(/^v?\d/);
  });

  test('never writes hardcoded fallbacks to KV when all upstream requests fail', async () => {
    resetReleasesMemoryCache();
    const originalFetch = globalThis.fetch;
    let kvPutCalls = 0;
    const mockKv = {
      get: async () => null,
      put: async () => {
        kvPutCalls++;
      },
    } as unknown as KVNamespace;

    globalThis.fetch = (async () => new Response('rate limited', { status: 403 })) as typeof fetch;
    try {
      const releases = await getCachedReleases(mockKv);
      expect(releases.cachedAt).toBe(0);
      expect(kvPutCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
      resetReleasesMemoryCache();
    }
  });

  test('cached releases are served consistently', async () => {
    const r1 = await getCachedReleases(null);
    const r2 = await getCachedReleases(null);
    expect(r1.latest.stable?.version).toBe(r2.latest.stable?.version);
  });
});
