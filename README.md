# English Reader (Offline PWA)

Офлайн-читалка английских текстов с независимым словарём, режимами «Слово / Предложение», статусами «Учу+ / Знаю» и карточками SM-2. Без ИИ, без API, без бэкенда — чистый HTML + CSS + Vanilla JS + IndexedDB.

## Быстрый запуск локально

```bash
python3 -m http.server 8000
```

Открой `http://localhost:8000`.

## Деплой на GitHub Pages (бесплатно, работает с iPhone при выключенном ноуте)

1. Создай репозиторий на GitHub и запушь содержимое папки `english-reader`.
2. **Settings → Pages → Build and deployment → Source: Deploy from a branch → Branch: `main` / `/ (root)` → Save**.
3. Открой `https://<твой-ник>.github.io/<имя-репозитория>/` в **Safari** на iPhone → **Поделиться → На экран «Домой»**.

## Формат файлов для генерации в любом ИИ-чате

### Текст (`story.json`)
```json
{
  "title": "Chapter 1",
  "sentences": [
    { "en": "First sentence.", "ru": "Первое предложение.", "para": 0 },
    { "en": "Second sentence.", "ru": "Второе предложение.", "para": 0 },
    { "en": "New paragraph.", "ru": "Новый абзац.", "para": 1 }
  ]
}
```

### Словарь (`dict.json`)
```json
[
  {
    "word": "take",
    "forms": ["takes", "took", "taken", "taking"],
    "transcription": "/teɪk/",
    "translation": "брать, принимать",
    "examples": [
      { "en": "Take your time.", "ru": "Не торопись." }
    ]
  }
]
```

### Словарь (`dict.xml`)
```xml
<dictionary>
  <entry>
    <word>take</word>
    <forms>takes, took, taken, taking</forms>
    <transcription>/teɪk/</transcription>
    <translation>брать, принимать</translation>
    <example en="Take your time." ru="Не торопись." />
  </entry>
</dictionary>
```
