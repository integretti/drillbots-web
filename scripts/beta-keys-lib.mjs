import crypto from 'node:crypto';
import path from 'node:path';
import { Pool } from 'pg';

import { PLATFORMS_COLUMN_DEF } from '../api/_lib/games-list.js';

const STEAM_KEY_RE = /^[A-Z0-9]{4,7}(?:-[A-Z0-9]{4,7}){2,4}$/;
const HEADER_WORDS = new Set(['key', 'keys', 'steam_key', 'steamkey', 'code', 'product key', 'product_key']);
const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const DEFAULT_SEND_DELAY_MS = 250;
const REQUEST_TIMEOUT_MS = 10000;

export const BETA_EMAIL_SUBJECT = 'Your DrillBots beta Steam key';

export function buildBetaInviteText(steamKey) {
	return [
		'Hi,',
		'',
		'The DrillBots beta is open! Here is your Steam key:',
		'',
		steamKey,
		'',
		'How to redeem it on Steam:',
		'1. Open the Steam app on Windows or Mac and sign in.',
		'2. Click Games in the top menu, then choose Activate a Product on Steam.',
		'3. Follow the prompts, paste your key above, and finish activation.',
		'4. Find DrillBots in your Steam Library and click Install.',
		'',
		'Thanks for testing DrillBots!',
		'',
		'The DrillBots team',
	].join('\n');
}

export function normalizeDbConnectionString(rawUrl) {
	try {
		const parsed = new URL(rawUrl);
		const mode = parsed.searchParams.get('sslmode');
		const libpqCompat = parsed.searchParams.get('uselibpqcompat');
		if (mode === 'require' && libpqCompat !== 'true') {
			parsed.searchParams.set('sslmode', 'verify-full');
			return parsed.toString();
		}
		return rawUrl;
	} catch {
		return rawUrl;
	}
}

export function createCliPool(connectionString) {
	if (!connectionString) {
		throw new Error('Missing DATABASE_URL environment variable.');
	}
	return new Pool({
		connectionString: normalizeDbConnectionString(connectionString),
		max: 3,
		connectionTimeoutMillis: 10000,
		query_timeout: 15000,
	});
}

export function isPathInsideDir(targetPath, dirPath) {
	const resolvedTarget = path.resolve(targetPath);
	const resolvedDir = path.resolve(dirPath);
	const rel = path.relative(resolvedDir, resolvedTarget);
	return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function parseKeyFileText(text) {
	const lines = String(text || '').split(/\r?\n/);
	const keys = [];
	const seen = new Set();
	let duplicatesInFile = 0;
	let skippedLines = 0;

	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith('#')) continue;

		// Support plain lines, CSV, or TSV exports by taking the first column cleanly.
		const firstCol = trimmed.split(/[,\t;]/)[0].trim().replace(/^["']|["']$/g, '').trim();
		if (!firstCol) continue;

		if (HEADER_WORDS.has(firstCol.toLowerCase())) {
			continue;
		}

		const normalized = firstCol.toUpperCase();
		if (!STEAM_KEY_RE.test(normalized)) {
			skippedLines += 1;
			continue;
		}

		if (seen.has(normalized)) {
			duplicatesInFile += 1;
			continue;
		}

		seen.add(normalized);
		keys.push(normalized);
	}

	return { keys, duplicatesInFile, skippedLines };
}

export async function ensureKeysSchema(pool) {
	const client = await pool.connect();
	try {
		await client.query('BEGIN');
		await client.query(`
			CREATE TABLE IF NOT EXISTS beta_signups (
				email TEXT PRIMARY KEY,
				windows BOOLEAN NOT NULL DEFAULT FALSE,
				mac BOOLEAN NOT NULL DEFAULT FALSE,
				platforms ${PLATFORMS_COLUMN_DEF},
				games TEXT NOT NULL DEFAULT '',
				created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
			)
		`);
		await client.query(`
			ALTER TABLE beta_signups
			ADD COLUMN IF NOT EXISTS platforms ${PLATFORMS_COLUMN_DEF}
		`);
		await client.query(`
			CREATE TABLE IF NOT EXISTS beta_steam_keys (
				steam_key TEXT PRIMARY KEY,
				email TEXT UNIQUE REFERENCES beta_signups(email) ON DELETE RESTRICT,
				assigned_at TIMESTAMPTZ,
				sent_at TIMESTAMPTZ,
				provider_message_id TEXT,
				added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
				CHECK (
					(email IS NULL AND assigned_at IS NULL AND sent_at IS NULL)
					OR (email IS NOT NULL AND assigned_at IS NOT NULL)
				),
				CHECK (sent_at IS NULL OR email IS NOT NULL)
			)
		`);
		await client.query(`
			CREATE INDEX IF NOT EXISTS idx_beta_steam_keys_available
			ON beta_steam_keys (added_at, steam_key)
			WHERE email IS NULL
		`);
		await client.query('COMMIT');
	} catch (err) {
		await client.query('ROLLBACK').catch(() => {});
		throw err;
	} finally {
		client.release();
	}
}

export async function importKeysIntoDb(pool, keys) {
	await ensureKeysSchema(pool);

	let inserted = 0;
	let alreadyInDb = 0;

	const client = await pool.connect();
	try {
		await client.query('BEGIN');
		for (const key of keys) {
			const res = await client.query(
				`INSERT INTO beta_steam_keys (steam_key) VALUES ($1) ON CONFLICT (steam_key) DO NOTHING`,
				[key]
			);
			if (res.rowCount === 1) inserted += 1;
			else alreadyInDb += 1;
		}
		await client.query('COMMIT');
	} catch (err) {
		await client.query('ROLLBACK').catch(() => {});
		throw err;
	} finally {
		client.release();
	}

	const counts = await pool.query(`
		SELECT
			COUNT(*)::INTEGER AS total_keys,
			COUNT(*) FILTER (WHERE email IS NULL)::INTEGER AS available_keys
		FROM beta_steam_keys
	`);

	return {
		inserted,
		alreadyInDb,
		totalKeys: counts.rows[0].total_keys,
		availableKeys: counts.rows[0].available_keys,
	};
}

export async function getSendPlan(pool) {
	await ensureKeysSchema(pool);

	const res = await pool.query(`
		SELECT
			(SELECT COUNT(*)::INTEGER FROM beta_signups) AS total_signups,
			(SELECT COUNT(*)::INTEGER FROM beta_steam_keys WHERE sent_at IS NOT NULL) AS already_sent,
			(SELECT COUNT(*)::INTEGER FROM beta_steam_keys WHERE email IS NOT NULL AND sent_at IS NULL) AS assigned_unsent,
			(
				SELECT COUNT(*)::INTEGER
				FROM beta_signups s
				LEFT JOIN beta_steam_keys k ON k.email = s.email
				WHERE k.email IS NULL
			) AS unassigned_signups,
			(SELECT COUNT(*)::INTEGER FROM beta_steam_keys WHERE email IS NULL) AS available_keys
	`);

	const row = res.rows[0];
	const canSendNow = row.assigned_unsent + Math.min(row.unassigned_signups, row.available_keys);
	const withoutKey = Math.max(0, row.unassigned_signups - row.available_keys);

	return {
		totalSignups: row.total_signups,
		alreadySent: row.already_sent,
		assignedUnsent: row.assigned_unsent,
		unassignedSignups: row.unassigned_signups,
		availableKeys: row.available_keys,
		canSendNow,
		withoutKey,
	};
}

export function buildIdempotencyKey(email) {
	const digest = crypto.createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 32);
	return `drillbots-beta-key-${digest}`;
}

async function claimOrLoadKeyForEmail(pool, email) {
	const client = await pool.connect();
	try {
		await client.query('BEGIN');

		const existing = await client.query(
			`SELECT steam_key, sent_at FROM beta_steam_keys WHERE email = $1 FOR UPDATE`,
			[email]
		);
		if (existing.rows.length > 0) {
			await client.query('COMMIT');
			return {
				status: existing.rows[0].sent_at ? 'already_sent' : 'ready',
				steamKey: existing.rows[0].steam_key,
			};
		}

		const nextFree = await client.query(`
			SELECT steam_key
			FROM beta_steam_keys
			WHERE email IS NULL
			ORDER BY added_at ASC, steam_key ASC
			FOR UPDATE SKIP LOCKED
			LIMIT 1
		`);
		if (nextFree.rows.length === 0) {
			await client.query('COMMIT');
			return { status: 'no_key', steamKey: null };
		}

		const chosenKey = nextFree.rows[0].steam_key;
		await client.query(
			`UPDATE beta_steam_keys SET email = $1, assigned_at = NOW() WHERE steam_key = $2`,
			[email, chosenKey]
		);
		await client.query('COMMIT');
		return { status: 'ready', steamKey: chosenKey };
	} catch (err) {
		await client.query('ROLLBACK').catch(() => {});
		throw err;
	} finally {
		client.release();
	}
}

async function sendViaResend({
	apiKey,
	from,
	replyTo,
	to,
	steamKey,
	fetchImpl = fetch,
	endpointUrl = RESEND_ENDPOINT,
}) {
	const payload = {
		from,
		to: [to],
		subject: BETA_EMAIL_SUBJECT,
		text: buildBetaInviteText(steamKey),
	};
	if (replyTo) {
		payload.reply_to = replyTo;
	}

	const response = await fetchImpl(endpointUrl, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${apiKey}`,
			'Content-Type': 'application/json',
			'Idempotency-Key': buildIdempotencyKey(to),
		},
		body: JSON.stringify(payload),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});

	let data = null;
	try {
		data = await response.json();
	} catch {
		data = null;
	}

	if (response.ok) {
		const messageId = data && typeof data.id === 'string' ? data.id : null;
		return { ok: true, status: response.status, messageId };
	}

	return {
		ok: false,
		status: response.status,
		rateLimited: response.status === 429,
		errorName: data && typeof data.name === 'string' ? data.name : `http_${response.status}`,
	};
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runBetaKeySend({
	pool,
	send = false,
	limit = null,
	from = '',
	replyTo = '',
	apiKey = '',
	fetchImpl = fetch,
	delayMs = DEFAULT_SEND_DELAY_MS,
	endpointUrl = RESEND_ENDPOINT,
}) {
	const initialPlan = await getSendPlan(pool);
	const effectiveLimit =
		typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? limit : null;

	if (!send) {
		return {
			dryRun: true,
			...initialPlan,
			wouldSend:
				effectiveLimit === null
					? initialPlan.canSendNow
					: Math.min(initialPlan.canSendNow, effectiveLimit),
			sentThisRun: 0,
			failedThisRun: 0,
			stoppedReason: null,
		};
	}

	if (!apiKey) {
		throw new Error('Missing RESEND_API_KEY environment variable.');
	}
	if (!from) {
		throw new Error('Missing BETA_FROM_EMAIL environment variable (or --from flag).');
	}

	// Resume any assigned-but-unsent rows first, then take remaining sign-ups in order.
	const recipientsRes = await pool.query(`
		SELECT email
		FROM (
			SELECT k.email, 0 AS priority, k.assigned_at AS sort_time
			FROM beta_steam_keys k
			WHERE k.email IS NOT NULL AND k.sent_at IS NULL
			UNION ALL
			SELECT s.email, 1 AS priority, s.created_at AS sort_time
			FROM beta_signups s
			LEFT JOIN beta_steam_keys k ON k.email = s.email
			WHERE k.email IS NULL
		) pending
		ORDER BY priority ASC, sort_time ASC, email ASC
	`);

	let sentThisRun = 0;
	let failedThisRun = 0;
	let stoppedReason = null;

	for (const row of recipientsRes.rows) {
		if (effectiveLimit !== null && sentThisRun >= effectiveLimit) {
			stoppedReason = 'limit_reached';
			break;
		}

		const claim = await claimOrLoadKeyForEmail(pool, row.email);
		if (claim.status === 'already_sent') {
			continue;
		}
		if (claim.status === 'no_key') {
			stoppedReason = 'out_of_keys';
			break;
		}

		let result;
		try {
			result = await sendViaResend({
				apiKey,
				from,
				replyTo,
				to: row.email,
				steamKey: claim.steamKey,
				fetchImpl,
				endpointUrl,
			});
		} catch {
			failedThisRun += 1;
			stoppedReason = 'network_error';
			break;
		}

		if (!result.ok) {
			failedThisRun += 1;
			stoppedReason = result.rateLimited ? 'rate_or_quota_limit' : `provider_${result.errorName}`;
			break;
		}

		await pool.query(
			`
			UPDATE beta_steam_keys
			SET sent_at = NOW(), provider_message_id = $2
			WHERE email = $1 AND sent_at IS NULL
			`,
			[row.email, result.messageId]
		);
		sentThisRun += 1;

		if (delayMs > 0) {
			await sleep(delayMs);
		}
	}

	const finalPlan = await getSendPlan(pool);
	return {
		dryRun: false,
		...finalPlan,
		sentThisRun,
		failedThisRun,
		stoppedReason,
	};
}
