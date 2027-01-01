import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SCHEMA_LOCK_KEY } from '../api/_lib/db.js';
import {
	MAX_GAMES_PER_EMAIL,
	PLATFORMS_COLUMN_DEF,
	TOP_GAMES_VIEW_SQL,
	rebuildGamesFromLegacy,
} from '../api/_lib/games-list.js';
import { createCliPool } from './beta-keys-lib.mjs';

async function relationExists(client, schemaSql, relName, relKinds) {
	const res = await client.query(
		`
		SELECT 1
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = ${schemaSql}
			AND c.relname = $1
			AND c.relkind = ANY($2::char[])
		`,
		[relName, relKinds]
	);
	return res.rowCount > 0;
}

async function columnExists(client, tableName, columnName) {
	const res = await client.query(
		`
		SELECT 1
		FROM information_schema.columns
		WHERE table_schema = current_schema()
			AND table_name = $1
			AND column_name = $2
		`,
		[tableName, columnName]
	);
	return res.rowCount > 0;
}

async function topGamesViewNeedsReplace(client) {
	const exists = await relationExists(client, 'current_schema()', 'beta_top_games', ['v']);
	if (!exists) return true;
	const hasStoreId = await columnExists(client, 'beta_top_games', 'store_id');
	if (hasStoreId) return true;
	const defRes = await client.query(
		`
		SELECT definition
		FROM pg_views
		WHERE schemaname = current_schema()
			AND viewname = 'beta_top_games'
		`
	);
	const def = defRes.rows[0]?.definition || '';
	return def.includes('beta_signup_games');
}

export async function migrateBetaGames(pool, { apply = false } = {}) {
	const client = await pool.connect();
	try {
		await client.query('BEGIN');
		await client.query('SELECT pg_advisory_xact_lock($1)', [SCHEMA_LOCK_KEY]);

		const hasSignupsTable = await relationExists(client, 'current_schema()', 'beta_signups', ['r']);
		if (!hasSignupsTable) {
			if (apply) {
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
				await client.query('DROP VIEW IF EXISTS beta_top_games');
				await client.query(TOP_GAMES_VIEW_SQL);
				await client.query('COMMIT');
			} else {
				await client.query('ROLLBACK');
			}
			return {
				dryRun: !apply,
				totalSignups: 0,
				legacyGameRows: 0,
				signupsWithLegacyGames: 0,
				rowsUpdated: 0,
				platformsColumnAdded: !hasSignupsTable && apply,
				legacyTableArchived: false,
				alreadyArchived: false,
				viewReplaced: apply,
			};
		}

		const hasPlatformsColumn = await columnExists(client, 'beta_signups', 'platforms');
		const hasLegacyTable = await relationExists(client, 'current_schema()', 'beta_signup_games', ['r']);
		const hasArchivedTable = await relationExists(client, `'archive'`, 'beta_signup_games', ['r']);
		const viewNeedsReplace = await topGamesViewNeedsReplace(client);

		if (apply && !hasPlatformsColumn) {
			await client.query(`
				ALTER TABLE beta_signups
				ADD COLUMN IF NOT EXISTS platforms ${PLATFORMS_COLUMN_DEF}
			`);
		}

		const signupsQuery = apply
			? 'SELECT email, games FROM beta_signups ORDER BY email ASC FOR UPDATE'
			: 'SELECT email, games FROM beta_signups ORDER BY email ASC';
		const signupsRes = await client.query(signupsQuery);

		const legacyByEmail = new Map();
		let legacyGameRows = 0;
		if (hasLegacyTable) {
			const legacyRes = await client.query(
				'SELECT email, game_name FROM beta_signup_games ORDER BY email ASC, game_name ASC'
			);
			legacyGameRows = legacyRes.rows.length;
			for (const row of legacyRes.rows) {
				let list = legacyByEmail.get(row.email);
				if (!list) {
					list = [];
					legacyByEmail.set(row.email, list);
				}
				list.push(row.game_name);
			}
		}

		let rowsUpdated = 0;
		for (const row of signupsRes.rows) {
			const legacyTitles = legacyByEmail.get(row.email) || [];
			const rebuilt = rebuildGamesFromLegacy(row.games, legacyTitles, MAX_GAMES_PER_EMAIL);
			if (rebuilt !== row.games) {
				rowsUpdated += 1;
				if (apply) {
					await client.query('UPDATE beta_signups SET games = $2 WHERE email = $1', [
						row.email,
						rebuilt,
					]);
				}
			}
		}

		let legacyTableArchived = false;
		if (apply) {
			if (viewNeedsReplace) {
				await client.query('DROP VIEW IF EXISTS beta_top_games');
			}

			if (hasLegacyTable) {
				await client.query('CREATE SCHEMA IF NOT EXISTS archive');
				if (!hasArchivedTable) {
					await client.query('ALTER TABLE beta_signup_games SET SCHEMA archive');
					legacyTableArchived = true;
				} else {
					// Preserve any late rows written if the legacy table reappeared after an earlier run.
					await client.query(`
						INSERT INTO archive.beta_signup_games (email, game_name, store_id)
						SELECT email, game_name, store_id
						FROM beta_signup_games
						ON CONFLICT (email, game_name) DO NOTHING
					`);
					const extraName = `beta_signup_games_extra_${Date.now()}`;
					await client.query(`ALTER TABLE beta_signup_games RENAME TO ${extraName}`);
					await client.query(`ALTER TABLE ${extraName} SET SCHEMA archive`);
					legacyTableArchived = true;
				}
			}

			if (viewNeedsReplace) {
				await client.query(TOP_GAMES_VIEW_SQL);
			}

			await client.query('COMMIT');
		} else {
			await client.query('ROLLBACK');
		}

		return {
			dryRun: !apply,
			totalSignups: signupsRes.rows.length,
			legacyGameRows,
			signupsWithLegacyGames: legacyByEmail.size,
			rowsUpdated,
			platformsColumnAdded: !hasPlatformsColumn,
			legacyTableArchived: apply ? legacyTableArchived : hasLegacyTable,
			alreadyArchived: !hasLegacyTable && hasArchivedTable,
			viewReplaced: viewNeedsReplace,
		};
	} catch (err) {
		await client.query('ROLLBACK').catch(() => {});
		throw err;
	} finally {
		client.release();
	}
}

function printUsage() {
	console.log('Usage:');
	console.log('  Dry run (default, counts only):');
	console.log('    DATABASE_URL=... node scripts/migrate-beta-games.mjs');
	console.log('  Apply migration in one transaction:');
	console.log('    DATABASE_URL=... node scripts/migrate-beta-games.mjs --apply');
}

function parseArgs(argv) {
	let apply = false;
	let help = false;
	for (const arg of argv) {
		if (arg === '--') continue;
		if (arg === '--apply') {
			apply = true;
		} else if (arg === '--help' || arg === '-h') {
			help = true;
		} else {
			throw new Error(`Unknown option: ${arg}`);
		}
	}
	return { apply, help };
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	if (opts.help) {
		printUsage();
		process.exit(0);
	}

	const dbUrl =
		process.env.DATABASE_URL || process.env.DATABASE_URL_UNPOOLED || process.env.POSTGRES_URL || '';
	const pool = createCliPool(dbUrl);
	try {
		const result = await migrateBetaGames(pool, { apply: opts.apply });
		if (result.dryRun) {
			console.log('Beta games migration DRY RUN (no changes made):');
			console.log(`  Total sign-ups:              ${result.totalSignups}`);
			console.log(`  Legacy game rows:            ${result.legacyGameRows}`);
			console.log(`  Sign-ups with legacy games:  ${result.signupsWithLegacyGames}`);
			console.log(`  Sign-up rows to update:      ${result.rowsUpdated}`);
			console.log(`  Add platforms column:        ${result.platformsColumnAdded ? 'yes' : 'no'}`);
			console.log(
				`  Archive beta_signup_games:   ${
					result.legacyTableArchived ? 'yes' : result.alreadyArchived ? 'no (already archived)' : 'no'
				}`
			);
			console.log(`  Replace beta_top_games view: ${result.viewReplaced ? 'yes' : 'no'}`);
			console.log('Pass --apply to run this migration.');
			return;
		}

		console.log('Beta games migration complete:');
		console.log(`  Total sign-ups:              ${result.totalSignups}`);
		console.log(`  Legacy game rows processed:  ${result.legacyGameRows}`);
		console.log(`  Sign-ups with legacy games:  ${result.signupsWithLegacyGames}`);
		console.log(`  Sign-up rows updated:        ${result.rowsUpdated}`);
		console.log(`  Added platforms column:      ${result.platformsColumnAdded ? 'yes' : 'no'}`);
		console.log(
			`  Archived beta_signup_games:  ${
				result.legacyTableArchived ? 'yes' : result.alreadyArchived ? 'no (already archived)' : 'no'
			}`
		);
		console.log(`  Replaced beta_top_games:     ${result.viewReplaced ? 'yes' : 'no'}`);
	} finally {
		await pool.end();
	}
}

const isEntrypoint =
	process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
	main().catch((err) => {
		// Never echo raw database error details so emails cannot reach terminal logs.
		if (err && typeof err.code === 'string') {
			console.error(`Error: database failure (${err.code})`);
		} else {
			const message = err && typeof err.message === 'string' ? err.message : 'Migration failed.';
			console.error(`Error: ${message}`);
		}
		process.exit(1);
	});
}
