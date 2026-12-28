import { createRateLimiter } from './rate-limit.js';
import { cleanGameName } from './validate.js';

const MIN_QUERY_LENGTH = 2;
const MAX_QUERY_LENGTH = 60;
const MAX_RESULTS = 6;
const UPSTREAM_TIMEOUT_MS = 2500;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 200;

const BUCKET_WINDOW_MS = 60 * 1000;
const MAX_REQUESTS_PER_BUCKET = 60;
const GLOBAL_WINDOW_MS = 60 * 1000;
const MAX_GLOBAL_REQUESTS = 240;

const STEAM_SEARCH_ENDPOINT = 'https://store.steampowered.com/api/storesearch/';
const NON_GAME_EXTRA_RE =
	/\b(soundtrack|ost|original score|artbook|art book|toolkit|redmod|dedicated server|sdk|wallpaper)\b|\b(dlc|demo|playtest)\b$/i;

const searchLimiter = createRateLimiter({
	windowMs: BUCKET_WINDOW_MS,
	maxPerBucket: MAX_REQUESTS_PER_BUCKET,
	globalWindowMs: GLOBAL_WINDOW_MS,
	maxGlobal: MAX_GLOBAL_REQUESTS,
});

const queryCache = new Map();

function jsonResponse(payload, status, cacheControl) {
	return new Response(JSON.stringify(payload), {
		status,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			'Cache-Control': cacheControl,
		},
	});
}

export function gamesMethodNotAllowed() {
	return new Response(JSON.stringify({ games: [] }), {
		status: 405,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			'Cache-Control': 'no-store',
			Allow: 'GET',
		},
	});
}

function readCached(key, now) {
	const hit = queryCache.get(key);
	if (!hit) return null;
	if (now > hit.expiresAt) {
		queryCache.delete(key);
		return null;
	}
	return hit.games;
}

function writeCached(key, games, now) {
	if (queryCache.size >= CACHE_MAX_ENTRIES) {
		const oldestKey = queryCache.keys().next().value;
		if (oldestKey !== undefined) {
			queryCache.delete(oldestKey);
		}
	}
	queryCache.set(key, { games, expiresAt: now + CACHE_TTL_MS });
}

export function filterStoreSearchItems(items) {
	if (!Array.isArray(items)) return [];

	const primary = [];
	const fallback = [];
	const seen = new Set();

	for (const item of items) {
		if (!item || typeof item.name !== 'string') continue;
		const name = cleanGameName(item.name);
		if (!name) continue;

		const key = name.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);

		const storeId =
			typeof item.id === 'number' && Number.isInteger(item.id) && item.id > 0
				? item.id
				: null;
		const entry = { name, storeId };

		if (NON_GAME_EXTRA_RE.test(name)) {
			fallback.push(entry);
		} else {
			primary.push(entry);
		}
	}

	const combined = primary.length > 0 ? primary : fallback;
	return combined.slice(0, MAX_RESULTS);
}

export function resetGamesSearchState() {
	queryCache.clear();
	searchLimiter.reset();
}

export async function handleGamesSearch(request, fetchImpl = fetch) {
	const limit = searchLimiter.check(request);
	if (!limit.allowed) {
		return jsonResponse({ games: [], degraded: true }, 200, 'no-store');
	}

	let rawQuery = '';
	try {
		const url = new URL(request.url, 'https://drillbots.com');
		rawQuery = url.searchParams.get('q') || '';
	} catch {
		return jsonResponse({ games: [] }, 200, 'no-store');
	}

	const query = cleanGameName(rawQuery).slice(0, MAX_QUERY_LENGTH);
	if (query.length < MIN_QUERY_LENGTH) {
		return jsonResponse({ games: [] }, 200, 'public, max-age=300');
	}

	const cacheKey = query.toLowerCase();
	const now = Date.now();
	const cached = readCached(cacheKey, now);
	if (cached) {
		return jsonResponse(
			{ games: cached },
			200,
			'public, max-age=300, s-maxage=86400, stale-while-revalidate=604800'
		);
	}

	const upstreamUrl = new URL(STEAM_SEARCH_ENDPOINT);
	upstreamUrl.searchParams.set('term', query);
	upstreamUrl.searchParams.set('l', 'english');
	upstreamUrl.searchParams.set('cc', 'US');

	try {
		const upstream = await fetchImpl(upstreamUrl.toString(), {
			method: 'GET',
			headers: { Accept: 'application/json' },
			signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
		});

		if (!upstream.ok) {
			console.error(`games search upstream status (${upstream.status})`);
			return jsonResponse({ games: [], degraded: true }, 200, 'no-store');
		}

		const data = await upstream.json();
		const games = filterStoreSearchItems(data && data.items);
		writeCached(cacheKey, games, now);

		return jsonResponse(
			{ games },
			200,
			'public, max-age=300, s-maxage=86400, stale-while-revalidate=604800'
		);
	} catch (err) {
		const code = err && typeof err.name === 'string' ? err.name : 'unknown';
		console.error(`games search upstream error (${code})`);
		return jsonResponse({ games: [], degraded: true }, 200, 'no-store');
	}
}
