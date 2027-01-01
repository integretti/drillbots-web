import { Pool } from 'pg';
import { attachDatabasePool } from '@vercel/functions';

import {
	GAMES_SEPARATOR,
	MAX_GAMES_PER_EMAIL,
	PLATFORMS_COLUMN_DEF,
	TOP_GAMES_VIEW_SQL,
	mergeGamesList,
	splitGamesText,
} from './games-list.js';

export const SCHEMA_LOCK_KEY = 742918341;
const POOL_MAX_CONNECTIONS = 3;
const CONNECT_TIMEOUT_MS = 5000;
const IDLE_TIMEOUT_MS = 10000;
const QUERY_TIMEOUT_MS = 5000;

export { GAMES_SEPARATOR, MAX_GAMES_PER_EMAIL };

let cachedPool = null;
let cachedConnectionString = null;
let schemaReadyPromise = null;

function getConnectionString() {
	return process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
}

function getSchemaConnectionString() {
	return process.env.DATABASE_URL_UNPOOLED || getConnectionString();
}

// Upgrade weak sslmode defaults to strict verification to avoid driver warnings
// while preserving full TLS certificate validation for hosted Postgres.
function normalizeConnectionString(rawUrl) {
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

function buildPool(rawUrl) {
	const pool = new Pool({
		connectionString: normalizeConnectionString(rawUrl),
		max: POOL_MAX_CONNECTIONS,
		connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
		idleTimeoutMillis: IDLE_TIMEOUT_MS,
		query_timeout: QUERY_TIMEOUT_MS,
	});
	attachDatabasePool(pool);
	return pool;
}

function getPool() {
	const rawUrl = getConnectionString();
	if (!rawUrl) {
		const err = new Error('Database connection is not configured');
		err.code = 'DB_UNCONFIGURED';
		throw err;
	}
	if (cachedPool && cachedConnectionString === rawUrl) {
		return cachedPool;
	}
	if (cachedPool) {
		cachedPool.end().catch(() => {});
		cachedPool = null;
		schemaReadyPromise = null;
	}
	cachedPool = buildPool(rawUrl);
	cachedConnectionString = rawUrl;
	return cachedPool;
}

async function createSchemaOnClient(client) {
	await client.query('BEGIN');
	try {
		await client.query('SELECT pg_advisory_xact_lock($1)', [SCHEMA_LOCK_KEY]);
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
		// Only add the generated platforms column; leave any legacy table and view intact
		// so old and new code can run side by side until the migration script runs.
		await client.query(`
			ALTER TABLE beta_signups
			ADD COLUMN IF NOT EXISTS platforms ${PLATFORMS_COLUMN_DEF}
		`);
		const viewCheck = await client.query(`
			SELECT 1
			FROM pg_class c
			JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = current_schema()
				AND c.relname = 'beta_top_games'
		`);
		if (viewCheck.rowCount === 0) {
			await client.query(TOP_GAMES_VIEW_SQL);
		}
		await client.query('COMMIT');
	} catch (err) {
		await client.query('ROLLBACK').catch(() => {});
		throw err;
	}
}

async function ensureSchema(pool) {
	if (!schemaReadyPromise) {
		schemaReadyPromise = (async () => {
			const schemaUrl = getSchemaConnectionString();
			const mainUrl = getConnectionString();
			if (schemaUrl && schemaUrl !== mainUrl) {
				const directPool = buildPool(schemaUrl);
				const client = await directPool.connect();
				try {
					await createSchemaOnClient(client);
				} finally {
					client.release();
					await directPool.end().catch(() => {});
				}
				return;
			}
			const client = await pool.connect();
			try {
				await createSchemaOnClient(client);
			} finally {
				client.release();
			}
		})().catch((err) => {
			schemaReadyPromise = null;
			throw err;
		});
	}
	await schemaReadyPromise;
}

export async function saveBetaSignup({ email, windows, mac, games }) {
	const pool = getPool();
	await ensureSchema(pool);

	const normalizedEmail = email.trim().toLowerCase();
	const incomingNames = mergeGamesList(
		[],
		games.map((g) => (typeof g === 'string' ? g : g.name)),
		MAX_GAMES_PER_EMAIL
	);
	const initialGamesText = incomingNames.join(GAMES_SEPARATOR);

	const client = await pool.connect();
	try {
		await client.query('BEGIN');

		// Insert atomically if new; if a row already exists or another transaction inserts
		// concurrently, fall through to a row-locked read-merge-update so nothing is lost.
		const inserted = await client.query(
			`
			INSERT INTO beta_signups (email, windows, mac, games)
			VALUES ($1, $2, $3, $4)
			ON CONFLICT (email) DO NOTHING
			RETURNING email
			`,
			[normalizedEmail, windows, mac, initialGamesText]
		);

		if (inserted.rowCount === 0) {
			const existingRes = await client.query(
				`
				SELECT windows, mac, games
				FROM beta_signups
				WHERE email = $1
				FOR UPDATE
				`,
				[normalizedEmail]
			);

			if (existingRes.rowCount > 0) {
				const existing = existingRes.rows[0];
				const nextWindows = Boolean(existing.windows) || windows;
				const nextMac = Boolean(existing.mac) || mac;
				const mergedGames = mergeGamesList(
					splitGamesText(existing.games),
					incomingNames,
					MAX_GAMES_PER_EMAIL
				).join(GAMES_SEPARATOR);

				await client.query(
					`
					UPDATE beta_signups
					SET windows = $2,
						mac = $3,
						games = $4
					WHERE email = $1
					`,
					[normalizedEmail, nextWindows, nextMac, mergedGames]
				);
			}
		}

		await client.query('COMMIT');
	} catch (err) {
		await client.query('ROLLBACK').catch(() => {});
		throw err;
	} finally {
		client.release();
	}
}

export async function closeDbPool() {
	schemaReadyPromise = null;
	cachedConnectionString = null;
	if (cachedPool) {
		const pool = cachedPool;
		cachedPool = null;
		await pool.end();
	}
}
