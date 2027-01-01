export const MAX_BODY_BYTES = 4096;
export const MAX_EMAIL_LENGTH = 254;
export const MAX_LOCAL_PART_LENGTH = 64;
export const MAX_GAMES = 10;
export const MAX_GAME_NAME_LENGTH = 80;
export const MAX_STORE_ID = 2147483647;

export const ERROR_INVALID_EMAIL = 'Please enter a valid email address.';
export const ERROR_SAVE_FAILED = 'Could not be saved. Please try again.';
export const ERROR_RATE_LIMITED = 'Too many tries. Please wait a minute and try again.';
export const ERROR_BODY_TOO_LARGE = 'Request is too large. Please shorten your entries and try again.';
export const ERROR_INVALID_REQUEST = 'Could not read your request. Please try again.';
export const ERROR_INVALID_GAMES = 'Please enter up to 10 short game titles.';

const LOCAL_PART_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const TLD_RE = /^[a-z]{2,}$/i;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;

export function normalizeEmail(raw) {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed || trimmed.length > MAX_EMAIL_LENGTH) return null;
	if (/\s/.test(trimmed) || CONTROL_CHARS_RE.test(trimmed)) return null;

	const atIndex = trimmed.indexOf('@');
	if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf('@')) return null;

	const local = trimmed.slice(0, atIndex);
	const domain = trimmed.slice(atIndex + 1);
	if (local.length > MAX_LOCAL_PART_LENGTH || !domain || domain.length > MAX_EMAIL_LENGTH) {
		return null;
	}
	if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
	if (!LOCAL_PART_RE.test(local)) return null;

	const labels = domain.split('.');
	if (labels.length < 2) return null;
	for (const label of labels) {
		if (!DOMAIN_LABEL_RE.test(label)) return null;
	}
	if (!TLD_RE.test(labels[labels.length - 1])) return null;

	return trimmed;
}

export function cleanGameName(raw) {
	if (typeof raw !== 'string') return '';
	return raw
		.replace(CONTROL_CHARS_RE, ' ')
		.replace(/;\s+/g, ', ')
		.replace(/\s+/g, ' ')
		.trim();
}

function parseStoreId(raw) {
	if (raw === null || raw === undefined || raw === '') {
		return { ok: true, value: null };
	}
	if (typeof raw !== 'number' || !Number.isInteger(raw)) {
		return { ok: false, value: null };
	}
	if (raw < 1 || raw > MAX_STORE_ID) {
		return { ok: false, value: null };
	}
	return { ok: true, value: raw };
}

export function validateSignupPayload(body) {
	if (!body || typeof body !== 'object' || Array.isArray(body)) {
		return { ok: false, status: 400, error: ERROR_INVALID_REQUEST };
	}

	// Silent success when the hidden anti-bot field has content.
	if (typeof body.website === 'string' && body.website.trim().length > 0) {
		return { ok: true, trapped: true, data: null };
	}

	const email = normalizeEmail(body.email);
	if (!email) {
		return { ok: false, status: 400, error: ERROR_INVALID_EMAIL };
	}

	if (body.windows !== undefined && typeof body.windows !== 'boolean') {
		return { ok: false, status: 400, error: ERROR_INVALID_REQUEST };
	}
	if (body.mac !== undefined && typeof body.mac !== 'boolean') {
		return { ok: false, status: 400, error: ERROR_INVALID_REQUEST };
	}

	const windows = body.windows === true;
	const mac = body.mac === true;

	let rawGames = [];
	if (body.games !== undefined && body.games !== null) {
		if (!Array.isArray(body.games)) {
			return { ok: false, status: 400, error: ERROR_INVALID_GAMES };
		}
		if (body.games.length > MAX_GAMES) {
			return { ok: false, status: 400, error: ERROR_INVALID_GAMES };
		}
		rawGames = body.games;
	}

	const games = [];
	const seen = new Set();
	for (const entry of rawGames) {
		let rawName;
		let rawStoreId = null;

		if (typeof entry === 'string') {
			rawName = entry;
		} else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
			rawName = entry.name;
			rawStoreId = entry.storeId;
		} else {
			return { ok: false, status: 400, error: ERROR_INVALID_GAMES };
		}

		const name = cleanGameName(rawName);
		if (!name || name.length > MAX_GAME_NAME_LENGTH) {
			return { ok: false, status: 400, error: ERROR_INVALID_GAMES };
		}

		const parsedId = parseStoreId(rawStoreId);
		if (!parsedId.ok) {
			return { ok: false, status: 400, error: ERROR_INVALID_GAMES };
		}

		const key = name.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		games.push({ name, storeId: parsedId.value });
	}

	return {
		ok: true,
		trapped: false,
		data: { email, windows, mac, games },
	};
}

export async function readJsonBodyWithLimit(request, maxBytes = MAX_BODY_BYTES) {
	const lengthHeader = request.headers.get('content-length');
	if (lengthHeader !== null) {
		const declared = Number(lengthHeader);
		if (Number.isFinite(declared) && declared > maxBytes) {
			return { ok: false, status: 413, error: ERROR_BODY_TOO_LARGE };
		}
	}

	let text = '';
	if (request.body && typeof request.body.getReader === 'function') {
		const reader = request.body.getReader();
		const chunks = [];
		let total = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				total += value.byteLength;
				if (total > maxBytes) {
					await reader.cancel();
					return { ok: false, status: 413, error: ERROR_BODY_TOO_LARGE };
				}
				chunks.push(value);
			}
		} catch {
			return { ok: false, status: 400, error: ERROR_INVALID_REQUEST };
		}
		const merged = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			merged.set(chunk, offset);
			offset += chunk.byteLength;
		}
		text = new TextDecoder('utf-8', { fatal: false }).decode(merged);
	} else {
		const buf = new Uint8Array(await request.arrayBuffer());
		if (buf.byteLength > maxBytes) {
			return { ok: false, status: 413, error: ERROR_BODY_TOO_LARGE };
		}
		text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
	}

	if (!text.trim()) {
		return { ok: false, status: 400, error: ERROR_INVALID_REQUEST };
	}

	try {
		const body = JSON.parse(text);
		return { ok: true, body };
	} catch {
		return { ok: false, status: 400, error: ERROR_INVALID_REQUEST };
	}
}
