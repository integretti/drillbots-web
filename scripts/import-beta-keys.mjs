import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
	createCliPool,
	importKeysIntoDb,
	isPathInsideDir,
	parseKeyFileText,
} from './beta-keys-lib.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function printUsage() {
	console.error('Usage: DATABASE_URL=... npm run beta:import-keys -- /absolute/path/to/keys.txt');
}

async function main() {
	const args = process.argv.slice(2).filter((arg) => arg !== '--');
	const filePath = args[0];

	if (!filePath || filePath === '-h' || filePath === '--help') {
		printUsage();
		process.exit(filePath ? 0 : 1);
	}

	const resolvedPath = path.resolve(filePath);
	if (isPathInsideDir(resolvedPath, REPO_ROOT)) {
		console.error('Refusing to read a key file inside the repository. Keep the key file outside the repo.');
		process.exit(1);
	}

	if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
		console.error('Key file was not found.');
		process.exit(1);
	}

	const rawText = fs.readFileSync(resolvedPath, 'utf8');
	const parsed = parseKeyFileText(rawText);

	if (parsed.keys.length === 0) {
		console.error(`No valid Steam keys found (skipped lines: ${parsed.skippedLines}).`);
		process.exit(1);
	}

	const dbUrl = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
	const pool = createCliPool(dbUrl);
	try {
		const result = await importKeysIntoDb(pool, parsed.keys);
		console.log('Steam key import complete:');
		console.log(`  Valid keys in file:     ${parsed.keys.length}`);
		console.log(`  Added to database:      ${result.inserted}`);
		console.log(`  Already in database:    ${result.alreadyInDb}`);
		console.log(`  Duplicates in file:     ${parsed.duplicatesInFile}`);
		console.log(`  Skipped invalid lines:  ${parsed.skippedLines}`);
		console.log(`  Unused keys available:  ${result.availableKeys}`);
		console.log(`  Total keys stored:      ${result.totalKeys}`);
	} finally {
		await pool.end();
	}
}

main().catch((err) => {
	// Never echo raw database errors so key values cannot reach terminal logs.
	if (err && typeof err.code === 'string') {
		console.error(`Error: database or IO failure (${err.code})`);
	} else {
		const message = err && typeof err.message === 'string' ? err.message : 'Import failed.';
		console.error(`Error: ${message}`);
	}
	process.exit(1);
});
