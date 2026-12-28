import { Pool } from 'pg';
import { attachDatabasePool } from '@vercel/functions';

const SCHEMA_LOCK_KEY = 742918341;
const POOL_MAX_CONNECTIONS = 3;
const CONNECT_TIMEOUT_MS = 5000;
const IDLE_TIMEOUT_MS = 10000;
const QUERY_TIMEOUT_MS = 5000;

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
				games TEXT NOT NULL DEFAULT '',
				created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
			)
		`);
		await client.query(`
			CREATE TABLE IF NOT EXISTS beta_signup_games (
				email TEXT NOT NULL REFERENCES beta_signups(email) ON DELETE CASCADE,
				game_name TEXT NOT NULL,
				store_id INTEGER,
				PRIMARY KEY (email, game_name)
			)
		`);
		await client.query(`
			CREATE INDEX IF NOT EXISTS idx_beta_signup_games_name
			ON beta_signup_games (LOWER(game_name))
		`);
		await client.query(`
			CREATE OR REPLACE VIEW beta_top_games AS
			SELECT
				MODE() WITHIN GROUP (ORDER BY game_name) AS game_name,
				MAX(store_id) AS store_id,
				COUNT(*)::INTEGER AS signups
			FROM beta_signup_games
			GROUP BY LOWER(game_name)
			ORDER BY signups DESC, game_name ASC
		`);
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

	const gamesSummary = games.map((g) => g.name).join(', ');
	const client = await pool.connect();
	try {
		await client.query('BEGIN');
		await client.query(
			`
			INSERT INTO beta_signups (email, windows, mac, games)
			VALUES ($1, $2, $3, $4)
			ON CONFLICT (email) DO UPDATE
			SET windows = EXCLUDED.windows,
				mac = EXCLUDED.mac,
				games = EXCLUDED.games
			`,
			[email, windows, mac, gamesSummary]
		);

		await client.query('DELETE FROM beta_signup_games WHERE email = $1', [email]);

		if (games.length > 0) {
			const placeholders = [];
			const values = [];
			let idx = 1;
			for (const game of games) {
				placeholders.push(`($${idx}, $${idx + 1}, $${idx + 2})`);
				values.push(email, game.name, game.storeId);
				idx += 3;
			}
			await client.query(
				`INSERT INTO beta_signup_games (email, game_name, store_id) VALUES ${placeholders.join(', ')}`,
				values
			);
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
