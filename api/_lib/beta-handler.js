import { saveBetaSignup } from './db.js';
import { createRateLimiter } from './rate-limit.js';
import {
	ERROR_RATE_LIMITED,
	ERROR_SAVE_FAILED,
	readJsonBodyWithLimit,
	validateSignupPayload,
} from './validate.js';

const BUCKET_WINDOW_MS = 10 * 60 * 1000;
const MAX_REQUESTS_PER_BUCKET = 10;
const GLOBAL_WINDOW_MS = 60 * 1000;
const MAX_GLOBAL_REQUESTS = 60;

const signupLimiter = createRateLimiter({
	windowMs: BUCKET_WINDOW_MS,
	maxPerBucket: MAX_REQUESTS_PER_BUCKET,
	globalWindowMs: GLOBAL_WINDOW_MS,
	maxGlobal: MAX_GLOBAL_REQUESTS,
});

function jsonResponse(payload, status, extraHeaders = {}) {
	return new Response(JSON.stringify(payload), {
		status,
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			'Cache-Control': 'no-store',
			...extraHeaders,
		},
	});
}

export function betaMethodNotAllowed() {
	return jsonResponse(
		{ ok: false, error: 'Method not allowed.' },
		405,
		{ Allow: 'POST' }
	);
}

export function resetBetaRateLimiter() {
	signupLimiter.reset();
}

export async function handleBetaPost(request, saveImpl = saveBetaSignup) {
	const limit = signupLimiter.check(request);
	if (!limit.allowed) {
		return jsonResponse(
			{ ok: false, error: ERROR_RATE_LIMITED },
			429,
			{ 'Retry-After': String(limit.retryAfterSeconds) }
		);
	}

	const parsed = await readJsonBodyWithLimit(request);
	if (!parsed.ok) {
		return jsonResponse({ ok: false, error: parsed.error }, parsed.status);
	}

	const validated = validateSignupPayload(parsed.body);
	if (!validated.ok) {
		return jsonResponse({ ok: false, error: validated.error }, validated.status);
	}

	if (validated.trapped) {
		return jsonResponse({ ok: true }, 200);
	}

	try {
		await saveImpl(validated.data);
		return jsonResponse({ ok: true }, 200);
	} catch (err) {
		const code = err && typeof err.code === 'string' ? err.code : 'unknown';
		// Log only the non-identifying error code so visitor emails never reach logs.
		console.error(`beta signup storage error (${code})`);
		const status = code === 'DB_UNCONFIGURED' ? 503 : 500;
		return jsonResponse({ ok: false, error: ERROR_SAVE_FAILED }, status);
	}
}
