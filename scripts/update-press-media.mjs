#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const PRESS_DIR = path.join(REPO_ROOT, 'public', 'press');
const CLIPS_OUT_DIR = path.join(PRESS_DIR, 'clips');
const SHOTS_OUT_DIR = path.join(PRESS_DIR, 'screenshots');
const PRESS_HTML = path.join(PRESS_DIR, 'index.html');

const CLIPS = [
  { source: '10-bug-burst.mp4', slug: 'bug-burst', title: 'Bug Burst', download: 'DrillBots-Bug-Burst.gif', posterFrac: 0.444 },
  { source: '09-drill-execution.mp4', slug: 'drill-execution', title: 'Drill Execution', download: 'DrillBots-Drill-Execution.gif', posterFrac: 0.667 },
  { source: '01-lava-air-combo.mp4', slug: 'air-combo', title: 'Air Combo', download: 'DrillBots-Air-Combo.gif', posterFrac: 0.333 },
  { source: '05-mega-punch.mp4', slug: 'mega-punch', title: 'Mega Punch', download: 'DrillBots-Mega-Punch.gif', posterFrac: 0.112 },
  { source: '07-wall-breach.mp4', slug: 'wall-breach', title: 'Wall Breach', download: 'DrillBots-Wall-Breach.gif', posterFrac: 0.667 },
  { source: '06-squid-boss.mp4', slug: 'squid-boss', title: 'Squid Boss', download: 'DrillBots-Squid-Boss.gif', posterFrac: 0.444 },
  { source: '04-frozen-bug-shatter.mp4', slug: 'frozen-bug-shatter', title: 'Frozen Bug Shatter', download: 'DrillBots-Frozen-Bug-Shatter.gif', posterFrac: 0.333 },
];

const EXTRA_CLIPS = [
  {
    slug: 'drill-rig-mission',
    title: 'Drill Rig Mission',
    alt: 'Drill Rig combat and extraction clip',
    download: 'DrillBots-Drill-Rig-Mission.gif',
    sourceNames: ['drill-rig-mission.mp4', 'drill-rig.mp4'],
    posterFrac: 0.444,
  },
];

const SCREENSHOTS = [
  { slug: 'coop-drill-rig', file: 'coop-drill-rig.png' },
  { slug: 'mega-punch', file: 'mega-punch.png' },
  { slug: 'air-combo', file: 'air-combo.png' },
  { slug: 'drilling-through-rock', file: 'drilling-through-rock.png' },
  { slug: 'squid-boss', file: 'squid-boss.png' },
  { slug: 'air-fight', file: 'air-fight.png' },
  { slug: 'home-base', file: 'home-base.png' },
  { slug: 'lanternfall-town', file: 'lanternfall-town.png' },
];

const WEB_CLIP_WIDTH = 960;
const WEB_CLIP_MIN_BYTES = 950 * 1024;
const WEB_CLIP_MAX_BYTES = 1950 * 1024;
const WEBP_FALLBACK_WIDTH = 640;
const WEBP_FALLBACK_FPS = 24;
const GIF_WIDTH = 640;
const GIF_FPS = 20;
const GIF_MAX_BYTES = 10 * 1024 * 1024;
const SHOT_WEB_WIDTH = 1280;

function parseArgs(argv) {
  const opts = {
    clipsDir: null,
    drillRig: null,
    screenshotsDir: null,
    refreshScreenshots: false,
    skipHtml: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--clips-dir' && argv[i + 1]) {
      opts.clipsDir = path.resolve(argv[++i]);
    } else if (arg === '--drill-rig' && argv[i + 1]) {
      opts.drillRig = path.resolve(argv[++i]);
    } else if (arg === '--screenshots-dir' && argv[i + 1]) {
      opts.screenshotsDir = path.resolve(argv[++i]);
    } else if (arg === '--refresh-screenshots') {
      opts.refreshScreenshots = true;
    } else if (arg === '--skip-html') {
      opts.skipHtml = true;
    } else if (arg === '-h' || arg === '--help') {
      console.log(
        'Usage: node scripts/update-press-media.mjs [--clips-dir <dir>] [--drill-rig <mp4>] [--screenshots-dir <dir>] [--refresh-screenshots] [--skip-html]'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.clipsDir && !opts.drillRig && !opts.screenshotsDir && !opts.refreshScreenshots) {
    throw new Error('Pass at least one media source option.');
  }
  return opts;
}

function runFfmpeg(args) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    stdio: 'inherit',
  });
}

function probe(filePath) {
  const out = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration,size:stream=codec_type,codec_name,width,height,avg_frame_rate',
      '-of',
      'json',
      filePath,
    ],
    { encoding: 'utf8' }
  );
  const data = JSON.parse(out);
  const video = (data.streams || []).find((s) => s.codec_type === 'video') || {};
  return {
    duration: Number(data.format?.duration || 0),
    size: Number(data.format?.size || fs.statSync(filePath).size),
    width: Number(video.width || 0),
    height: Number(video.height || 0),
  };
}

function formatSize(bytes) {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.round(bytes / 1024)} KB`;
}

function encodeWebClip(srcPath, outPath) {
  let crf = 22;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    runFfmpeg([
      '-i',
      srcPath,
      '-vf',
      `scale=${WEB_CLIP_WIDTH}:-2:flags=lanczos`,
      '-c:v',
      'libx264',
      '-preset',
      'slow',
      '-profile:v',
      'main',
      '-level',
      '4.1',
      '-pix_fmt',
      'yuv420p',
      '-crf',
      String(crf),
      '-an',
      '-movflags',
      '+faststart',
      outPath,
    ]);
    const bytes = fs.statSync(outPath).size;
    if (bytes > WEB_CLIP_MAX_BYTES && crf < 30) {
      crf += 2;
      continue;
    }
    if (bytes < WEB_CLIP_MIN_BYTES && crf > 16) {
      crf -= 2;
      continue;
    }
    break;
  }
}

function encodeWebpFallback(srcPath, outPath) {
  runFfmpeg([
    '-i',
    srcPath,
    '-vf',
    `fps=${WEBP_FALLBACK_FPS},scale=${WEBP_FALLBACK_WIDTH}:-2:flags=lanczos`,
    '-c:v',
    'libwebp_anim',
    '-lossless',
    '0',
    '-compression_level',
    '4',
    '-q:v',
    '66',
    '-preset',
    'default',
    '-loop',
    '0',
    '-an',
    outPath,
  ]);
}

function encodeGifDownload(srcPath, outPath) {
  const palettePath = path.join(os.tmpdir(), `press-gif-pal-${process.pid}-${Date.now()}.png`);
  const colorCaps = [256, 192, 160, 128];
  try {
    for (const maxColors of colorCaps) {
      runFfmpeg([
        '-i',
        srcPath,
        '-vf',
        `fps=${GIF_FPS},scale=${GIF_WIDTH}:-2:flags=lanczos,palettegen=max_colors=${maxColors}:stats_mode=diff`,
        palettePath,
      ]);
      runFfmpeg([
        '-i',
        srcPath,
        '-i',
        palettePath,
        '-lavfi',
        `fps=${GIF_FPS},scale=${GIF_WIDTH}:-2:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`,
        '-loop',
        '0',
        outPath,
      ]);
      if (fs.statSync(outPath).size <= GIF_MAX_BYTES) {
        break;
      }
    }
  } finally {
    if (fs.existsSync(palettePath)) {
      fs.unlinkSync(palettePath);
    }
  }
}

function extractPoster(srcPath, outPath, width, timestampSec) {
  runFfmpeg([
    '-ss',
    timestampSec.toFixed(3),
    '-i',
    srcPath,
    '-frames:v',
    '1',
    '-vf',
    `scale=${width}:-2:flags=lanczos`,
    '-q:v',
    '3',
    outPath,
  ]);
}

function encodeWebScreenshot(srcPath, outPath) {
  runFfmpeg([
    '-i',
    srcPath,
    '-frames:v',
    '1',
    '-vf',
    `scale=${SHOT_WEB_WIDTH}:-2:flags=lanczos`,
    '-q:v',
    '3',
    outPath,
  ]);
}

function processCombatClip(clip, srcPath, metaUpdates, report) {
  const srcInfo = probe(srcPath);
  const gifOut = path.join(CLIPS_OUT_DIR, `${clip.slug}.gif`);
  const webOut = path.join(CLIPS_OUT_DIR, `${clip.slug}-web.mp4`);
  const webpOut = path.join(CLIPS_OUT_DIR, `${clip.slug}.webp`);
  const posterOut = path.join(CLIPS_OUT_DIR, `${clip.slug}.jpg`);

  encodeGifDownload(srcPath, gifOut);
  encodeWebClip(srcPath, webOut);
  encodeWebpFallback(srcPath, webpOut);
  const posterSec = Math.max(0.05, Math.min(srcInfo.duration - 0.05, srcInfo.duration * clip.posterFrac));
  extractPoster(srcPath, posterOut, WEB_CLIP_WIDTH, posterSec);

  const gifInfo = probe(gifOut);
  const webInfo = probe(webOut);
  const metaText = `GIF, ${gifInfo.width}x${gifInfo.height}, ${formatSize(gifInfo.size)}`;
  metaUpdates[clip.slug] = metaText;

  report.push({
    id: clip.slug,
    source: path.basename(srcPath),
    duration: `${srcInfo.duration.toFixed(3)}s -> gif ${gifInfo.duration.toFixed(3)}s`,
    download: `${formatSize(gifInfo.size)} (${gifInfo.width}x${gifInfo.height} GIF)`,
    web: `${formatSize(webInfo.size)} (${webInfo.width}x${webInfo.height})`,
    webp: formatSize(fs.statSync(webpOut).size),
    poster: formatSize(fs.statSync(posterOut).size),
  });
  return metaText;
}

function updateHtml(metaMap, screenshotResLabel) {
  if (!fs.existsSync(PRESS_HTML)) return;
  let html = fs.readFileSync(PRESS_HTML, 'utf8');
  let changed = 0;

  for (const [id, text] of Object.entries(metaMap)) {
    const pattern = new RegExp(
      `(<span\\s+class="media-meta"\\s+data-media-meta="${id}">)([^<]*)(<\\/span>)`,
      'g'
    );
    const next = html.replace(pattern, `$1${text}$3`);
    if (next !== html) {
      html = next;
      changed += 1;
    }
  }

  if (screenshotResLabel) {
    const subPattern = /(<div\s+class="sec-sub"\s+data-media-sub="screenshots">)([^<]*)(<\/div>)/;
    const next = html.replace(
      subPattern,
      `$1In-game captures from the current build (${screenshotResLabel} PNG). Click any image to view full size or download directly.$3`
    );
    if (next !== html) {
      html = next;
      changed += 1;
    }
  }

  if (changed > 0) {
    fs.writeFileSync(PRESS_HTML, html, 'utf8');
    console.log(`Updated ${changed} labels in public/press/index.html`);
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const metaUpdates = {};
  const report = [];
  let screenshotResLabel = null;

  if (opts.clipsDir) {
    fs.mkdirSync(CLIPS_OUT_DIR, { recursive: true });
    for (const clip of CLIPS) {
      const srcPath = path.join(opts.clipsDir, clip.source);
      if (!fs.existsSync(srcPath)) {
        throw new Error(`Missing source clip: ${srcPath}`);
      }
      processCombatClip(clip, srcPath, metaUpdates, report);
    }

    for (const extra of EXTRA_CLIPS) {
      const found = extra.sourceNames.map((n) => path.join(opts.clipsDir, n)).find((p) => fs.existsSync(p));
      if (found) {
        processCombatClip(extra, found, metaUpdates, report);
      }
    }
  }

  if (opts.drillRig) {
    if (!fs.existsSync(opts.drillRig)) throw new Error(`Missing clip file: ${opts.drillRig}`);
    fs.mkdirSync(CLIPS_OUT_DIR, { recursive: true });
    processCombatClip(EXTRA_CLIPS[0], opts.drillRig, metaUpdates, report);
  }

  if (opts.screenshotsDir || opts.refreshScreenshots) {
    fs.mkdirSync(SHOTS_OUT_DIR, { recursive: true });
    const resolutions = new Set();
    for (const shot of SCREENSHOTS) {
      const dstPng = path.join(SHOTS_OUT_DIR, shot.file);
      if (opts.screenshotsDir) {
        const candidates = shot.sourceNames || [shot.file];
        const srcPng = candidates.map((n) => path.join(opts.screenshotsDir, n)).find((p) => fs.existsSync(p));
        if (!srcPng) {
          throw new Error(`Missing screenshot file for ${shot.slug} in ${opts.screenshotsDir}`);
        }
        fs.copyFileSync(srcPng, dstPng);
      }
      if (!fs.existsSync(dstPng)) {
        throw new Error(`Missing screenshot file: ${dstPng}`);
      }
      const webJpg = path.join(SHOTS_OUT_DIR, `${shot.slug}-web.jpg`);
      encodeWebScreenshot(dstPng, webJpg);
      const pngInfo = probe(dstPng);
      const jpgInfo = probe(webJpg);
      const resText = `${pngInfo.width}x${pngInfo.height}`;
      resolutions.add(resText);
      metaUpdates[`shot-${shot.slug}`] = `PNG, ${resText}, ${formatSize(pngInfo.size)}`;

      report.push({
        id: `shot-${shot.slug}`,
        source: shot.file,
        duration: 'still',
        download: `${formatSize(pngInfo.size)} (${resText})`,
        web: `${formatSize(jpgInfo.size)} (${jpgInfo.width}x${jpgInfo.height})`,
        webp: 'n/a',
        poster: 'n/a',
      });
    }
    if (resolutions.size === 1) {
      screenshotResLabel = [...resolutions][0];
    }
  }

  if (!opts.skipHtml) {
    updateHtml(metaUpdates, screenshotResLabel);
  }

  console.table(report);
}

main();
