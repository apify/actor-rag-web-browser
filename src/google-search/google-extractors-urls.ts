import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { Actor } from 'apify';
import { type CheerioAPI, gotScraping, log, type ProxyConfiguration } from 'crawlee';
import type { Element } from 'domhandler';

import type { OrganicResult, SearchResultType } from '../types.js';

// Google's click-tracking redirect endpoints, sometimes served instead of a plain result anchor.
// Relative to the page origin; resolved to the real destination by resolveGoogleRedirectUrls.
const GOOGLE_REDIRECT_PATHNAMES = new Set(['/goto', '/url']);

// Searches always run on www.google.com (see createSearchRequest), so redirect links point there too
const GOOGLE_HOSTNAME = 'www.google.com';
const GOOGLE_ORIGIN = `https://${GOOGLE_HOSTNAME}`;

// The /goto token is ciphertext, so only Google can resolve it. One click answers a 302; many clicks of
// one SERP at once get a 200 "Verifying your request" page holding `delayMillis` and a new /goto link,
// and the wait grows with the clicks at once. Clicking the original link again only waits longer.
// So: click few links, each once, and give the whole SERP page a hard time budget.
// Wait pages come in tiers of about 1.5, 3.5, 7, 15 and 22 s (Dec 2026). 8 s fits the short ones and some 7 s
// waits; 2.5 s fitted few of them, and searches lost results (see #200).
export const GOTO_RESOLVE_BUDGET_MILLIS = 8_000;
// The caller's `requestTimeoutSecs` also has to cover the pages themselves, so a SERP page gets at most a
// third of the time left, and never less than this.
const GOTO_MIN_BUDGET_MILLIS = 1_000;
const GOTO_REQUEST_TIMEOUT_MILLIS = 2_000;
const GOTO_CONCURRENCY = 3;
// A link that fails is replaced by the next one in rank order, but only a few times: a fast run of
// failures would otherwise click the whole page at once, which is what makes Google wait.
const GOTO_SPARE_CLICKS = 2;
const GOTO_MAX_HOPS = 3;
// Waiting exactly `delayMillis` can still be too early.
const GOTO_WAIT_MARGIN_MILLIS = 500;
const WAIT_MILLIS_REGEX = /var delayMillis\s*=\s*(\d+)/;
const NEXT_URL_REGEX = /var redirectUrl\s*=\s*'([^']+)'/;

function isGoogleRedirectPath(href: string): boolean {
    return GOOGLE_REDIRECT_PATHNAMES.has(href.split(/[?#]/)[0]);
}

/** Google pages a redirect can lead to that are not results: consent, captcha or another redirect hop. */
function isGoogleInterstitial(url: URL): boolean {
    if (url.hostname === 'consent.google.com') {
        return true;
    }
    return url.hostname === GOOGLE_HOSTNAME && (url.pathname.startsWith('/sorry') || GOOGLE_REDIRECT_PATHNAMES.has(url.pathname));
}

/** Validates that a URL is absolute http/https and not one of Google's own internal search links. */
function isValidUrl(url: string): boolean {
    if (!url || typeof url !== 'string') {
        return false;
    }

    try {
        const urlObj = new URL(url);
        if ((urlObj.hostname === 'google.com' || urlObj.hostname.endsWith('.google.com')) && urlObj.pathname.startsWith('/search')) {
            return false;
        }
        return urlObj.protocol === 'http:' || urlObj.protocol === 'https:';
    } catch {
        return false;
    }
}

/** An http(s) page that is not a Google search, captcha, consent or redirect page. */
function isResultPage(url: URL): boolean {
    return isValidUrl(url.href) && !isGoogleInterstitial(url);
}

/**
 * Deduplicates search results by URL; a page listed under different titles is still one page.
 */
export const deduplicateResults = <T extends { url?: string }>(results: T[]): T[] => {
    const uniqueResults: T[] = [];
    const seenUrls = new Set<string | undefined>();
    for (const result of results) {
        if (seenUrls.has(result.url)) continue;
        seenUrls.add(result.url);
        uniqueResults.push(result);
    }
    return uniqueResults;
};

/**
 * Parses a single organic search result (source: @apify/google-search).
 */
const parseResult = ($: CheerioAPI, el: Element) => {
    $(el).find('div.action-menu').remove();

    const descriptionSelector = '.VwiC3b';
    const href = $(el).find('a').first().attr('href') || '';
    const searchResult: OrganicResult = {
        title: $(el).find('h3').first().text() || '',
        description: ($(el).find(descriptionSelector).text() || '').trim(),
        url: href && isGoogleRedirectPath(href) ? new URL(href, GOOGLE_ORIGIN).href : href,
    };

    return searchResult;
};

/**
 * Extracts search results from the given selectors (source: @apify/google-search).
 */
const extractResultsFromSelectors = ($: CheerioAPI, selectors: string[]) => {
    const searchResults: OrganicResult[] = [];
    const selector = selectors.join(', ');
    for (const resultEl of $(selector)) {
        const results = $(resultEl).map((_i, el) => parseResult($, el as Element)).toArray();
        for (const result of results) {
            // Only include results with both title and a valid URL
            // URL validation filters out Google's internal search links and malformed URLs
            // that would cause errors during content crawling
            if (result.title && result.url && isValidUrl(result.url)) {
                searchResults.push(result);
            }
        }
    }
    return searchResults;
};

/**
 * If true, the results are not inherent to the given query, but to a similar suggested query
 */
const areTheResultsSuggestions = ($: CheerioAPI) => {
    // Check if the message "No results found" is shown
    return $('div#topstuff > div.fSp71d').children().length > 0;
};

/**
 * Extracts organic search results from the given Cheerio instance (source: @apify/google-search).
 */
export const scrapeOrganicResults = ($: CheerioAPI): OrganicResult[] => {
    const resultSelectors2023January = [
        '.hlcw0c', // Top result with site links
        '.g.Ww4FFb', // General search results
        '.MjjYud', // General search results 2025 March, this includes also images so we need to add a check that results has both title and url
        '.g .tF2Cxc>.yuRUbf', // old search selector 2021 January
        '.g [data-header-feature="0"]', // old search selector 2022 January
        '.g .rc', // very old selector
        '.sATSHe', // another new selector in March 2025
    ];

    const searchResults = extractResultsFromSelectors($, resultSelectors2023January);
    const deduplicatedResults = deduplicateResults(searchResults);
    let resultType: SearchResultType = 'ORGANIC';
    if (areTheResultsSuggestions($)) {
        resultType = 'SUGGESTED';
    }
    return deduplicatedResults.map((result) => ({
        ...result,
        resultType,
    }));
};

const parseGoogleRedirectUrl = (url: string): URL | null => {
    let parsedUrl: URL;
    try {
        parsedUrl = new URL(url);
    } catch {
        return null;
    }
    const isHttp = parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:';
    if (!isHttp || parsedUrl.hostname !== GOOGLE_HOSTNAME || !GOOGLE_REDIRECT_PATHNAMES.has(parsedUrl.pathname)) {
        return null;
    }
    return parsedUrl;
};

/** /url links carry their destination in the q (or url) parameter, so it can be read without asking Google. */
const readUrlDestination = (parsedUrl: URL): string | null => {
    const param = parsedUrl.searchParams.get('q') ?? parsedUrl.searchParams.get('url');
    if (parsedUrl.pathname !== '/url' || !param) {
        return null;
    }
    let destination: URL;
    try {
        destination = new URL(param);
    } catch {
        return null;
    }
    return isResultPage(destination) ? destination.href : null;
};

type GotoHop = { destination: string } | { nextUrl: URL; waitMillis: number };

// Google escapes the JS string literal of the wait page, e.g. `/goto?url\x3dCAES...`.
const unescapeJsString = (value: string): string => value.replace(
    /\\x([0-9a-f]{2})|\\u([0-9a-f]{4})/gi,
    (_match, shortHex: string | undefined, longHex: string | undefined) => String.fromCharCode(parseInt(shortHex ?? longHex ?? '', 16)),
);

/** One click on a redirect link: a destination, or the next link to click once Google's wait is over. */
const requestGotoHop = async (url: URL, proxyConfig: ProxyConfiguration | undefined, signal: AbortSignal): Promise<GotoHop> => {
    const response = await gotScraping({
        url: url.href,
        followRedirect: false,
        throwHttpErrors: false,
        // A fresh session per click; the default pool is datacenter, the GOOGLE_SERP group refuses /goto.
        proxyUrl: await proxyConfig?.newUrl(randomUUID().replaceAll('-', '')),
        timeout: { request: GOTO_REQUEST_TIMEOUT_MILLIS },
        signal,
    });
    const { statusCode } = response;
    const location: unknown = response.headers?.location;
    if (statusCode >= 300 && statusCode < 400 && typeof location === 'string') {
        const destination = new URL(location, url);
        const nested = parseGoogleRedirectUrl(destination.href);
        if (nested) {
            // A /url hop carries its destination in a parameter, so it needs no further request
            const nestedDestination = readUrlDestination(nested);
            return nestedDestination ? { destination: nestedDestination } : { nextUrl: nested, waitMillis: 0 };
        }
        // Google's own pages (captcha, consent) also come as redirects
        if (!isResultPage(destination)) {
            throw new Error(`redirect does not lead to a result page: ${destination.href}`);
        }
        return { destination: destination.href };
    }
    const body = typeof response.body === 'string' ? response.body : '';
    const waitMillis = WAIT_MILLIS_REGEX.exec(body)?.[1];
    const nextHref = NEXT_URL_REGEX.exec(body)?.[1];
    const nextUrl = nextHref ? parseGoogleRedirectUrl(new URL(unescapeJsString(nextHref), GOOGLE_ORIGIN).href) : null;
    if (statusCode === 200 && waitMillis && nextUrl) {
        return { nextUrl, waitMillis: Number(waitMillis) };
    }
    throw new Error(`response is not a redirect (status ${statusCode}, ${body.length} bytes)`);
};

type GotoOutcome = { url: string; destination?: string; error?: string; waitPages: number; maxWaitMillis: number };

/**
 * Clicks one link and follows Google's wait page while the wait fits in the deadline.
 * Never requests a url twice: `clickedUrls` is shared by all links of the SERP page, since one link can redirect to another.
 */
const resolveGotoUrl = async (
    parsedUrl: URL,
    proxyConfig: ProxyConfiguration | undefined,
    deadline: number,
    signal: AbortSignal,
    clickedUrls: Set<string>,
): Promise<GotoOutcome> => {
    const outcome: GotoOutcome = { url: parsedUrl.href, waitPages: 0, maxWaitMillis: 0 };
    let url = parsedUrl;
    try {
        for (let hop = 0; hop < GOTO_MAX_HOPS; hop++) {
            // Recorded right before the request: a link that a redirect led to but did not reach can still be clicked
            if (clickedUrls.has(url.href)) throw new Error('link already clicked');
            clickedUrls.add(url.href);
            const step = await requestGotoHop(url, proxyConfig, signal);
            if ('destination' in step) return { ...outcome, destination: step.destination };
            if (step.waitMillis > 0) {
                outcome.waitPages++;
                outcome.maxWaitMillis = Math.max(outcome.maxWaitMillis, step.waitMillis);
                if (Date.now() + step.waitMillis + GOTO_WAIT_MARGIN_MILLIS > deadline) {
                    throw new Error(`wait page of ${step.waitMillis} ms is over the budget`);
                }
                await sleep(step.waitMillis + GOTO_WAIT_MARGIN_MILLIS, undefined, { signal });
            }
            url = step.nextUrl;
        }
        throw new Error('too many Google redirect hops');
    } catch (error) {
        return { ...outcome, error: signal.aborted ? 'over the budget' : `${error}` };
    }
};

/**
 * The time budget for resolving one SERP page: a third of the caller's time left, between 1 s and
 * GOTO_RESOLVE_BUDGET_MILLIS. Without a known time left, the full budget.
 */
export const gotoBudgetMillis = (timeLeftMillis?: number): number => (timeLeftMillis === undefined
    ? GOTO_RESOLVE_BUDGET_MILLIS
    : Math.min(GOTO_RESOLVE_BUDGET_MILLIS, Math.max(GOTO_MIN_BUDGET_MILLIS, Math.floor(timeLeftMillis / 3))));

/**
 * Replaces Google's redirect urls (/goto and /url) with their destination and drops results whose link is not resolved.
 * /url links are read locally. /goto links are clicked in rank order only until the page holds `needed` results
 * the search doesn't have yet (`seenUrls`), within `budgetMillis` for the whole SERP page.
 */
export const resolveGoogleRedirectUrls = async (
    results: OrganicResult[],
    {
        needed = Number.POSITIVE_INFINITY,
        seenUrls = [],
        budgetMillis = GOTO_RESOLVE_BUDGET_MILLIS,
    }: { needed?: number; seenUrls?: Iterable<string | undefined>; budgetMillis?: number } = {},
): Promise<OrganicResult[]> => {
    const startedAt = Date.now();
    const resolved: (OrganicResult | null)[] = [];
    const gotoUrls: (URL | null)[] = [];
    for (const result of results) {
        const parsedUrl = result.url ? parseGoogleRedirectUrl(result.url) : null;
        const urlDestination = parsedUrl && readUrlDestination(parsedUrl);
        const gotoUrl = parsedUrl && !urlDestination ? parsedUrl : null;
        gotoUrls.push(gotoUrl);
        resolved.push(gotoUrl ? null : { ...result, url: urlDestination ?? result.url });
    }
    const gotoCount = gotoUrls.filter((url) => url !== null).length;
    if (gotoCount === 0) return resolved as OrganicResult[];

    // Each page found so far, with the index of the result that holds it (-1: an earlier SERP page).
    const owners = new Map<string | undefined, number>();
    for (const url of seenUrls) owners.set(url, -1);
    const queue: number[] = [];
    let missing = needed;
    let cursor = 0;
    let maxQueued = Number.POSITIVE_INFINITY;
    // Walks the page in rank order: a new direct result fills a slot; a /goto link is queued for a click and fills
    // a slot as if it resolves to a new page. A click that fails or finds a known page reopens its slot.
    const fillSlots = () => {
        while (missing > 0 && cursor < results.length) {
            const url = resolved[cursor]?.url;
            if (gotoUrls[cursor]) {
                if (queue.length >= maxQueued) return;
                queue.push(cursor);
                missing--;
            } else if (!owners.has(url)) {
                owners.set(url, cursor);
                missing--;
            }
            cursor++;
        }
    };
    fillSlots();
    maxQueued = queue.length + GOTO_SPARE_CLICKS;

    const proxyConfig = queue.length > 0 ? await Actor.createProxyConfiguration({ checkAccess: false }) : undefined;
    const deadline = startedAt + budgetMillis;
    const signal = AbortSignal.timeout(Math.max(0, deadline - Date.now()));

    const outcomes: GotoOutcome[] = [];
    const clickedUrls = new Set<string>();
    let duplicates = 0;
    let next = 0;
    const worker = async () => {
        while (!signal.aborted && next < queue.length) {
            const index = queue[next++];
            const outcome = await resolveGotoUrl(gotoUrls[index]!, proxyConfig, deadline, signal, clickedUrls);
            outcomes.push(outcome);
            const { destination } = outcome;
            if (destination === undefined) {
                missing++;
                fillSlots();
                continue;
            }
            const owner = owners.get(destination);
            if (owner === undefined || owner > index) {
                // The best-ranked result keeps a page; a lower-ranked one on this page gives it up
                if (owner !== undefined) resolved[owner] = null;
                owners.set(destination, index);
                resolved[index] = { ...results[index], url: destination };
            }
            if (owner !== undefined) {
                duplicates++;
                missing++;
                fillSlots();
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(GOTO_CONCURRENCY, queue.length) }, worker));

    const failed = outcomes.filter((outcome) => !outcome.destination);
    // One line per SERP page, at debug level: Standby runs and runs with `debugMode` log it. Watch resolved / clicked and ms.
    log.debug('Google redirect urls', {
        goto: gotoCount,
        clicked: outcomes.length,
        resolved: outcomes.length - failed.length,
        duplicates,
        waitPages: outcomes.reduce((sum, outcome) => sum + outcome.waitPages, 0),
        maxWaitMillis: Math.max(0, ...outcomes.map((outcome) => outcome.maxWaitMillis)),
        ms: Date.now() - startedAt,
        errors: failed.slice(0, 3).map((outcome) => outcome.error),
    });
    return resolved.filter((result) => result !== null);
};
