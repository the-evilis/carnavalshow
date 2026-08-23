#!/usr/bin/env node
/**
 * generate-frames.js
 *
 * Читает skeleton-shorts-prompts.md, вытаскивает IMG-промпты, для каждого
 * вызывает Replicate API (модель FLUX с картинкой-референсом reference.png)
 * и складывает результат в frames/{сценарий}/{кадр}.png
 *
 * Зависимостей нет — только Node.js 18+ (нужен встроенный fetch).
 *
 * Запуск:
 *   node generate-frames.js
 *   node generate-frames.js --dry-run
 *   node generate-frames.js --only "Сценарий 1" --limit 3
 *   node generate-frames.js --force --delay 5000 --retries 5
 */

'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

// ---------------------------------------------------------------------------
// .env
// ---------------------------------------------------------------------------

/** Мини-dotenv: читает .env без внешних пакетов. Уже заданные переменные окружения приоритетнее. */
function loadEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim().replace(/^export\s+/, '');
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { args._.push(a); continue; }
    const eq = a.indexOf('=');
    if (eq !== -1) {
      args[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { args[key] = next; i++; }
      else { args[key] = true; }
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

if (args.help || args.h) {
  console.log(`
generate-frames.js — генерация кадров через Replicate (FLUX + референс)

  --file <path>      файл с промптами        (по умолчанию skeleton-shorts-prompts.md)
  --out <dir>        куда складывать кадры   (по умолчанию frames)
  --ref <path>       картинка-референс       (по умолчанию reference.png)
  --no-ref           генерировать без референса (обычный text-to-image)
  --model <slug>     модель Replicate        (по умолчанию black-forest-labs/flux-kontext-pro)
  --aspect <ratio>   соотношение сторон      (по умолчанию 9:16)
  --delay <ms>       пауза между запросами   (по умолчанию 4000)
  --retries <n>      попыток на кадр         (по умолчанию 4)
  --only <текст>     только сценарии, где встречается этот текст
  --limit <n>        сгенерировать не больше N кадров за запуск
  --force            перегенерировать даже если файл уже есть
  --dry-run          только распарсить промпты, без вызовов API
`.trim());
  process.exit(0);
}

const ROOT = process.cwd();
loadEnv(path.join(ROOT, '.env'));

const CONFIG = {
  promptsFile: path.resolve(ROOT, args.file || process.env.PROMPTS_FILE || 'skeleton-shorts-prompts.md'),
  outDir: path.resolve(ROOT, args.out || process.env.FRAMES_DIR || 'frames'),
  referenceFile: path.resolve(ROOT, args.ref || process.env.REFERENCE_IMAGE || 'reference.png'),
  useReference: !args['no-ref'],
  model: args.model || process.env.REPLICATE_MODEL || 'black-forest-labs/flux-kontext-pro',
  aspectRatio: args.aspect || process.env.ASPECT_RATIO || '9:16',
  delayMs: Number(args.delay || process.env.DELAY_MS || 4000),
  retries: Number(args.retries || process.env.RETRIES || 4),
  only: typeof args.only === 'string' ? args.only.toLowerCase() : null,
  limit: args.limit ? Number(args.limit) : Infinity,
  force: Boolean(args.force),
  dryRun: Boolean(args['dry-run'] || args.dryRun),
  token: process.env.REPLICATE_API_TOKEN || '',
  pollTimeoutMs: Number(process.env.POLL_TIMEOUT_MS || 5 * 60 * 1000),
  apiBase: (process.env.REPLICATE_API_BASE || 'https://api.replicate.com').replace(/\/+$/, ''),
};

// ---------------------------------------------------------------------------
// Утилиты
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TRANSLIT = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i',
  й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't',
  у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '',
  э: 'e', ю: 'yu', я: 'ya',
};

/** Кириллица + пробелы -> безопасное имя папки/файла. */
function slugify(input, fallback = 'item') {
  const slug = String(input)
    .toLowerCase()
    .split('')
    .map((ch) => (TRANSLIT[ch] !== undefined ? TRANSLIT[ch] : ch))
    .join('')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || fallback;
}

function log(...parts) {
  console.log(...parts);
}

// ---------------------------------------------------------------------------
// Парсер промптов
// ---------------------------------------------------------------------------

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;
// Строка кадра: "IMG-1:", "**IMG 02** —", "- [IMG_3] ...", "1) IMG4 - ..."
const IMG_RE = /^\s*(?:[-*+]|\d+[.)])?\s*[[*_`"'«]*\s*IMG[\s._#-]*([A-Za-z0-9]+)?\s*[\]*_`"'»]*\s*[:：.\-—–)]*\s*(.*)$/i;
// Другие подписанные строки сценария (VO:, ТЕКСТ:, SFX:, Хронометраж: ...) — не часть промпта.
const LABEL_RE = /^\s*(?:[-*+]|\d+[.)])?\s*[[*_`]*\s*[A-Za-zА-Яа-яЁё][A-Za-zА-Яа-яЁё /]{1,20}[\]*_`]*\s*[:：]/;

function parsePrompts(markdown) {
  const lines = markdown.split(/\r?\n/);
  const frames = [];
  let scene = 'Общие';
  let sceneCounter = new Map();
  let current = null;
  let inCodeFence = false;

  const flush = () => {
    if (!current) return;
    const prompt = current.promptLines.join(' ').replace(/\s+/g, ' ').trim()
      .replace(/^[«"'`*_]+|[»"'`*_]+$/g, '')
      .trim();
    if (prompt) {
      const n = (sceneCounter.get(current.scene) || 0) + 1;
      sceneCounter.set(current.scene, n);
      const rawId = current.id ? String(current.id) : String(n);
      const id = /^\d+$/.test(rawId) ? rawId.padStart(2, '0') : slugify(rawId, String(n));
      frames.push({
        scene: current.scene,
        sceneSlug: slugify(current.scene, 'scene'),
        id,
        name: `img-${id}`,
        prompt,
        line: current.line,
      });
    }
    current = null;
  };

  lines.forEach((line, index) => {
    if (/^\s*```/.test(line)) { inCodeFence = !inCodeFence; return; }
    if (inCodeFence) { if (current) current.promptLines.push(line.trim()); return; }

    const heading = line.match(HEADING_RE);
    if (heading) {
      flush();
      scene = heading[2].replace(/[*_`#]/g, '').trim() || scene;
      return;
    }

    if (/^\s*(-{3,}|_{3,}|\*{3,})\s*$/.test(line)) { flush(); return; }
    if (!line.trim()) { flush(); return; }

    const img = line.match(IMG_RE);
    if (img && /IMG/i.test(line.slice(0, 24))) {
      flush();
      current = { scene, id: img[1] || null, promptLines: [], line: index + 1 };
      if (img[2] && img[2].trim()) current.promptLines.push(img[2].trim());
      return;
    }

    if (current) {
      // продолжение многострочного промпта, но не соседняя подписанная строка
      if (LABEL_RE.test(line)) { flush(); return; }
      current.promptLines.push(line.trim());
    }
  });

  flush();
  return frames;
}

// ---------------------------------------------------------------------------
// Replicate
// ---------------------------------------------------------------------------

class RetryableError extends Error {
  constructor(message, retryAfterMs) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

function referenceDataUri(filePath) {
  const buf = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
    : ext === '.webp' ? 'image/webp'
    : 'image/png';
  return `data:${mime};base64,${buf.toString('base64')}`;
}

async function replicateFetch(url, options, attemptLabel) {
  let res;
  try {
    res = await fetch(url, options);
  } catch (err) {
    throw new RetryableError(`сеть: ${err.message}`);
  }

  if (res.status === 429 || res.status >= 500) {
    const retryAfter = Number(res.headers.get('retry-after'));
    const body = await res.text().catch(() => '');
    throw new RetryableError(
      `${attemptLabel}: HTTP ${res.status} ${body.slice(0, 200)}`,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined,
    );
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${attemptLabel}: HTTP ${res.status} ${body.slice(0, 400)}`);
  }

  return res;
}

/** Создаёт предсказание и дожидается результата. Возвращает URL картинки. */
async function runPrediction(prompt, referenceUri) {
  const input = {
    prompt,
    output_format: 'png',
    aspect_ratio: CONFIG.aspectRatio,
  };
  if (referenceUri) {
    // flux-kontext ждёт input_image; у некоторых flux-моделей поле называется image
    input.input_image = referenceUri;
  }

  const headers = {
    Authorization: `Bearer ${CONFIG.token}`,
    'Content-Type': 'application/json',
    Prefer: 'wait',
  };

  // "owner/name:version" -> /v1/predictions, "owner/name" -> /v1/models/.../predictions
  const hasVersion = CONFIG.model.includes(':');
  const url = hasVersion
    ? `${CONFIG.apiBase}/v1/predictions`
    : `${CONFIG.apiBase}/v1/models/${CONFIG.model}/predictions`;
  const body = hasVersion
    ? { version: CONFIG.model.split(':')[1], input }
    : { input };

  const res = await replicateFetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  }, 'создание предсказания');

  let prediction = await res.json();

  const deadline = Date.now() + CONFIG.pollTimeoutMs;
  while (['starting', 'processing'].includes(prediction.status)) {
    if (Date.now() > deadline) {
      throw new RetryableError(`таймаут ожидания предсказания ${prediction.id}`);
    }
    await sleep(2000);
    const getUrl = (prediction.urls && prediction.urls.get)
      || `${CONFIG.apiBase}/v1/predictions/${prediction.id}`;
    const poll = await replicateFetch(getUrl, {
      headers: { Authorization: `Bearer ${CONFIG.token}` },
    }, 'опрос предсказания');
    prediction = await poll.json();
  }

  if (prediction.status !== 'succeeded') {
    throw new Error(`предсказание ${prediction.status}: ${prediction.error || 'без деталей'}`);
  }

  const output = prediction.output;
  const imageUrl = Array.isArray(output) ? output[0] : output;
  if (typeof imageUrl !== 'string' || !imageUrl.startsWith('http')) {
    throw new Error(`неожиданный ответ модели: ${JSON.stringify(output).slice(0, 200)}`);
  }
  return imageUrl;
}

async function downloadTo(url, destPath) {
  const res = await replicateFetch(url, {}, 'скачивание картинки');
  const buf = Buffer.from(await res.arrayBuffer());
  await fsp.writeFile(destPath, buf);
  return buf.length;
}

/** Полный цикл для одного кадра с ретраями и экспоненциальной паузой. */
async function generateFrame(frame, referenceUri, destPath) {
  let lastError;
  for (let attempt = 1; attempt <= CONFIG.retries; attempt++) {
    try {
      const imageUrl = await runPrediction(frame.prompt, referenceUri);
      const bytes = await downloadTo(imageUrl, destPath);
      return { bytes, attempts: attempt };
    } catch (err) {
      lastError = err;
      const retryable = err instanceof RetryableError;
      if (!retryable || attempt === CONFIG.retries) break;
      const backoff = err.retryAfterMs || Math.min(60000, 2000 * 2 ** (attempt - 1));
      log(`      ⚠️  попытка ${attempt}/${CONFIG.retries} не удалась: ${err.message}`);
      log(`      ⏳ повтор через ${Math.round(backoff / 1000)} с`);
      await sleep(backoff);
    }
  }
  throw lastError;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  if (!fs.existsSync(CONFIG.promptsFile)) {
    console.error(`❌ Не найден файл промптов: ${path.relative(ROOT, CONFIG.promptsFile)}`);
    process.exit(1);
  }

  const markdown = await fsp.readFile(CONFIG.promptsFile, 'utf8');
  let frames = parsePrompts(markdown);

  if (CONFIG.only) {
    frames = frames.filter((f) => f.scene.toLowerCase().includes(CONFIG.only));
  }

  if (!frames.length) {
    console.error('❌ IMG-промпты не найдены. Ожидаемый формат строки: "IMG-1: описание кадра"');
    process.exit(1);
  }

  const scenes = [...new Set(frames.map((f) => f.scene))];
  log(`📄 ${path.relative(ROOT, CONFIG.promptsFile)}: ${frames.length} кадров в ${scenes.length} сценариях`);
  log(`🎬 модель: ${CONFIG.model} · формат: ${CONFIG.aspectRatio} · пауза: ${CONFIG.delayMs} мс · ретраев: ${CONFIG.retries}`);

  if (CONFIG.dryRun) {
    for (const scene of scenes) {
      log(`\n## ${scene}  ->  ${CONFIG.outDir === ROOT ? '' : path.relative(ROOT, CONFIG.outDir)}/${slugify(scene, 'scene')}/`);
      for (const f of frames.filter((x) => x.scene === scene)) {
        log(`  ${f.name}.png  ←  ${f.prompt.slice(0, 120)}${f.prompt.length > 120 ? '…' : ''}`);
      }
    }
    log(`\n✅ dry-run: запросы к API не отправлялись`);
    return;
  }

  if (!CONFIG.token) {
    console.error('❌ Нет REPLICATE_API_TOKEN. Положи его в .env:  REPLICATE_API_TOKEN=r8_...');
    process.exit(1);
  }

  let referenceUri = null;
  if (CONFIG.useReference) {
    if (!fs.existsSync(CONFIG.referenceFile)) {
      console.error(`❌ Не найден референс: ${path.relative(ROOT, CONFIG.referenceFile)} (или запусти с --no-ref)`);
      process.exit(1);
    }
    referenceUri = referenceDataUri(CONFIG.referenceFile);
    log(`🖼  референс: ${path.relative(ROOT, CONFIG.referenceFile)}`);
  } else {
    log('🖼  референс отключён (--no-ref)');
  }

  const results = [];
  let done = 0;
  let skipped = 0;
  let failed = 0;
  let generated = 0;

  for (const frame of frames) {
    if (generated >= CONFIG.limit) {
      log(`\n⏹  достигнут лимит --limit ${CONFIG.limit}`);
      break;
    }

    const sceneDir = path.join(CONFIG.outDir, frame.sceneSlug);
    const destPath = path.join(sceneDir, `${frame.name}.png`);
    const rel = path.relative(ROOT, destPath);
    done++;

    if (!CONFIG.force && fs.existsSync(destPath)) {
      log(`\n[${done}/${frames.length}] ${rel}\n      ⏭  уже есть, пропускаю (--force чтобы перегенерировать)`);
      skipped++;
      results.push({ ...frame, file: rel, status: 'skipped' });
      continue;
    }

    await fsp.mkdir(sceneDir, { recursive: true });
    log(`\n[${done}/${frames.length}] ${frame.scene} · ${frame.name}`);
    log(`      «${frame.prompt.slice(0, 140)}${frame.prompt.length > 140 ? '…' : ''}»`);

    if (generated > 0) await sleep(CONFIG.delayMs);

    try {
      const { bytes, attempts } = await generateFrame(frame, referenceUri, destPath);
      generated++;
      log(`      ✅ ${rel} (${Math.round(bytes / 1024)} КБ, попыток: ${attempts})`);
      results.push({ ...frame, file: rel, status: 'ok' });
    } catch (err) {
      failed++;
      console.error(`      ❌ не удалось: ${err.message}`);
      results.push({ ...frame, file: rel, status: 'failed', error: err.message });
    }
  }

  await fsp.mkdir(CONFIG.outDir, { recursive: true });
  await fsp.writeFile(
    path.join(CONFIG.outDir, 'manifest.json'),
    JSON.stringify({
      generatedAt: new Date().toISOString(),
      model: CONFIG.model,
      aspectRatio: CONFIG.aspectRatio,
      source: path.relative(ROOT, CONFIG.promptsFile),
      frames: results,
    }, null, 2) + '\n',
    'utf8',
  );

  log(`\n———`);
  log(`✅ создано: ${generated}   ⏭ пропущено: ${skipped}   ❌ ошибок: ${failed}`);
  log(`📂 ${path.relative(ROOT, CONFIG.outDir)}/  ·  список кадров: ${path.relative(ROOT, CONFIG.outDir)}/manifest.json`);

  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`\n💥 ${err.stack || err.message}`);
  process.exit(1);
});
