import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';

import {
	BETA_EMAIL_SUBJECT,
	buildBetaInviteText,
	buildIdempotencyKey,
	ensureKeysSchema,
	importKeysIntoDb,
	parseKeyFileText,
	runBetaKeySend,
} from '../scripts/beta-keys-lib.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_KEYS = [
	'TEST1-KEY01-MOCK1',
	'TEST2-KEY02-MOCK2',
	'TEST3-KEY03-MOCK3',
	'TEST4-KEY04-MOCK4',
];

describe('key file parsing and public isolation', () => {
	it('parses plain text, CSV, and TSV key files with deduplication and header skipping', () => {
		const content = [
			'# Steam beta keys batch',
			'steam_key,batch',
			'test1-key01-mock1,wave1',
			'"TEST2-KEY02-MOCK2"\twave1',
			'TEST1-KEY01-MOCK1',
			'not-a-valid-key',
			'player@example.com',
			'',
			'TEST3-KEY03-MOCK3',
		].join('\n');

		const parsed = parseKeyFileText(content);
		assert.deepEqual(parsed.keys, [
			'TEST1-KEY01-MOCK1',
			'TEST2-KEY02-MOCK2',
			'TEST3-KEY03-MOCK3',
		]);
		assert.equal(parsed.duplicatesInFile, 1);
		assert.equal(parsed.skippedLines, 2);
	});

	it('keeps key table and email provider completely absent from public api routes', () => {
		const apiDir = path.join(REPO_ROOT, 'api');
		const files = [];
		function walk(dir) {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) walk(full);
				else if (entry.isFile()) files.push(full);
			}
		}
		walk(apiDir);
		assert.ok(files.length > 0);
		for (const file of files) {
			const src = fs.readFileSync(file, 'utf8');
			assert.equal(src.includes('beta_steam_keys'), false, `${file} must not access keys table`);
			assert.equal(src.includes('RESEND_API_KEY'), false, `${file} must not reference email secret`);
		}
	});

	it('drafts plain invite email containing Steam redemption steps', () => {
		const body = buildBetaInviteText(FAKE_KEYS[0]);
		assert.equal(BETA_EMAIL_SUBJECT, 'Your DrillBots beta Steam key');
		assert.ok(body.includes(FAKE_KEYS[0]));
		assert.ok(body.includes('Activate a Product on Steam'));
		assert.equal(/[\u2014\u2013\u00b7]/.test(body), false);
	});
});

describe('beta Steam keys database and CLI workflow', () => {
	const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '';
	let pool = null;

	before(async () => {
		if (testDbUrl) {
			pool = new Pool({ connectionString: testDbUrl });
		}
	});

	beforeEach(async () => {
		if (pool) {
			await pool.query('DROP SCHEMA IF EXISTS archive CASCADE');
			await pool.query('DROP TABLE IF EXISTS beta_steam_keys');
			await pool.query('DROP VIEW IF EXISTS beta_top_games');
			await pool.query('DROP TABLE IF EXISTS beta_signup_games');
			await pool.query('DROP TABLE IF EXISTS beta_signups');
			await ensureKeysSchema(pool);
		}
	});

	after(async () => {
		if (pool) {
			await pool.end();
		}
	});

	it('enforces one key per person and one person per key in Postgres', async (t) => {
		if (!pool) {
			t.skip('TEST_DATABASE_URL not set');
			return;
		}

		await pool.query(`INSERT INTO beta_signups (email) VALUES ($1), ($2)`, [
			'alice@example.com',
			'bob@example.com',
		]);
		await importKeysIntoDb(pool, [FAKE_KEYS[0], FAKE_KEYS[1]]);

		// Duplicate key insert fails at primary key constraint without ON CONFLICT
		await assert.rejects(
			pool.query(`INSERT INTO beta_steam_keys (steam_key) VALUES ($1)`, [FAKE_KEYS[0]]),
			(err) => err && err.code === '23505'
		);

		// Assigning a second key to the same person fails at unique email constraint
		await pool.query(
			`UPDATE beta_steam_keys SET email = $1, assigned_at = NOW() WHERE steam_key = $2`,
			['alice@example.com', FAKE_KEYS[0]]
		);
		await assert.rejects(
			pool.query(
				`UPDATE beta_steam_keys SET email = $1, assigned_at = NOW() WHERE steam_key = $2`,
				['alice@example.com', FAKE_KEYS[1]]
			),
			(err) => err && err.code === '23505'
		);

		// Marking sent_at without an email fails at check constraint
		await assert.rejects(
			pool.query(`UPDATE beta_steam_keys SET sent_at = NOW() WHERE steam_key = $1`, [FAKE_KEYS[1]]),
			(err) => err && err.code === '23514'
		);
	});

	it('defaults to dry run counts and reports people without keys', async (t) => {
		if (!pool) {
			t.skip('TEST_DATABASE_URL not set');
			return;
		}

		await pool.query(`INSERT INTO beta_signups (email) VALUES ($1), ($2), ($3)`, [
			'one@example.com',
			'two@example.com',
			'three@example.com',
		]);
		await importKeysIntoDb(pool, [FAKE_KEYS[0]]);

		let calls = 0;
		const dry = await runBetaKeySend({
			pool,
			send: false,
			fetchImpl: async () => {
				calls += 1;
				throw new Error('dry run must not send');
			},
		});

		assert.equal(calls, 0);
		assert.equal(dry.dryRun, true);
		assert.equal(dry.totalSignups, 3);
		assert.equal(dry.alreadySent, 0);
		assert.equal(dry.availableKeys, 1);
		assert.equal(dry.wouldSend, 1);
		assert.equal(dry.withoutKey, 2);

		const assignedCount = await pool.query(
			`SELECT COUNT(*)::INTEGER AS c FROM beta_steam_keys WHERE email IS NOT NULL`
		);
		assert.equal(assignedCount.rows[0].c, 0);
	});

	it('sends once per person, recovers safely after halfway failure, and counts missing keys', async (t) => {
		if (!pool) {
			t.skip('TEST_DATABASE_URL not set');
			return;
		}

		await pool.query(
			`
			INSERT INTO beta_signups (email, created_at) VALUES
				('first@example.com',  NOW() - INTERVAL '3 minutes'),
				('second@example.com', NOW() - INTERVAL '2 minutes'),
				('third@example.com',  NOW() - INTERVAL '1 minute'),
				('fourth@example.com', NOW())
			`
		);
		await importKeysIntoDb(pool, [FAKE_KEYS[0], FAKE_KEYS[1], FAKE_KEYS[2]]);

		const deliveries = [];
		let failSecondOnce = true;

		const mockFetch = async (_url, init) => {
			const payload = JSON.parse(init.body);
			const recipient = payload.to[0];
			const idempotency = init.headers['Idempotency-Key'];
			assert.equal(init.headers.Authorization, 'Bearer test-token');
			assert.equal(idempotency, buildIdempotencyKey(recipient));

			if (recipient === 'second@example.com' && failSecondOnce) {
				failSecondOnce = false;
				return new Response(JSON.stringify({ name: 'application_error' }), { status: 500 });
			}

			deliveries.push({
				to: recipient,
				subject: payload.subject,
				text: payload.text,
				idempotency,
			});
			return new Response(JSON.stringify({ id: `msg_${deliveries.length}` }), {
				status: 200,
				headers: { 'Content-Type': 'application/json' },
			});
		};

		// First run stops halfway on recipient two
		const firstRun = await runBetaKeySend({
			pool,
			send: true,
			from: 'DrillBots <beta@mail.drillbots.com>',
			apiKey: 'test-token',
			fetchImpl: mockFetch,
			delayMs: 0,
		});
		assert.equal(firstRun.sentThisRun, 1);
		assert.equal(firstRun.failedThisRun, 1);
		assert.equal(firstRun.alreadySent, 1);
		assert.equal(firstRun.assignedUnsent, 1);
		assert.equal(firstRun.withoutKey, 1);

		const keyAssignedToSecond = await pool.query(
			`SELECT steam_key, sent_at FROM beta_steam_keys WHERE email = $1`,
			['second@example.com']
		);
		assert.equal(keyAssignedToSecond.rows.length, 1);
		assert.equal(keyAssignedToSecond.rows[0].sent_at, null);
		const savedKeyForSecond = keyAssignedToSecond.rows[0].steam_key;

		// Resuming sends the exact same key to recipient two, sends to three, and counts four as missing a key
		const secondRun = await runBetaKeySend({
			pool,
			send: true,
			from: 'DrillBots <beta@mail.drillbots.com>',
			apiKey: 'test-token',
			fetchImpl: mockFetch,
			delayMs: 0,
		});
		assert.equal(secondRun.sentThisRun, 2);
		assert.equal(secondRun.failedThisRun, 0);
		assert.equal(secondRun.alreadySent, 3);
		assert.equal(secondRun.assignedUnsent, 0);
		assert.equal(secondRun.withoutKey, 1);
		assert.equal(secondRun.stoppedReason, 'out_of_keys');

		const secondDelivery = deliveries.find((d) => d.to === 'second@example.com');
		assert.ok(secondDelivery);
		assert.ok(secondDelivery.text.includes(savedKeyForSecond));
		assert.equal(deliveries.length, 3);

		// Re-running again does not resend to anyone
		const thirdRun = await runBetaKeySend({
			pool,
			send: true,
			from: 'DrillBots <beta@mail.drillbots.com>',
			apiKey: 'test-token',
			fetchImpl: mockFetch,
			delayMs: 0,
		});
		assert.equal(thirdRun.sentThisRun, 0);
		assert.equal(thirdRun.alreadySent, 3);
		assert.equal(thirdRun.withoutKey, 1);
		assert.equal(deliveries.length, 3);

		// Adding one more key lets the waiting fourth person receive theirs
		await importKeysIntoDb(pool, [FAKE_KEYS[3]]);
		const fourthRun = await runBetaKeySend({
			pool,
			send: true,
			from: 'DrillBots <beta@mail.drillbots.com>',
			apiKey: 'test-token',
			fetchImpl: mockFetch,
			delayMs: 0,
		});
		assert.equal(fourthRun.sentThisRun, 1);
		assert.equal(fourthRun.alreadySent, 4);
		assert.equal(fourthRun.withoutKey, 0);
		assert.equal(fourthRun.availableKeys, 0);
		assert.equal(deliveries.length, 4);
	});

	it('stops cleanly on provider rate limit and respects --limit cap', async (t) => {
		if (!pool) {
			t.skip('TEST_DATABASE_URL not set');
			return;
		}

		await pool.query(
			`
			INSERT INTO beta_signups (email, created_at) VALUES
				('a@example.com', NOW() - INTERVAL '2 minutes'),
				('b@example.com', NOW() - INTERVAL '1 minute'),
				('c@example.com', NOW())
			`
		);
		await importKeysIntoDb(pool, [FAKE_KEYS[0], FAKE_KEYS[1], FAKE_KEYS[2]]);

		// Limit caps the batch cleanly
		const limited = await runBetaKeySend({
			pool,
			send: true,
			limit: 1,
			from: 'DrillBots <beta@mail.drillbots.com>',
			apiKey: 'test-token',
			delayMs: 0,
			fetchImpl: async () =>
				new Response(JSON.stringify({ id: 'msg_lim' }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				}),
		});
		assert.equal(limited.sentThisRun, 1);
		assert.equal(limited.stoppedReason, 'limit_reached');
		assert.equal(limited.alreadySent, 1);
		assert.equal(limited.unassignedSignups, 2);

		// Provider quota response stops batch safely without burning extra keys
		const rateLimited = await runBetaKeySend({
			pool,
			send: true,
			from: 'DrillBots <beta@mail.drillbots.com>',
			apiKey: 'test-token',
			delayMs: 0,
			fetchImpl: async () =>
				new Response(JSON.stringify({ name: 'daily_quota_exceeded' }), {
					status: 429,
					headers: { 'Content-Type': 'application/json' },
				}),
		});
		assert.equal(rateLimited.sentThisRun, 0);
		assert.equal(rateLimited.failedThisRun, 1);
		assert.equal(rateLimited.stoppedReason, 'rate_or_quota_limit');
		assert.equal(rateLimited.assignedUnsent, 1);
		assert.equal(rateLimited.unassignedSignups, 1);
	});

	it('CLI import refuses files inside the repo and never prints keys in output', async (t) => {
		if (!pool) {
			t.skip('TEST_DATABASE_URL not set');
			return;
		}

		// Refuses a path inside the repository
		let threwInsideRepo = false;
		try {
			execFileSync('node', [path.join(REPO_ROOT, 'scripts/import-beta-keys.mjs'), path.join(REPO_ROOT, 'package.json')], {
				env: { ...process.env, DATABASE_URL: testDbUrl },
				encoding: 'utf8',
				stdio: 'pipe',
			});
		} catch (err) {
			threwInsideRepo = true;
			assert.match(String(err.stderr), /outside the repo/i);
		}
		assert.equal(threwInsideRepo, true);

		// Imports from a temp file outside the repo and prints only counts
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drillbots-keys-test-'));
		const keyFile = path.join(tmpDir, 'keys.txt');
		try {
			fs.writeFileSync(keyFile, `${FAKE_KEYS[0]}\n${FAKE_KEYS[1]}\n`, 'utf8');
			const importOut = execFileSync(
				'node',
				[path.join(REPO_ROOT, 'scripts/import-beta-keys.mjs'), keyFile],
				{
					env: { ...process.env, DATABASE_URL: testDbUrl },
					encoding: 'utf8',
					stdio: 'pipe',
				}
			);
			assert.match(importOut, /Added to database:\s+2/);
			for (const key of FAKE_KEYS) {
				assert.equal(importOut.includes(key), false, 'CLI import output must never contain a key');
			}

			// Re-importing same file adds zero duplicates
			const reimportOut = execFileSync(
				'node',
				[path.join(REPO_ROOT, 'scripts/import-beta-keys.mjs'), keyFile],
				{
					env: { ...process.env, DATABASE_URL: testDbUrl },
					encoding: 'utf8',
					stdio: 'pipe',
				}
			);
			assert.match(reimportOut, /Added to database:\s+0/);
			assert.match(reimportOut, /Already in database:\s+2/);

			// Dry-run CLI prints counts only and never prints keys or emails
			await pool.query(`INSERT INTO beta_signups (email) VALUES ($1)`, ['hidden-user@example.com']);
			const dryOut = execFileSync(
				'node',
				[path.join(REPO_ROOT, 'scripts/send-beta-keys.mjs')],
				{
					env: { ...process.env, DATABASE_URL: testDbUrl },
					encoding: 'utf8',
					stdio: 'pipe',
				}
			);
			assert.match(dryOut, /DRY RUN/);
			assert.match(dryOut, /Would send on next run:\s+1/);
			assert.equal(dryOut.includes('hidden-user@example.com'), false);
			for (const key of FAKE_KEYS) {
				assert.equal(dryOut.includes(key), false);
			}
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
