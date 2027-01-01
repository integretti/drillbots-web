# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Promotional website for the game Drill Bots (Steam release). Single-page static site built with Astro.

## Commands

```bash
npm run dev      # Start dev server (localhost:4321)
npm run build    # Build for production (output: dist/)
npm run preview  # Preview production build locally
npm test         # Run API validation and Postgres tests (set TEST_DATABASE_URL for DB tests)
```

## Architecture

- **Framework**: Astro (static site generator, zero JS by default)
- **Structure**: Single page at `src/pages/index.astro`
- **Styling**: Scoped CSS within Astro components (no external CSS framework)
- **Assets**: Static files in `public/` (images, favicon, etc.)

## Key Files

- `src/pages/index.astro` - Main landing page with Steam wishlist link
- `astro.config.mjs` - Astro configuration
- `public/` - Static assets (add logo, screenshots, trailer here)

## Deployment

Astro builds to static HTML. Deploy `dist/` folder to any static host (Netlify, Vercel, GitHub Pages, etc.).

## Guide pages (/guide)

Hidden reference pages (`noindex, nofollow` in both HTML `<meta>` and `vercel.json`, not linked from `src/pages/index.astro`):

- Index: `public/guide/index.html` (links to `/guide/moves` and `/guide/bugs`)
- Fist moves: `public/guide/moves/index.html` with clips in `public/guide/moves/clips/` (old `/moves`, `/moves/`, and `/moves/clips/*` redirect permanently via `vercel.json`)
- Bugs: `public/guide/bugs/index.html` with clips in `public/guide/bugs/clips/<id>.webp` (looping animated WebP, 640x360, under 1.5 MB each, lazy loaded)
- Bugs data list: `CHAPTERS` array inside `public/guide/bugs/index.html`

To add a bug:
1. Record its clip with `Client/scripts/playtest/bug_clip.py --bug <id> --chapter <n> --out public/guide/bugs/clips/<id>.webp` in the game repo.
2. Add one entry `{ id, name, hp, dmg, note }` to that chapter's `bugs` array in `CHAPTERS` in `public/guide/bugs/index.html` (in encounter order, chapter boss last). Use `hp` solo as it spawns at chapter start and `dmg` as actual solo robot health lost per hit after scaling (short `a / b` if two attacks). Leave `note` empty unless the clip alone does not show what the bug does (at most ~6 plain words).

To add a new chapter (e.g. Chapter 3):
1. Add one `{ title: "Chapter 3: <Biome>", bugs: [...] }` object to `CHAPTERS` in `public/guide/bugs/index.html`.
2. Add its clips in `public/guide/bugs/clips/`.

## Beta sign-up page (/beta)

Unlinked beta sign-up page (`src/pages/beta.astro`) backed by two standalone Vercel Functions in `api/`:

- `POST /api/beta` (`api/beta.js`): validates email (required), optional Windows/Mac flags, and up to ten optional game titles, then writes to Postgres using the `DATABASE_URL` environment variable injected by Vercel Storage (Neon). Writes only to `beta_signups` (one row per email, with generated `platforms` text from `windows`/`mac` and `; `-separated `games`), appending newly chosen platforms and unique games on repeat sign-ups up to a per-email cap while preserving `created_at`. On a fresh database it also creates the `beta_top_games` view (`game_name`, `signups`) counting from `beta_signups.games`; on an existing database it only adds the `platforms` column and leaves any legacy table/view untouched for zero-downtime deploys.
- `GET /api/games?q=` (`api/games.js`): server-side cached proxy for game title suggestions so the browser never calls external stores directly.
- Swap the looping clip by changing `HERO_CLIP` and `HERO_POSTER` at the top of `src/pages/beta.astro` (supports image clips or `.mp4`/`.webm` videos).
- One-time migration from legacy `beta_signup_games`:
  - `DATABASE_URL=... node scripts/migrate-beta-games.mjs` (or `npm run beta:migrate-games`) defaults to a counts-only dry run; pass `--apply` after deploying to rebuild `beta_signups.games` in `; ` format from `beta_signup_games` plus newer entries, move `beta_signup_games` to schema `archive`, and replace `beta_top_games` in one transaction. Safe to run twice.
- Private Steam key distribution is local-only (never exposed on `/api/*`):
  - `npm run beta:import-keys -- /path/outside/repo/keys.txt` (`scripts/import-beta-keys.mjs`) loads keys into `beta_steam_keys` without printing keys.
  - `npm run beta:send-keys` (`scripts/send-beta-keys.mjs`) defaults to a counts-only dry run; pass `--send` with `RESEND_API_KEY` and `BETA_FROM_EMAIL` to assign one key per sign-up and send via Resend safely across retries.
