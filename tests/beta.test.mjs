import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Pool } from 'pg';

import { GET as betaGet, POST as betaPost } from '../api/beta.js';
import { POST as gamesPost } from '../api/games.js';
import { resetBetaRateLimiter } from '../api/_lib/beta-handler.js';
import { closeDbPool } from '../api/_lib/db.js';
import {
	filterStoreSearchItems,
	handleGamesSearch,
	resetGamesSearchState,
} from '../api/_lib/games-handler.js';
import {
	ERROR_BODY_TOO_LARGE,
	ERROR_INVALID_EMAIL,
	ERROR_INVALID_GAMES,
	ERROR_SAVE_FAILED,
	MAX_BODY_BYTES,
	normalizeEmail,
	validateSignupPayload,
} from '../api/_lib/validate.js';

function makeBetaRequest(body, headers = {}) {
	const raw = typeof body === 'string' ? body : JSON.stringify(body);
	return new Request('https://drillbots.com/api/beta', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			...headers,
		},
		body: raw,
	});
}

describe('validation', () => {
	it('normalizes valid emails and rejects malformed ones', () => {
		assert.equal(normalizeEmail('  Player.One+beta@Example.COM  '), 'player.one+beta@example.com');
		assert.equal(normalizeEmail(''), null);
		assert.equal(normalizeEmail('not-an-email'), null);
		assert.equal(normalizeEmail('a@localhost'), null);
		assert.equal(normalizeEmail('a..b@example.com'), null);
		assert.equal(normalizeEmail('.a@example.com'), null);
		assert.equal(normalizeEmail('a@example.c'), null);
		assert.equal(normalizeEmail('a b@example.com'), null);
		assert.equal(normalizeEmail(`${'a'.repeat(250)}@example.com`), null);
	});

	it('accepts optional platforms and deduplicates games', () => {
		const res = validateSignupPayload({
			email: 'Tester@Example.com',
			games: [
				{ name: 'Iron Sprocket', storeId: 1001 },
				{ name: 'iron sprocket', storeId: 1001 },
				{ name: '  Mossy   Peaks  ', storeId: null },
			],
		});
		assert.equal(res.ok, true);
		assert.equal(res.trapped, false);
		assert.deepEqual(res.data, {
			email: 'tester@example.com',
			windows: false,
			mac: false,
			games: [
				{ name: 'Iron Sprocket', storeId: 1001 },
				{ name: 'Mossy Peaks', storeId: null },
			],
		});
	});

	it('rejects more than 10 games or overly long game names', () => {
		const tooMany = Array.from({ length: 11 }, (_, i) => ({ name: `Game Title ${i}` }));
		const resMany = validateSignupPayload({ email: 'a@example.com', games: tooMany });
		assert.equal(resMany.ok, false);
		assert.equal(resMany.error, ERROR_INVALID_GAMES);

		const resLong = validateSignupPayload({
			email: 'a@example.com',
			games: [{ name: 'X'.repeat(81), storeId: null }],
		});
		assert.equal(resLong.ok, false);
		assert.equal(resLong.error, ERROR_INVALID_GAMES);

		const resBadId = validateSignupPayload({
			email: 'a@example.com',
			games: [{ name: 'Tunnel Hopper', storeId: -5 }],
		});
		assert.equal(resBadId.ok, false);
	});

	it('flags hidden honeypot field as trapped', () => {
		const res = validateSignupPayload({
			email: 'bot@example.com',
			website: 'https://spam.invalid',
		});
		assert.equal(res.ok, true);
		assert.equal(res.trapped, true);
	});
});

describe('games search handler', () => {
	beforeEach(() => {
		resetGamesSearchState();
	});

	it('filters out soundtrack and extra entries while preserving store ids', () => {
		const filtered = filterStoreSearchItems([
			{ id: 101, name: 'Tunnel Hopper' },
			{ id: 102, name: 'Tunnel Hopper Official Soundtrack' },
			{ id: 103, name: 'Tunnel Hopper Demo' },
			{ id: 104, name: 'Tunnel Hopper Digital Deluxe DLC' },
			{ id: 105, name: 'tunnel hopper' },
			{ id: 106, name: 'Tunnel Hopper 2' },
		]);
		assert.deepEqual(filtered, [
			{ name: 'Tunnel Hopper', storeId: 101 },
			{ name: 'Tunnel Hopper 2', storeId: 106 },
		]);
	});

	it('skips upstream for queries shorter than two characters', async () => {
		let calls = 0;
		const req = new Request('https://drillbots.com/api/games?q=a');
		const res = await handleGamesSearch(req, async () => {
			calls += 1;
			throw new Error('should not call');
		});
		assert.equal(res.status, 200);
		assert.equal(calls, 0);
		assert.deepEqual(await res.json(), { games: [] });
	});

	it('caches upstream responses and sends edge cache headers', async () => {
		let calls = 0;
		const fakeFetch = async () => {
			calls += 1;
			return new Response(
				JSON.stringify({
					items: [
						{ id: 501, name: 'Starlight Cavern' },
						{ id: 502, name: 'Starlight Cavern Soundtrack' },
					],
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			);
		};

		const first = await handleGamesSearch(
			new Request('https://drillbots.com/api/games?q=star'),
			fakeFetch
		);
		assert.equal(first.status, 200);
		assert.match(first.headers.get('cache-control') || '', /s-maxage=86400/);
		assert.deepEqual(await first.json(), {
			games: [{ name: 'Starlight Cavern', storeId: 501 }],
		});

		const second = await handleGamesSearch(
			new Request('https://drillbots.com/api/games?q=STAR'),
			fakeFetch
		);
		assert.equal(second.status, 200);
		assert.equal(calls, 1);
		assert.deepEqual(await second.json(), {
			games: [{ name: 'Starlight Cavern', storeId: 501 }],
		});
	});

	it('degrades gracefully when upstream fails or times out', async () => {
		const res = await handleGamesSearch(
			new Request('https://drillbots.com/api/games?q=cavern'),
			async () => {
				const err = new Error('timed out');
				err.name = 'TimeoutError';
				throw err;
			}
		);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'no-store');
		assert.deepEqual(await res.json(), { games: [], degraded: true });
	});

	it('rejects non-GET requests on /api/games', async () => {
		const res = gamesPost();
		assert.equal(res.status, 405);
		assert.equal(res.headers.get('allow'), 'GET');
	});
});

describe('beta signup API against Postgres', () => {
	const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
	let adminPool = null;
	let originalDbUrl;
	let originalPostgresUrl;
	let originalUnpooledUrl;

	before(async () => {
		originalDbUrl = process.env.DATABASE_URL;
		originalPostgresUrl = process.env.POSTGRES_URL;
		originalUnpooledUrl = process.env.DATABASE_URL_UNPOOLED;

		if (testDbUrl) {
			process.env.DATABASE_URL = testDbUrl;
			delete process.env.POSTGRES_URL;
			delete process.env.DATABASE_URL_UNPOOLED;
			adminPool = new Pool({ connectionString: testDbUrl });
		}
	});

	beforeEach(async () => {
		resetBetaRateLimiter();
		if (testDbUrl) {
			process.env.DATABASE_URL = testDbUrl;
			delete process.env.POSTGRES_URL;
			delete process.env.DATABASE_URL_UNPOOLED;
		}
		if (adminPool) {
			await adminPool.query('DROP TABLE IF EXISTS beta_steam_keys');
			await adminPool.query('DROP VIEW IF EXISTS beta_top_games');
			await adminPool.query('DROP TABLE IF EXISTS beta_signup_games');
			await adminPool.query('DROP TABLE IF EXISTS beta_signups');
			await closeDbPool();
		}
	});

	after(async () => {
		await closeDbPool();
		if (adminPool) {
			await adminPool.end();
		}
		if (originalDbUrl === undefined) delete process.env.DATABASE_URL;
		else process.env.DATABASE_URL = originalDbUrl;
		if (originalPostgresUrl === undefined) delete process.env.POSTGRES_URL;
		else process.env.POSTGRES_URL = originalPostgresUrl;
		if (originalUnpooledUrl === undefined) delete process.env.DATABASE_URL_UNPOOLED;
		else process.env.DATABASE_URL_UNPOOLED = originalUnpooledUrl;
	});

	it('rejects GET requests so the sign-up list cannot be read', async () => {
		const res = betaGet();
		assert.equal(res.status, 405);
		assert.equal(res.headers.get('allow'), 'POST');
	});

	it('rejects oversized bodies via Content-Length and via stream', async () => {
		const huge = JSON.stringify({
			email: 'size@example.com',
			padding: 'x'.repeat(MAX_BODY_BYTES + 200),
		});

		const resHeader = await betaPost(
			makeBetaRequest(huge, { 'Content-Length': String(Buffer.byteLength(huge)) })
		);
		assert.equal(resHeader.status, 413);
		assert.deepEqual(await resHeader.json(), { ok: false, error: ERROR_BODY_TOO_LARGE });

		const stream = new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(huge));
				controller.close();
			},
		});
		const streamReq = new Request('https://drillbots.com/api/beta', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: stream,
			duplex: 'half',
		});
		const resStream = await betaPost(streamReq);
		assert.equal(resStream.status, 413);
		assert.deepEqual(await resStream.json(), { ok: false, error: ERROR_BODY_TOO_LARGE });
	});

	it('returns honest error without logging email when database is unconfigured', async () => {
		await closeDbPool();
		delete process.env.DATABASE_URL;
		delete process.env.POSTGRES_URL;
		delete process.env.DATABASE_URL_UNPOOLED;

		const logs = [];
		const origError = console.error;
		console.error = (...args) => logs.push(args.join(' '));
		try {
			const res = await betaPost(
				makeBetaRequest({ email: 'secret-player@example.com', windows: true, mac: false })
			);
			assert.equal(res.status, 503);
			assert.deepEqual(await res.json(), { ok: false, error: ERROR_SAVE_FAILED });
		} finally {
			console.error = origError;
		}
		assert.equal(logs.some((line) => line.includes('secret-player')), false);
	});

	it('returns honest error without logging email when database is unreachable', async () => {
		await closeDbPool();
		process.env.DATABASE_URL = 'postgresql://postgres@127.0.0.1:1/unreachable';

		const logs = [];
		const origError = console.error;
		console.error = (...args) => logs.push(args.join(' '));
		try {
			const res = await betaPost(
				makeBetaRequest({ email: 'unreachable-test@example.com', windows: true, mac: false })
			);
			assert.equal(res.status, 500);
			assert.deepEqual(await res.json(), { ok: false, error: ERROR_SAVE_FAILED });
		} finally {
			console.error = origError;
		}
		assert.equal(logs.some((line) => line.includes('unreachable-test')), false);
	});

	it('handles good sign-up, both platforms, duplicate update, wrong email, trap, and top games', async (t) => {
		if (!adminPool) {
			t.skip('TEST_DATABASE_URL not set');
			return;
		}

		// Good sign-up with email only (platforms optional, no games)
		const r1 = await betaPost(
			makeBetaRequest({ email: 'Solo@Example.COM', windows: false, mac: false, games: [] })
		);
		assert.equal(r1.status, 200);
		assert.deepEqual(await r1.json(), { ok: true });

		// Both choices plus mix of store-backed and free-text games
		const r2 = await betaPost(
			makeBetaRequest({
				email: 'both@example.com',
				windows: true,
				mac: true,
				games: [
					{ name: 'Iron Sprocket', storeId: 4201 },
					{ name: 'Tunnel Hopper', storeId: 4202 },
					{ name: 'Pocket Adventure', storeId: null },
				],
			})
		);
		assert.equal(r2.status, 200);
		assert.deepEqual(await r2.json(), { ok: true });

		const initialRows = await adminPool.query(
			'SELECT email, windows, mac, games, created_at FROM beta_signups ORDER BY email'
		);
		assert.equal(initialRows.rows.length, 2);
		assert.equal(initialRows.rows[0].email, 'both@example.com');
		assert.equal(initialRows.rows[0].windows, true);
		assert.equal(initialRows.rows[0].mac, true);
		assert.equal(initialRows.rows[0].games, 'Iron Sprocket, Tunnel Hopper, Pocket Adventure');
		assert.equal(initialRows.rows[1].email, 'solo@example.com');
		assert.equal(initialRows.rows[1].windows, false);
		assert.equal(initialRows.rows[1].mac, false);
		assert.equal(initialRows.rows[1].games, '');
		const originalCreatedAt = initialRows.rows[1].created_at.toISOString();

		// Twice the same email updates choices and games, preserves created_at, returns same thank-you
		const r3 = await betaPost(
			makeBetaRequest({
				email: '  SOLO@example.com ',
				windows: true,
				mac: false,
				games: [
					{ name: 'iron sprocket', storeId: null },
					{ name: 'Mossy Peaks', storeId: 9901 },
				],
			})
		);
		assert.equal(r3.status, 200);
		assert.deepEqual(await r3.json(), { ok: true });

		const updatedSolo = await adminPool.query(
			'SELECT email, windows, mac, games, created_at FROM beta_signups WHERE email = $1',
			['solo@example.com']
		);
		assert.equal(updatedSolo.rows.length, 1);
		assert.equal(updatedSolo.rows[0].windows, true);
		assert.equal(updatedSolo.rows[0].mac, false);
		assert.equal(updatedSolo.rows[0].games, 'iron sprocket, Mossy Peaks');
		assert.equal(updatedSolo.rows[0].created_at.toISOString(), originalCreatedAt);

		// Wrong email rejected
		const rBad = await betaPost(makeBetaRequest({ email: 'bad-email', windows: true }));
		assert.equal(rBad.status, 400);
		assert.deepEqual(await rBad.json(), { ok: false, error: ERROR_INVALID_EMAIL });

		// Trap field filled returns ok without writing to database
		const rTrap = await betaPost(
			makeBetaRequest({
				email: 'spambot@example.com',
				windows: true,
				website: 'https://bot.invalid',
			})
		);
		assert.equal(rTrap.status, 200);
		assert.deepEqual(await rTrap.json(), { ok: true });

		const allSignups = await adminPool.query('SELECT email FROM beta_signups ORDER BY email');
		assert.deepEqual(
			allSignups.rows.map((r) => r.email),
			['both@example.com', 'solo@example.com']
		);

		// Verify beta_signup_games and beta_top_games view
		const gameRows = await adminPool.query(
			'SELECT email, game_name, store_id FROM beta_signup_games ORDER BY email, game_name'
		);
		assert.equal(gameRows.rows.length, 5);

		const topRows = await adminPool.query('SELECT game_name, store_id, signups FROM beta_top_games');
		assert.equal(topRows.rows[0].signups, 2);
		assert.equal(topRows.rows[0].game_name.toLowerCase(), 'iron sprocket');
		assert.equal(topRows.rows[0].store_id, 4201);
	});

	it('enforces per-bucket rate limit without storing personal data', async () => {
		const reqHeaders = { 'x-forwarded-for': '203.0.113.10' };
		for (let i = 0; i < 10; i += 1) {
			const res = await betaPost(makeBetaRequest({ email: 'not-valid' }, reqHeaders));
			assert.equal(res.status, 400);
		}
		const limited = await betaPost(makeBetaRequest({ email: 'not-valid' }, reqHeaders));
		assert.equal(limited.status, 429);
		assert.ok(Number(limited.headers.get('retry-after')) >= 1);
	});
});
