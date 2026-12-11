import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { Actor } from 'apify';
import { load } from 'cheerio';
import type { CheerioAPI } from 'crawlee';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    GOTO_RESOLVE_BUDGET_MILLIS,
    gotoBudgetMillis,
    resolveGoogleRedirectUrls,
    scrapeOrganicResults,
} from '../src/google-search/google-extractors-urls.js';

const { gotScrapingMock } = vi.hoisted(() => ({ gotScrapingMock: vi.fn() }));

vi.mock('crawlee', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    gotScraping: gotScrapingMock,
}));

const resolveUrls = async (urls: string[], options?: { needed?: number; seenUrls?: string[]; budgetMillis?: number }) => {
    const results = await resolveGoogleRedirectUrls(urls.map((url) => ({ title: 'title', url })), options);
    return results.map((result) => result.url);
};

// The shape of Google's "Verifying your request" page, as parsed by apify-store/google-search and apify/actor-web-search.
const waitPage = (delayMillis: number, next: string) => ({
    statusCode: 200,
    headers: {},
    body: `<html><script>var delayMillis=${delayMillis};var redirectUrl='${next}';</script></html>`,
});

describe('resolving Google redirect urls', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(Actor, 'createProxyConfiguration').mockResolvedValue(undefined);
    });

    it('leaves non-redirect urls untouched without requesting them', async () => {
        const urls = ['https://example.com/page', 'https://example.com/goto?url=abc', 'https://www.google.com/maps', 'https://www.google.de/url?q=abc'];

        expect(await resolveUrls(urls)).toEqual(urls);
        expect(gotScrapingMock).not.toHaveBeenCalled();
    });

    it('resolves redirect urls from the location header without following it, clicking once', async () => {
        gotScrapingMock.mockResolvedValue({ statusCode: 302, headers: { location: 'https://example.com/dest' } });

        expect(await resolveUrls(['https://www.google.com/goto?url=abc'])).toEqual(['https://example.com/dest']);
        expect(gotScrapingMock).toHaveBeenCalledTimes(1);
        expect(gotScrapingMock).toHaveBeenCalledWith(
            expect.objectContaining({ url: 'https://www.google.com/goto?url=abc', followRedirect: false }),
        );
    });

    it('drops the result when Google does not redirect, without clicking the link again', async () => {
        gotScrapingMock.mockResolvedValue({ statusCode: 403, headers: {}, body: '' });

        expect(await resolveUrls(['https://www.google.com/goto?url=abc'])).toEqual([]);
        expect(gotScrapingMock).toHaveBeenCalledTimes(1);
    });

    it('follows the wait page to its new link instead of clicking the original again', async () => {
        gotScrapingMock
            .mockResolvedValueOnce(waitPage(50, '/goto?url\\x3dNEXT\\x26gsessionid\\x3dS'))
            .mockResolvedValueOnce({ statusCode: 302, headers: { location: 'https://example.com/dest' } });

        expect(await resolveUrls(['https://www.google.com/goto?url=abc'])).toEqual(['https://example.com/dest']);
        expect(gotScrapingMock).toHaveBeenCalledTimes(2);
        expect(gotScrapingMock).toHaveBeenNthCalledWith(2, expect.objectContaining({ url: 'https://www.google.com/goto?url=NEXT&gsessionid=S' }));
    });

    it('gives up at once on a wait page that would end past the budget', async () => {
        gotScrapingMock.mockResolvedValue(waitPage(16_000, '/goto?url\\x3dNEXT'));

        const startedAt = Date.now();
        expect(await resolveUrls(['https://www.google.com/goto?url=abc'])).toEqual([]);
        expect(Date.now() - startedAt).toBeLessThan(500);
        expect(gotScrapingMock).toHaveBeenCalledTimes(1);
    });

    it('returns within the budget when Google does not answer', async () => {
        gotScrapingMock.mockImplementation(async ({ signal }: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }));

        const startedAt = Date.now();
        expect(await resolveUrls(['https://www.google.com/goto?url=a', 'https://www.google.com/goto?url=b'], { budgetMillis: 300 })).toEqual([]);
        expect(Date.now() - startedAt).toBeLessThan(800);
    });

    it('clicks only as many links as the search still needs, in rank order', async () => {
        gotScrapingMock.mockImplementation(async ({ url }: { url: string }) => ({
            statusCode: 302,
            headers: { location: `https://example.com/${new URL(url).searchParams.get('url')}` },
        }));
        const urls = [
            'https://example.com/direct',
            'https://www.google.com/goto?url=1',
            'https://www.google.com/goto?url=2',
            'https://www.google.com/goto?url=3',
            'https://www.google.com/goto?url=4',
            'https://www.google.com/goto?url=5',
            'https://www.google.com/goto?url=6',
            'https://www.google.com/goto?url=7',
            'https://www.google.com/goto?url=8',
        ];

        expect(await resolveUrls(urls, { needed: 3 })).toEqual(['https://example.com/direct', 'https://example.com/1', 'https://example.com/2']);
        expect(gotScrapingMock).toHaveBeenCalledTimes(2);
    });

    it('clicks at most three links at a time', async () => {
        let inFlight = 0;
        let maxInFlight = 0;
        gotScrapingMock.mockImplementation(async ({ url }: { url: string }) => {
            maxInFlight = Math.max(maxInFlight, ++inFlight);
            await sleep(10);
            inFlight--;
            return { statusCode: 302, headers: { location: `https://example.com/${new URL(url).searchParams.get('url')}` } };
        });
        const urls = [
            'https://www.google.com/goto?url=1',
            'https://www.google.com/goto?url=2',
            'https://www.google.com/goto?url=3',
            'https://www.google.com/goto?url=4',
        ];

        expect(await resolveUrls(urls, { needed: 4 })).toHaveLength(4);
        expect(maxInFlight).toBe(3);
    });

    it('replaces a link that fails with the next one in rank order', async () => {
        gotScrapingMock.mockImplementation(async ({ url }: { url: string }) => {
            const token = new URL(url).searchParams.get('url');
            return token === '1'
                ? { statusCode: 403, headers: {}, body: '' }
                : { statusCode: 302, headers: { location: `https://example.com/${token}` } };
        });
        const urls = [
            'https://www.google.com/goto?url=1',
            'https://www.google.com/goto?url=2',
            'https://www.google.com/goto?url=3',
            'https://www.google.com/goto?url=4',
            'https://www.google.com/goto?url=5',
        ];

        expect(await resolveUrls(urls, { needed: 2 })).toEqual(['https://example.com/2', 'https://example.com/3']);
        expect(gotScrapingMock).toHaveBeenCalledTimes(3);
    });

    it('clicks a redirect link ranked above a direct result', async () => {
        gotScrapingMock.mockResolvedValue({ statusCode: 302, headers: { location: 'https://example.com/top' } });
        const urls = ['https://www.google.com/goto?url=1', 'https://example.com/second'];

        expect(await resolveUrls(urls, { needed: 1 })).toEqual(['https://example.com/top', 'https://example.com/second']);
        expect(gotScrapingMock).toHaveBeenCalledTimes(1);
    });

    it('does not count direct results the search already has', async () => {
        gotScrapingMock.mockResolvedValue({ statusCode: 302, headers: { location: 'https://example.com/new' } });
        const urls = ['https://example.com/known', 'https://www.google.com/goto?url=1'];

        expect(await resolveUrls(urls, { needed: 1, seenUrls: ['https://example.com/known'] }))
            .toEqual(['https://example.com/known', 'https://example.com/new']);
        expect(gotScrapingMock).toHaveBeenCalledTimes(1);
    });

    it('replaces a link that leads to a page already found', async () => {
        gotScrapingMock.mockImplementation(async ({ url }: { url: string }) => {
            const token = new URL(url).searchParams.get('url');
            return { statusCode: 302, headers: { location: `https://example.com/${token === '3' ? 'b' : 'a'}` } };
        });
        const urls = ['https://www.google.com/goto?url=1', 'https://www.google.com/goto?url=2', 'https://www.google.com/goto?url=3'];

        expect(await resolveUrls(urls, { needed: 2 })).toEqual(['https://example.com/a', 'https://example.com/b']);
        expect(gotScrapingMock).toHaveBeenCalledTimes(3);
    });

    it('keeps the best-ranked result when a redirect leads to a page listed lower', async () => {
        gotScrapingMock.mockImplementation(async ({ url }: { url: string }) => ({
            statusCode: 302,
            headers: { location: `https://example.com/${new URL(url).searchParams.get('url') === '1' ? 'a' : 'b'}` },
        }));
        const results = await resolveGoogleRedirectUrls([
            { title: 'first', url: 'https://www.google.com/goto?url=1' },
            { title: 'second', url: 'https://example.com/a' },
            { title: 'third', url: 'https://www.google.com/goto?url=3' },
        ], { needed: 2 });

        expect(results).toEqual([
            { title: 'first', url: 'https://example.com/a' },
            { title: 'third', url: 'https://example.com/b' },
        ]);
        expect(gotScrapingMock).toHaveBeenCalledTimes(2);
    });

    it('stops replacing failed links after two spare clicks', async () => {
        gotScrapingMock.mockResolvedValue({ statusCode: 403, headers: {}, body: '' });
        const urls = [
            'https://www.google.com/goto?url=1',
            'https://www.google.com/goto?url=2',
            'https://www.google.com/goto?url=3',
            'https://www.google.com/goto?url=4',
            'https://www.google.com/goto?url=5',
            'https://www.google.com/goto?url=6',
        ];

        expect(await resolveUrls(urls, { needed: 1 })).toEqual([]);
        expect(gotScrapingMock).toHaveBeenCalledTimes(3);
    });

    it('reads /url destinations from their parameters without requesting Google', async () => {
        const urls = [
            'https://www.google.com/url?q=https://example.com/from-q&sa=U',
            'https://www.google.com/url?url=https%3A%2F%2Fexample.com%2Ffrom-url',
        ];

        expect(await resolveUrls(urls)).toEqual(['https://example.com/from-q', 'https://example.com/from-url']);
        expect(gotScrapingMock).not.toHaveBeenCalled();
    });

    it('asks Google when the /url parameter is not a valid url', async () => {
        gotScrapingMock.mockImplementation(async ({ url }: { url: string }) => ({
            statusCode: 302,
            headers: { location: `https://example.com/dest-${new URL(url).searchParams.get('q') === 'abc' ? 1 : 2}` },
        }));

        expect(await resolveUrls(['https://www.google.com/url?q=abc', 'https://www.google.com/url?q=https://www.google.com/sorry/index']))
            .toEqual(['https://example.com/dest-1', 'https://example.com/dest-2']);
    });

    it('resolves http redirect urls too', async () => {
        gotScrapingMock.mockResolvedValue({ statusCode: 302, headers: { location: 'https://example.com/dest' } });

        expect(await resolveUrls(['http://www.google.com/goto?url=abc'])).toEqual(['https://example.com/dest']);
    });

    it('follows a redirect to another redirect link', async () => {
        gotScrapingMock
            .mockResolvedValueOnce({ statusCode: 302, headers: { location: '/goto?url=NEXT' } })
            .mockResolvedValueOnce({ statusCode: 302, headers: { location: 'https://example.com/dest' } });

        expect(await resolveUrls(['https://www.google.com/url?url=abc'])).toEqual(['https://example.com/dest']);
    });

    it('reads the destination of a redirect to a /url link without another request', async () => {
        gotScrapingMock.mockResolvedValueOnce({ statusCode: 302, headers: { location: '/url?q=https%3A%2F%2Fexample.com%2Fdest' } });

        expect(await resolveUrls(['https://www.google.com/goto?url=abc'])).toEqual(['https://example.com/dest']);
        expect(gotScrapingMock).toHaveBeenCalledTimes(1);
    });

    it('drops the result when a redirect leads back to the link already clicked', async () => {
        gotScrapingMock.mockResolvedValue({ statusCode: 302, headers: { location: '/goto?url=abc' } });

        expect(await resolveUrls(['https://www.google.com/goto?url=abc'])).toEqual([]);
        expect(gotScrapingMock).toHaveBeenCalledTimes(1);
    });

    it('does not click a link again after a redirect from another link reached it', async () => {
        gotScrapingMock.mockImplementation(async ({ url }: { url: string }) => (new URL(url).searchParams.get('url') === '1'
            ? { statusCode: 302, headers: { location: '/goto?url=2' } }
            : { statusCode: 403, headers: {}, body: '' }));
        const urls = ['https://www.google.com/goto?url=1', 'https://www.google.com/goto?url=2'];

        expect(await resolveUrls(urls, { needed: 1 })).toEqual([]);
        expect(gotScrapingMock).toHaveBeenCalledTimes(2);
    });

    it('clicks a link that a redirect of another link led to but did not reach', async () => {
        // 1 -> 2 -> 3 -> 4 runs out of hops before link 4 is requested
        gotScrapingMock.mockImplementation(async ({ url }: { url: string }) => {
            const token = Number(new URL(url).searchParams.get('url'));
            return { statusCode: 302, headers: { location: token < 4 ? `/goto?url=${token + 1}` : 'https://example.com/4' } };
        });
        const urls = ['https://www.google.com/goto?url=1', 'https://www.google.com/goto?url=4'];

        expect(await resolveUrls(urls, { needed: 1 })).toEqual(['https://example.com/4']);
        expect(gotScrapingMock).toHaveBeenCalledTimes(4);
    });

    it('drops the result when the location comes without a redirect status', async () => {
        gotScrapingMock.mockResolvedValue({ statusCode: 200, headers: { location: 'https://example.com/dest' }, body: '' });

        expect(await resolveUrls(['https://www.google.com/goto?url=abc'])).toEqual([]);
    });

    it('drops the result when the redirect leads to a captcha or consent page', async () => {
        gotScrapingMock.mockResolvedValueOnce({ statusCode: 302, headers: { location: '/sorry/index?continue=abc' } });
        expect(await resolveUrls(['https://www.google.com/goto?url=abc'])).toEqual([]);

        gotScrapingMock.mockResolvedValueOnce({ statusCode: 302, headers: { location: 'https://consent.google.com/ml?continue=abc' } });
        expect(await resolveUrls(['https://www.google.com/goto?url=abc'])).toEqual([]);
    });

    it('keeps redirects to Google pages that are results', async () => {
        gotScrapingMock.mockResolvedValue({ statusCode: 302, headers: { location: 'https://cloud.google.com/pricing' } });

        expect(await resolveUrls(['https://www.google.com/goto?url=abc'])).toEqual(['https://cloud.google.com/pricing']);
    });

    it('leaves no /goto urls in the results of a SERP', async () => {
        gotScrapingMock.mockImplementation(async ({ url }: { url: string }) => (url.endsWith('resolvable')
            ? { statusCode: 302, headers: { location: 'https://en.wikipedia.org/wiki/TypeScript' } }
            : { statusCode: 403, headers: {}, body: '' }));
        const html = fs.readFileSync(path.join(__dirname, 'helpers', 'html', 'google-serp-goto.html'), 'utf-8');
        const organicResults = scrapeOrganicResults(load(html) as unknown as CheerioAPI);

        const results = await resolveGoogleRedirectUrls(organicResults);

        expect(results.map(({ title, url }) => ({ title, url }))).toEqual([
            { title: 'Direct result', url: 'https://example.com/direct' },
            { title: 'TypeScript', url: 'https://en.wikipedia.org/wiki/TypeScript' },
        ]);
    });
});

describe('the time budget of a SERP page', () => {
    it('is the full budget while the caller has plenty of time left', () => {
        expect(gotoBudgetMillis(40_000)).toBe(GOTO_RESOLVE_BUDGET_MILLIS);
        expect(gotoBudgetMillis(undefined)).toBe(GOTO_RESOLVE_BUDGET_MILLIS);
    });

    it('leaves the caller two thirds of a short time left for the pages', () => {
        expect(gotoBudgetMillis(15_000)).toBe(5_000);
    });

    it('still allows a second for a caller about to time out', () => {
        expect(gotoBudgetMillis(2_000)).toBe(1_000);
        expect(gotoBudgetMillis(-500)).toBe(1_000);
    });
});
