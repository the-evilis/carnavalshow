# Генерация кадров для Shorts

`generate-frames.js` читает `skeleton-shorts-prompts.md`, находит IMG-промпты и для
каждого вызывает Replicate (FLUX с картинкой-референсом `reference.png`).
Результат: `frames/{сценарий}/{кадр}.png` + `frames/manifest.json` со списком кадров.

Зависимостей нет — нужен только Node.js 18+.

---

## Вариант А. С телефона, без компьютера (GitHub Actions)

Разовая настройка (3 шага, всё делается в браузере/приложении GitHub):

1. **Секрет с ключом.** Репозиторий → `Settings` → `Secrets and variables` → `Actions` →
   `New repository secret`. Имя: `REPLICATE_API_TOKEN`, значение: ключ с
   https://replicate.com/account/api-tokens
2. **Референс.** Загрузи `reference.png` в корень репозитория
   (`Add file` → `Upload files`).
3. **Промпты.** Отредактируй `skeleton-shorts-prompts.md` прямо на GitHub (карандаш).

Запуск: вкладка `Actions` → воркфлоу **Генерация кадров** → кнопка `Run workflow`.
Там же можно задать сценарий, лимит кадров, модель и формат.

Готовые кадры попадут:
- в репозиторий, в папку `frames/` (можно смотреть прямо с телефона);
- и в артефакт `frames` у запуска — можно скачать архивом.

Уже сгенерированные кадры пропускаются, так что запуск можно повторять
и добирать новые кадры по частям. Галочка `force` — перегенерировать всё заново.

---

## Вариант Б. С компьютера

```bash
cp .env.example .env          # и вписать REPLICATE_API_TOKEN
node generate-frames.js --dry-run   # посмотреть, что распарсилось
node generate-frames.js             # генерация
```

Флаги:

| Флаг | Что делает | По умолчанию |
|---|---|---|
| `--file <path>` | файл с промптами | `skeleton-shorts-prompts.md` |
| `--out <dir>` | папка с кадрами | `frames` |
| `--ref <path>` | картинка-референс | `reference.png` |
| `--no-ref` | без референса, обычный text-to-image | — |
| `--model <slug>` | модель Replicate | `black-forest-labs/flux-kontext-pro` |
| `--aspect <ratio>` | соотношение сторон | `9:16` |
| `--delay <ms>` | пауза между запросами | `4000` |
| `--retries <n>` | попыток на кадр | `4` |
| `--only <текст>` | только сценарии с этим текстом в названии | — |
| `--limit <n>` | не больше N кадров за запуск | — |
| `--force` | перегенерировать существующие | — |
| `--dry-run` | только разбор промптов, без API | — |

Те же значения можно задать в `.env` (см. `.env.example`).

---

## Формат `skeleton-shorts-prompts.md`

```markdown
## Сценарий 1. День рождения
IMG-1: bright festive children's birthday party, animator in carnival costume
IMG-2: close-up of a laughing girl in a party hat, golden bokeh

## Сценарий 2. Шоу-программа
IMG-1: bubble show on stage, giant soap bubbles, dramatic lighting
```

- `##` (или `#`, `###`) — название сценария → папка в `frames/`.
- Строка, начинающаяся с `IMG`, — кадр → файл `img-01.png`, `img-02.png`, …
  Понимаются варианты `IMG-1:`, `**IMG 02** —`, `- [IMG_3]`, `1) IMG4 -`.
- Промпт может занимать несколько строк — он собирается до пустой строки.
- Строки вида `VO:`, `ТЕКСТ:`, `SFX:` в промпт не попадают.

## Надёжность

- Пауза между запросами (`--delay`, по умолчанию 4 с).
- Ретраи с экспоненциальной паузой (2с → 4с → 8с…) на сетевых ошибках,
  `429` и `5xx`; заголовок `Retry-After` учитывается.
- Ошибка на одном кадре не останавливает остальные — она попадает в
  `frames/manifest.json` со статусом `failed`, а код выхода будет `1`.
- Уже существующие файлы пропускаются, поэтому прерванный запуск можно продолжить.
