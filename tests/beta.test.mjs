import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';

import { GET as betaGet, POST as betaPost } from '../api/beta.js';
import { POST as gamesPost } from '../api/games.js';
import { resetBetaRateLimiter } from '../api/_lib/beta-handler.js';
import { MAX_GAMES_PER_EMAIL, closeDbPool } from '../api/_lib/db.js';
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

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
			await adminPool.query('DROP SCHEMA IF EXISTS archive CASCADE');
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

	it('handles good sign-up, generated platforms, repeat append with case/spaces, commas in titles, and top games view', async (t) => {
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

		// Single platform plus titles including one with a comma
		const r2 = await betaPost(
			makeBetaRequest({
				email: 'both@example.com',
				windows: true,
				mac: false,
				games: [
					{ name: 'Iron Sprocket', storeId: 4201 },
					{ name: 'Sky, Earth', storeId: null },
					{ name: 'Tunnel Hopper', storeId: 4202 },
				],
			})
		);
		assert.equal(r2.status, 200);
		assert.deepEqual(await r2.json(), { ok: true });

		const initialRows = await adminPool.query(
			'SELECT email, windows, mac, platforms, games, created_at FROM beta_signups ORDER BY email'
		);
		assert.equal(initialRows.rows.length, 2);
		assert.equal(initialRows.rows[0].email, 'both@example.com');
		assert.equal(initialRows.rows[0].windows, true);
		assert.equal(initialRows.rows[0].mac, false);
		assert.equal(initialRows.rows[0].platforms, 'Windows');
		assert.equal(initialRows.rows[0].games, 'Iron Sprocket; Sky, Earth; Tunnel Hopper');
		assert.equal(initialRows.rows[1].email, 'solo@example.com');
		assert.equal(initialRows.rows[1].windows, false);
		assert.equal(initialRows.rows[1].mac, false);
		assert.equal(initialRows.rows[1].platforms, '');
		assert.equal(initialRows.rows[1].games, '');
		const originalCreatedAt = initialRows.rows[1].created_at.toISOString();

		// Site must not create beta_signup_games anymore
		const legacyCheck = await adminPool.query(`SELECT to_regclass('public.beta_signup_games') AS rel`);
		assert.equal(legacyCheck.rows[0].rel, null);

		// Repeat sign-up with uppercase and surrounding spaces adds Windows and games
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

		// Third sign-up adds Mac without losing Windows, skips duplicate ignoring case, and appends new game
		const r4 = await betaPost(
			makeBetaRequest({
				email: 'Solo@EXAMPLE.com',
				windows: false,
				mac: true,
				games: [
					{ name: 'MOSSY PEAKS', storeId: null },
					{ name: 'Cobalt Core', storeId: null },
				],
			})
		);
		assert.equal(r4.status, 200);
		assert.deepEqual(await r4.json(), { ok: true });

		// Fourth sign-up with neither platform keeps previously chosen platforms
		const r5 = await betaPost(
			makeBetaRequest({
				email: 'solo@example.com',
				windows: false,
				mac: false,
				games: [],
			})
		);
		assert.equal(r5.status, 200);

		const updatedSolo = await adminPool.query(
			'SELECT email, windows, mac, platforms, games, created_at FROM beta_signups WHERE email = $1',
			['solo@example.com']
		);
		assert.equal(updatedSolo.rows.length, 1);
		assert.equal(updatedSolo.rows[0].windows, true);
		assert.equal(updatedSolo.rows[0].mac, true);
		assert.equal(updatedSolo.rows[0].platforms, 'Windows, Mac');
		assert.equal(updatedSolo.rows[0].games, 'iron sprocket; Mossy Peaks; Cobalt Core');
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

		// Verify beta_top_games counts from beta_signups.games without splitting commas
		const topRows = await adminPool.query('SELECT * FROM beta_top_games');
		assert.deepEqual(Object.keys(topRows.rows[0]), ['game_name', 'signups']);
		assert.equal(topRows.rows[0].signups, 2);
		assert.equal(topRows.rows[0].game_name.toLowerCase(), 'iron sprocket');
		const commaTitle = topRows.rows.find((r) => r.game_name === 'Sky, Earth');
		assert.ok(commaTitle, 'Title containing a comma must stay intact in beta_top_games');
		assert.equal(commaTitle.signups, 1);
	});

	it('caps total stored games per email across repeat sign-ups while keeping platforms', async (t) => {
		if (!adminPool) {
			t.skip('TEST_DATABASE_URL not set');
			return;
		}

		for (let batch = 0; batch < 4; batch += 1) {
			const games = Array.from({ length: 10 }, (_, idx) => ({
				name: `Cap Title ${batch * 10 + idx + 1}`,
				storeId: null,
			}));
			const res = await betaPost(
				makeBetaRequest({
					email: 'capped@example.com',
					windows: batch === 0,
					mac: batch === 3,
					games,
				})
			);
			assert.equal(res.status, 200);
		}

		const row = await adminPool.query(
			'SELECT windows, mac, platforms, games FROM beta_signups WHERE email = $1',
			['capped@example.com']
		);
		assert.equal(row.rows.length, 1);
		assert.equal(row.rows[0].platforms, 'Windows, Mac');
		const storedGames = row.rows[0].games.split('; ');
		assert.equal(storedGames.length, MAX_GAMES_PER_EMAIL);
		assert.equal(storedGames[0], 'Cap Title 1');
		assert.equal(storedGames[MAX_GAMES_PER_EMAIL - 1], `Cap Title ${MAX_GAMES_PER_EMAIL}`);
	});

	it('merges simultaneous sign-ups for the same email without losing platforms or games', async (t) => {
		if (!adminPool) {
			t.skip('TEST_DATABASE_URL not set');
			return;
		}

		// Two simultaneous requests for a brand-new email
		const [a, b] = await Promise.all([
			betaPost(
				makeBetaRequest({
					email: 'Race@Example.com',
					windows: true,
					mac: false,
					games: [{ name: 'Alpha Craft' }, { name: 'Shared Pick' }],
				})
			),
			betaPost(
				makeBetaRequest({
					email: '  race@example.com ',
					windows: false,
					mac: true,
					games: [{ name: 'shared pick' }, { name: 'Beta Drift' }],
				})
			),
		]);
		assert.equal(a.status, 200);
		assert.equal(b.status, 200);

		const createdRow = await adminPool.query(
			'SELECT windows, mac, platforms, games, created_at FROM beta_signups WHERE email = $1',
			['race@example.com']
		);
		assert.equal(createdRow.rows.length, 1);
		assert.equal(createdRow.rows[0].windows, true);
		assert.equal(createdRow.rows[0].mac, true);
		assert.equal(createdRow.rows[0].platforms, 'Windows, Mac');
		const initialGames = createdRow.rows[0].games.split('; ').map((g) => g.toLowerCase());
		assert.equal(initialGames.length, 3);
		assert.ok(initialGames.includes('alpha craft'));
		assert.ok(initialGames.includes('shared pick'));
		assert.ok(initialGames.includes('beta drift'));
		const firstCreatedAt = createdRow.rows[0].created_at.toISOString();

		// Four simultaneous updates on the existing row
		const updateResults = await Promise.all([
			betaPost(makeBetaRequest({ email: 'race@example.com', games: [{ name: 'Gamma Spire' }] })),
			betaPost(makeBetaRequest({ email: 'RACE@EXAMPLE.COM', games: [{ name: 'Delta Forge' }] })),
			betaPost(makeBetaRequest({ email: 'race@example.com', games: [{ name: 'Epsilon Deep' }] })),
			betaPost(makeBetaRequest({ email: 'race@example.com', games: [{ name: 'Zeta Vault' }] })),
		]);
		for (const res of updateResults) {
			assert.equal(res.status, 200);
		}

		const finalRow = await adminPool.query(
			'SELECT platforms, games, created_at FROM beta_signups WHERE email = $1',
			['race@example.com']
		);
		assert.equal(finalRow.rows[0].platforms, 'Windows, Mac');
		assert.equal(finalRow.rows[0].created_at.toISOString(), firstCreatedAt);
		const finalGames = finalRow.rows[0].games.split('; ').map((g) => g.toLowerCase());
		assert.equal(finalGames.length, 7);
		for (const expected of [
			'alpha craft',
			'shared pick',
			'beta drift',
			'gamma spire',
			'delta forge',
			'epsilon deep',
			'zeta vault',
		]) {
			assert.ok(finalGames.includes(expected), `missing ${expected} after concurrent updates`);
		}
	});

	it('supports rolling deploys with old schema/code and runs migration dry-run and idempotent apply', async (t) => {
		if (!adminPool) {
			t.skip('TEST_DATABASE_URL not set');
			return;
		}

		// Seed the legacy schema (no platforms column, beta_signup_games table, old three-column view)
		await adminPool.query(`
			CREATE TABLE beta_signups (
				email TEXT PRIMARY KEY,
				windows BOOLEAN NOT NULL DEFAULT FALSE,
				mac BOOLEAN NOT NULL DEFAULT FALSE,
				games TEXT NOT NULL DEFAULT '',
				created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
			)
		`);
		await adminPool.query(`
			CREATE TABLE beta_signup_games (
				email TEXT NOT NULL REFERENCES beta_signups(email) ON DELETE CASCADE,
				game_name TEXT NOT NULL,
				store_id INTEGER,
				PRIMARY KEY (email, game_name)
			)
		`);
		await adminPool.query(`
			CREATE VIEW beta_top_games AS
			SELECT
				MODE() WITHIN GROUP (ORDER BY game_name) AS game_name,
				MAX(store_id) AS store_id,
				COUNT(*)::INTEGER AS signups
			FROM beta_signup_games
			GROUP BY LOWER(game_name)
			ORDER BY signups DESC, game_name ASC
		`);

		// Seed old comma-format rows including a title containing a comma
		await adminPool.query(`
			INSERT INTO beta_signups (email, windows, mac, games) VALUES
				('comma-old@example.com', TRUE, FALSE, 'Sky, Earth, Mossy Peaks'),
				('rolling@example.com', FALSE, TRUE, 'Zebra Run, Iron Sprocket'),
				('empty-old@example.com', FALSE, FALSE, '')
		`);
		await adminPool.query(`
			INSERT INTO beta_signup_games (email, game_name, store_id) VALUES
				('comma-old@example.com', 'Sky, Earth', 101),
				('comma-old@example.com', 'Mossy Peaks', 102),
				('rolling@example.com', 'Iron Sprocket', 201),
				('rolling@example.com', 'Zebra Run', 202)
		`);

		// New code runs before migration: adds platforms column only, leaves legacy table and view intact
		const rollingRes = await betaPost(
			makeBetaRequest({
				email: 'ROLLING@example.com',
				windows: true,
				mac: false,
				games: [{ name: 'iron sprocket' }, { name: 'Tunnel Hopper' }],
			})
		);
		assert.equal(rollingRes.status, 200);

		const freshRes = await betaPost(
			makeBetaRequest({
				email: 'fresh@example.com',
				windows: true,
				mac: true,
				games: [{ name: 'Caverns, Crystals' }],
			})
		);
		assert.equal(freshRes.status, 200);

		// Verify generated platforms column filled old rows and legacy table/view remain untouched
		const preMigrationRows = await adminPool.query(
			'SELECT email, platforms FROM beta_signups ORDER BY email'
		);
		assert.deepEqual(preMigrationRows.rows, [
			{ email: 'comma-old@example.com', platforms: 'Windows' },
			{ email: 'empty-old@example.com', platforms: '' },
			{ email: 'fresh@example.com', platforms: 'Windows, Mac' },
			{ email: 'rolling@example.com', platforms: 'Windows, Mac' },
		]);
		const legacyStillThere = await adminPool.query(`SELECT COUNT(*)::INTEGER AS c FROM beta_signup_games`);
		assert.equal(legacyStillThere.rows[0].c, 4);
		const oldViewStillHasStoreId = await adminPool.query(
			'SELECT game_name, store_id, signups FROM beta_top_games ORDER BY game_name'
		);
		assert.equal(oldViewStillHasStoreId.rows.length, 4);

		// Simulate old code writing after the new platforms column already exists
		await adminPool.query(
			`
			INSERT INTO beta_signups (email, windows, mac, games)
			VALUES ($1, $2, $3, $4)
			ON CONFLICT (email) DO UPDATE
			SET windows = EXCLUDED.windows,
				mac = EXCLUDED.mac,
				games = EXCLUDED.games
			`,
			['oldcode@example.com', true, true, 'Iron Sprocket, Mossy Peaks']
		);
		await adminPool.query('DELETE FROM beta_signup_games WHERE email = $1', ['oldcode@example.com']);
		await adminPool.query(
			`INSERT INTO beta_signup_games (email, game_name, store_id) VALUES ($1, $2, $3), ($1, $4, $5)`,
			['oldcode@example.com', 'Iron Sprocket', 201, 'Mossy Peaks', 102]
		);

		const oldCodePlatform = await adminPool.query(
			'SELECT platforms FROM beta_signups WHERE email = $1',
			['oldcode@example.com']
		);
		assert.equal(oldCodePlatform.rows[0].platforms, 'Windows, Mac');

		const migrateScript = path.join(REPO_ROOT, 'scripts/migrate-beta-games.mjs');
		const allEmails = [
			'comma-old@example.com',
			'rolling@example.com',
			'empty-old@example.com',
			'fresh@example.com',
			'oldcode@example.com',
		];

		// Dry run prints counts only, never emails, and leaves database unchanged
		const dryOut = execFileSync('node', [migrateScript], {
			env: { ...process.env, DATABASE_URL: testDbUrl },
			encoding: 'utf8',
			stdio: 'pipe',
		});
		assert.match(dryOut, /DRY RUN/);
		assert.match(dryOut, /Total sign-ups:\s+5/);
		assert.match(dryOut, /Legacy game rows:\s+6/);
		assert.match(dryOut, /Sign-up rows to update:\s+3/);
		assert.match(dryOut, /Archive beta_signup_games:\s+yes/);
		assert.match(dryOut, /Replace beta_top_games view:\s+yes/);
		for (const addr of allEmails) {
			assert.equal(dryOut.includes(addr), false, 'Dry run output must never print emails');
		}
		const stillNotArchived = await adminPool.query(`SELECT to_regclass('archive.beta_signup_games') AS rel`);
		assert.equal(stillNotArchived.rows[0].rel, null);

		// Apply migration once
		const applyOut = execFileSync('node', [migrateScript, '--apply'], {
			env: { ...process.env, DATABASE_URL: testDbUrl },
			encoding: 'utf8',
			stdio: 'pipe',
		});
		assert.match(applyOut, /Beta games migration complete/);
		assert.match(applyOut, /Sign-up rows updated:\s+3/);
		assert.match(applyOut, /Archived beta_signup_games:\s+yes/);
		assert.match(applyOut, /Replaced beta_top_games:\s+yes/);
		for (const addr of allEmails) {
			assert.equal(applyOut.includes(addr), false, 'Apply output must never print emails');
		}

		// Verify rebuilt games, preserved commas, archived legacy rows, and replaced view
		const migratedRows = await adminPool.query(
			'SELECT email, platforms, games FROM beta_signups ORDER BY email'
		);
		assert.deepEqual(migratedRows.rows, [
			{
				email: 'comma-old@example.com',
				platforms: 'Windows',
				games: 'Sky, Earth; Mossy Peaks',
			},
			{
				email: 'empty-old@example.com',
				platforms: '',
				games: '',
			},
			{
				email: 'fresh@example.com',
				platforms: 'Windows, Mac',
				games: 'Caverns, Crystals',
			},
			{
				email: 'oldcode@example.com',
				platforms: 'Windows, Mac',
				games: 'Iron Sprocket; Mossy Peaks',
			},
			{
				email: 'rolling@example.com',
				platforms: 'Windows, Mac',
				games: 'Zebra Run; Iron Sprocket; Tunnel Hopper',
			},
		]);

		const publicLegacy = await adminPool.query(`SELECT to_regclass('public.beta_signup_games') AS rel`);
		assert.equal(publicLegacy.rows[0].rel, null);
		const archivedRows = await adminPool.query(
			'SELECT COUNT(*)::INTEGER AS c FROM archive.beta_signup_games'
		);
		assert.equal(archivedRows.rows[0].c, 6);

		const newTopGames = await adminPool.query('SELECT * FROM beta_top_games');
		assert.deepEqual(Object.keys(newTopGames.rows[0]), ['game_name', 'signups']);
		assert.deepEqual(newTopGames.rows, [
			{ game_name: 'Iron Sprocket', signups: 2 },
			{ game_name: 'Mossy Peaks', signups: 2 },
			{ game_name: 'Caverns, Crystals', signups: 1 },
			{ game_name: 'Sky, Earth', signups: 1 },
			{ game_name: 'Tunnel Hopper', signups: 1 },
			{ game_name: 'Zebra Run', signups: 1 },
		]);

		// Running migration a second time is a safe no-op
		const secondApplyOut = execFileSync('node', [migrateScript, '--apply'], {
			env: { ...process.env, DATABASE_URL: testDbUrl },
			encoding: 'utf8',
			stdio: 'pipe',
		});
		assert.match(secondApplyOut, /Sign-up rows updated:\s+0/);
		assert.match(secondApplyOut, /Archived beta_signup_games:\s+no \(already archived\)/);
		assert.match(secondApplyOut, /Replaced beta_top_games:\s+no/);
		for (const addr of allEmails) {
			assert.equal(secondApplyOut.includes(addr), false);
		}
		const archivedAfterSecond = await adminPool.query(
			'SELECT COUNT(*)::INTEGER AS c FROM archive.beta_signup_games'
		);
		assert.equal(archivedAfterSecond.rows[0].c, 6);
	});

	it('adds platforms column automatically when migration runs directly on legacy schema', async (t) => {
		if (!adminPool) {
			t.skip('TEST_DATABASE_URL not set');
			return;
		}

		await adminPool.query(`
			CREATE TABLE beta_signups (
				email TEXT PRIMARY KEY,
				windows BOOLEAN NOT NULL DEFAULT FALSE,
				mac BOOLEAN NOT NULL DEFAULT FALSE,
				games TEXT NOT NULL DEFAULT '',
				created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
			)
		`);
		await adminPool.query(`
			CREATE TABLE beta_signup_games (
				email TEXT NOT NULL REFERENCES beta_signups(email) ON DELETE CASCADE,
				game_name TEXT NOT NULL,
				store_id INTEGER,
				PRIMARY KEY (email, game_name)
			)
		`);
		await adminPool.query(`
			INSERT INTO beta_signups (email, windows, mac, games) VALUES
				('win@example.com', TRUE, FALSE, 'Iron Sprocket, Mossy Peaks'),
				('mac@example.com', FALSE, TRUE, 'Tunnel Hopper')
		`);
		await adminPool.query(`
			INSERT INTO beta_signup_games (email, game_name, store_id) VALUES
				('win@example.com', 'Iron Sprocket', 101),
				('win@example.com', 'Mossy Peaks', 102),
				('mac@example.com', 'Tunnel Hopper', 103)
		`);

		const migrateScript = path.join(REPO_ROOT, 'scripts/migrate-beta-games.mjs');
		const out = execFileSync('node', [migrateScript, '--apply'], {
			env: { ...process.env, DATABASE_URL: testDbUrl },
			encoding: 'utf8',
			stdio: 'pipe',
		});
		assert.match(out, /Added platforms column:\s+yes/);
		assert.match(out, /Sign-up rows updated:\s+1/);
		assert.match(out, /Archived beta_signup_games:\s+yes/);
		assert.equal(out.includes('win@example.com'), false);
		assert.equal(out.includes('mac@example.com'), false);

		const rows = await adminPool.query(
			'SELECT email, platforms, games FROM beta_signups ORDER BY email'
		);
		assert.deepEqual(rows.rows, [
			{ email: 'mac@example.com', platforms: 'Mac', games: 'Tunnel Hopper' },
			{ email: 'win@example.com', platforms: 'Windows', games: 'Iron Sprocket; Mossy Peaks' },
		]);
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
