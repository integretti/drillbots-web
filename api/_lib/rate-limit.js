import crypto from 'node:crypto';

const EPHEMERAL_SECRET = crypto.randomBytes(32);
const BUCKET_MODULUS = 4096;
const MAX_TRACKED_BUCKETS = 1024;

function readCallerToken(request) {
	const forwarded = request.headers.get('x-forwarded-for');
	if (forwarded) {
		const first = forwarded.split(',')[0].trim();
		if (first) return first;
	}
	const realIp = request.headers.get('x-real-ip');
	if (realIp && realIp.trim()) return realIp.trim();
	return 'default';
}

// Hash the transient caller token with a per-process secret into a small
// integer bucket so no caller identifier is stored in memory or logs.
function ephemeralBucketId(request) {
	const digest = crypto
		.createHmac('sha256', EPHEMERAL_SECRET)
		.update(readCallerToken(request))
		.digest();
	return digest.readUInt16BE(0) % BUCKET_MODULUS;
}

function pruneOldTimestamps(timestamps, cutoff) {
	let firstValid = 0;
	while (firstValid < timestamps.length && timestamps[firstValid] <= cutoff) {
		firstValid += 1;
	}
	if (firstValid > 0) {
		timestamps.splice(0, firstValid);
	}
}

export function createRateLimiter({
	windowMs,
	maxPerBucket,
	globalWindowMs,
	maxGlobal,
}) {
	const bucketHits = new Map();
	const globalHits = [];

	function pruneBuckets(cutoff) {
		for (const [key, list] of bucketHits.entries()) {
			pruneOldTimestamps(list, cutoff);
			if (list.length === 0) {
				bucketHits.delete(key);
			}
		}
	}

	function check(request, now = Date.now()) {
		const globalCutoff = now - globalWindowMs;
		pruneOldTimestamps(globalHits, globalCutoff);
		if (globalHits.length >= maxGlobal) {
			const retryMs = Math.max(1000, globalHits[0] + globalWindowMs - now);
			return { allowed: false, retryAfterSeconds: Math.ceil(retryMs / 1000) };
		}

		const bucketCutoff = now - windowMs;
		if (bucketHits.size >= MAX_TRACKED_BUCKETS) {
			pruneBuckets(bucketCutoff);
		}

		const bucket = ephemeralBucketId(request);
		let list = bucketHits.get(bucket);
		if (!list) {
			list = [];
			bucketHits.set(bucket, list);
		} else {
			pruneOldTimestamps(list, bucketCutoff);
		}

		if (list.length >= maxPerBucket) {
			const retryMs = Math.max(1000, list[0] + windowMs - now);
			return { allowed: false, retryAfterSeconds: Math.ceil(retryMs / 1000) };
		}

		list.push(now);
		globalHits.push(now);
		return { allowed: true, retryAfterSeconds: 0 };
	}

	function reset() {
		bucketHits.clear();
		globalHits.length = 0;
	}

	return { check, reset };
}
