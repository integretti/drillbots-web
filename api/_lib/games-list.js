import { cleanGameName } from './validate.js';

export const GAMES_SEPARATOR = '; ';
export const MAX_GAMES_PER_EMAIL = 30;

export const PLATFORMS_COLUMN_DEF = `TEXT GENERATED ALWAYS AS (
	CASE
		WHEN windows AND mac THEN 'Windows, Mac'
		WHEN windows THEN 'Windows'
		WHEN mac THEN 'Mac'
		ELSE ''
	END
) STORED`;

export const TOP_GAMES_VIEW_SQL = `
CREATE VIEW beta_top_games AS
WITH per_signup_games AS (
	SELECT DISTINCT ON (s.email, LOWER(btrim(raw_title)))
		s.email,
		btrim(raw_title) AS game_name
	FROM beta_signups s
	CROSS JOIN LATERAL unnest(string_to_array(s.games, '; ')) AS raw_title
	WHERE s.games <> ''
		AND btrim(raw_title) <> ''
	ORDER BY s.email, LOWER(btrim(raw_title)), btrim(raw_title)
)
SELECT
	MODE() WITHIN GROUP (ORDER BY game_name) AS game_name,
	COUNT(*)::INTEGER AS signups
FROM per_signup_games
GROUP BY LOWER(game_name)
ORDER BY signups DESC, game_name ASC
`;

export function splitGamesText(raw) {
	if (typeof raw !== 'string' || !raw.trim()) return [];
	return raw
		.split(GAMES_SEPARATOR)
		.map((part) => cleanGameName(part))
		.filter(Boolean);
}

export function mergeGamesList(existingTitles, incomingTitles, maxGames = MAX_GAMES_PER_EMAIL) {
	const merged = [];
	const seen = new Set();

	const addTitle = (raw) => {
		const name = cleanGameName(raw);
		if (!name) return;
		const key = name.toLowerCase();
		if (seen.has(key) || merged.length >= maxGames) return;
		seen.add(key);
		merged.push(name);
	};

	for (const title of existingTitles) {
		addTitle(title);
	}
	for (const title of incomingTitles) {
		addTitle(title);
	}

	return merged;
}

// Match a legacy comma-joined segment back to exact titles from the old table,
// preserving original order and commas inside individual titles.
function matchLegacyCommaSegment(segment, legacyTitles, requireAll) {
	const cleaned = legacyTitles.map((t) => cleanGameName(t)).filter(Boolean);
	if (!segment || cleaned.length === 0) return null;

	// Guard against pathological inputs; legacy rows were capped at a small count.
	if (cleaned.length > 20) {
		const joined = cleaned.join(', ');
		return segment.toLowerCase() === joined.toLowerCase() ? cleaned : null;
	}

	// Sort candidates longest first so titles containing commas match before prefixes.
	const candidates = cleaned
		.map((name, idx) => ({ name, lower: name.toLowerCase(), idx }))
		.sort((a, b) => b.name.length - a.name.length);

	const segLower = segment.toLowerCase();
	const allMask = (1 << candidates.length) - 1;
	const failed = new Set();

	function search(offset, usedMask) {
		if (offset === segLower.length) {
			if (requireAll && usedMask !== allMask) return null;
			return usedMask !== 0 ? [] : null;
		}
		const stateKey = `${offset}:${usedMask}`;
		if (failed.has(stateKey)) return null;

		for (let i = 0; i < candidates.length; i += 1) {
			const bit = 1 << i;
			if ((usedMask & bit) !== 0) continue;
			const cand = candidates[i];
			if (!segLower.startsWith(cand.lower, offset)) continue;

			const afterTitle = offset + cand.lower.length;
			if (afterTitle === segLower.length) {
				const tail = search(afterTitle, usedMask | bit);
				if (tail !== null) return [cand.name, ...tail];
			} else if (segLower[afterTitle] === ',') {
				let nextOffset = afterTitle + 1;
				while (nextOffset < segLower.length && segLower[nextOffset] === ' ') {
					nextOffset += 1;
				}
				const tail = search(nextOffset, usedMask | bit);
				if (tail !== null) return [cand.name, ...tail];
			}
		}

		failed.add(stateKey);
		return null;
	}

	return search(0, 0);
}

export function rebuildGamesFromLegacy(currentGamesText, legacyTitles, maxGames = MAX_GAMES_PER_EMAIL) {
	const currentTokens = splitGamesText(currentGamesText);
	const cleanLegacy = [];
	const legacySeen = new Set();
	for (const raw of legacyTitles) {
		const name = cleanGameName(raw);
		if (!name) continue;
		const key = name.toLowerCase();
		if (legacySeen.has(key)) continue;
		legacySeen.add(key);
		cleanLegacy.push(name);
	}

	if (cleanLegacy.length === 0) {
		return mergeGamesList([], currentTokens, maxGames).join(GAMES_SEPARATOR);
	}

	const orderedLegacy = [];
	const newerTitles = [];

	for (const token of currentTokens) {
		const matched =
			matchLegacyCommaSegment(token, cleanLegacy, true) ||
			matchLegacyCommaSegment(token, cleanLegacy, false);
		if (matched) {
			orderedLegacy.push(...matched);
		} else {
			newerTitles.push(token);
		}
	}

	// Keep legacy titles first in recovered order, then append any missing legacy
	// titles and any newer titles already saved on the row.
	const combinedLegacy = mergeGamesList(orderedLegacy, cleanLegacy, maxGames);
	return mergeGamesList(combinedLegacy, newerTitles, maxGames).join(GAMES_SEPARATOR);
}
