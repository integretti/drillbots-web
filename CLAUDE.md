# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Promotional website for the game Drill Bots (Steam release). Single-page static site built with Astro.

## Commands

```bash
npm run dev      # Start dev server (localhost:4321)
npm run build    # Build for production (output: dist/)
npm run preview  # Preview production build locally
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
