import { gamesMethodNotAllowed, handleGamesSearch } from './_lib/games-handler.js';

export async function GET(request) {
	return handleGamesSearch(request);
}

export function POST() {
	return gamesMethodNotAllowed();
}

export function PUT() {
	return gamesMethodNotAllowed();
}

export function PATCH() {
	return gamesMethodNotAllowed();
}

export function DELETE() {
	return gamesMethodNotAllowed();
}

export function HEAD() {
	return gamesMethodNotAllowed();
}
