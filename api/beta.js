import { betaMethodNotAllowed, handleBetaPost } from './_lib/beta-handler.js';

export async function POST(request) {
	return handleBetaPost(request);
}

export function GET() {
	return betaMethodNotAllowed();
}

export function PUT() {
	return betaMethodNotAllowed();
}

export function PATCH() {
	return betaMethodNotAllowed();
}

export function DELETE() {
	return betaMethodNotAllowed();
}

export function HEAD() {
	return betaMethodNotAllowed();
}
