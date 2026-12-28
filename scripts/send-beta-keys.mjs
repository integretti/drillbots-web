import { createCliPool, runBetaKeySend } from './beta-keys-lib.mjs';

function printUsage() {
	console.log('Usage:');
	console.log('  Dry run (default, counts only):');
	console.log('    DATABASE_URL=... npm run beta:send-keys');
	console.log('  Send invites (explicit flag required):');
	console.log('    DATABASE_URL=... RESEND_API_KEY=... BETA_FROM_EMAIL="DrillBots <beta@mail.drillbots.com>" npm run beta:send-keys -- --send [--limit 100]');
}

function parseArgs(argv) {
	let send = false;
	let limit = null;
	let from = process.env.BETA_FROM_EMAIL || '';
	let replyTo = process.env.BETA_REPLY_TO || '';
	let help = false;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === '--') continue;
		if (arg === '--help' || arg === '-h') {
			help = true;
		} else if (arg === '--send') {
			send = true;
		} else if (arg === '--limit') {
			const val = Number(argv[i + 1]);
			if (!Number.isInteger(val) || val < 1) {
				throw new Error('Option --limit must be a positive integer.');
			}
			limit = val;
			i += 1;
		} else if (arg === '--from') {
			from = argv[i + 1] || '';
			i += 1;
		} else if (arg === '--reply-to') {
			replyTo = argv[i + 1] || '';
			i += 1;
		} else {
			throw new Error(`Unknown option: ${arg}`);
		}
	}

	return { send, limit, from, replyTo, help };
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	if (opts.help) {
		printUsage();
		process.exit(0);
	}

	const dbUrl = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
	const pool = createCliPool(dbUrl);
	try {
		const result = await runBetaKeySend({
			pool,
			send: opts.send,
			limit: opts.limit,
			from: opts.from,
			replyTo: opts.replyTo,
			apiKey: process.env.RESEND_API_KEY || '',
		});

		if (result.dryRun) {
			console.log('Beta key send DRY RUN (no keys assigned, no emails sent):');
			console.log(`  Total sign-ups:              ${result.totalSignups}`);
			console.log(`  Already sent:                ${result.alreadySent}`);
			console.log(`  Assigned, not yet sent:      ${result.assignedUnsent}`);
			console.log(`  Waiting sign-ups (no key):   ${result.unassignedSignups}`);
			console.log(`  Unused keys available:       ${result.availableKeys}`);
			console.log(`  Would send on next run:      ${result.wouldSend}`);
			console.log(`  Sign-ups with NO key left:   ${result.withoutKey}`);
			console.log('Pass --send to assign keys and send emails.');
			return;
		}

		console.log('Beta key send complete:');
		console.log(`  Sent this run:               ${result.sentThisRun}`);
		console.log(`  Failed this run:             ${result.failedThisRun}`);
		console.log(`  Already sent (total):        ${result.alreadySent}`);
		console.log(`  Assigned, still unsent:      ${result.assignedUnsent}`);
		console.log(`  Sign-ups with NO key left:   ${result.withoutKey}`);
		console.log(`  Unused keys remaining:       ${result.availableKeys}`);
		if (result.stoppedReason) {
			console.log(`  Stopped reason:              ${result.stoppedReason}`);
		}
		if (result.failedThisRun > 0) {
			process.exitCode = 1;
		}
	} finally {
		await pool.end();
	}
}

main().catch((err) => {
	// Never echo raw database errors so emails or key values cannot reach terminal logs.
	if (err && typeof err.code === 'string') {
		console.error(`Error: database or network failure (${err.code})`);
	} else {
		const message = err && typeof err.message === 'string' ? err.message : 'Send failed.';
		console.error(`Error: ${message}`);
	}
	process.exit(1);
});
