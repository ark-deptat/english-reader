import {
  openDB, getAll, putOne, deleteOne,
  normalizeEntry, bulkUpsertDictionary,
  exportFullBackup, importFullBackup
} from './db.js';

const BASE_DICT_VERSION = '2';

const DEMO_TEXT = {
  id: 'demo-start',
  title: 'Start Here (Demo)',
  createdAt: Date.now(),
  sentences: [
    {
      en: 'Building real projects works better than endless planning.',
      ru: 'Создание реальных проектов работает лучше, чем бесконечное планирование.',
      para: 0
    },
    {
      en: 'Yesterday I went outside, ran three kilometers, and kept my focus sharp.',
      ru: 'Вчера я вышел на улицу, пробежал три километра и сохранил ясность ума.',
      para: 0
    },
    {
      en: 'Small daily habits build strong skills over time.',
      ru: 'Маленькие ежедневные привычки со временем формируют сильные навыки.',
      para: 1
    },
    {
      en: 'Tap any word to see its meaning, or switch the mode to read the full translation.',
      ru: 'Нажми на любое слово, чтобы увидеть его значение, или переключи режим для полного перевода.',
      para: 1
    }
  ]
};

const state = {
  tab: 'reader',
  mode: 'word', // 'word' | 'sentence'
  texts: [],
  currentTextId: localStorage.getItem('er_last_text') || null,
  dictMap: new Map(),     // baseWord -> entry
  formToBase: new Map(),  // inflectedForm -> baseWord
  progressMap: new Map(), // baseWord -> progress record
  activeSentence: null,   // контекст предложения, пока открыта шторка
  dictFilter: 'all',
  dictQuery: '',
  cardSession: {
    queue: [],
    revealed: false,
    practiceAll: false
  }
};

// --- УТИЛИТЫ ---

function esc(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripBom(str = '') {
  return String(str).replace(/^\uFEFF/, '').trim();
}

let toastTimer = null;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
}

// ВАЖНО: вызывать строго синхронно в обработчике клика (требование Safari iOS)
function speak(text) {
  if (!('speechSynthesis' in window) || !text) {
    toast('Озвучка не поддерживается браузером');
    return;
  }
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'en-US';
  u.rate = 0.95;
  const voices = window.speechSynthesis.getVoices();
  const enVoice =
    voices.find((v) => v.lang === 'en-US') ||
    voices.find((v) => v.lang.startsWith('en'));
  if (enVoice) u.voice = enVoice;
  window.speechSynthesis.speak(u);
}

function cleanWord(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/^[^a-z]+|[^a-z]+$/g, '')
    .replace(/'s$/, '');
}

function resolveWord(raw) {
  const token = cleanWord(raw);
  if (!token) return { base: '', entry: null };

  if (state.dictMap.has(token)) {
    return { base: token, entry: state.dictMap.get(token) };
  }
  if (state.formToBase.has(token)) {
    const base = state.formToBase.get(token);
    return { base, entry: state.dictMap.get(base) || null };
  }

  // Запасной разбор регулярных окончаний
  const candidates = [];
  if (token.endsWith('ies') && token.length > 4) candidates.push(token.slice(0, -3) + 'y');
  if (token.endsWith('es') && token.length > 3) candidates.push(token.slice(0, -2));
  if (token.endsWith('s') && !token.endsWith('ss') && token.length > 2) candidates.push(token.slice(0, -1));
  if (token.endsWith('ied') && token.length > 4) candidates.push(token.slice(0, -3) + 'y');
  if (token.endsWith('ed') && token.length > 3) {
    const stem = token.slice(0, -2);
    candidates.push(stem, stem + 'e');
    if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) {
      candidates.push(stem.slice(0, -1));
    }
  }
  if (token.endsWith('ing') && token.length > 4) {
    const stem = token.slice(0, -3);
    candidates.push(stem, stem + 'e');
    if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) {
      candidates.push(stem.slice(0, -1));
    }
  }

  for (const c of candidates) {
    if (state.dictMap.has(c)) return { base: c, entry: state.dictMap.get(c) };
    if (state.formToBase.has(c)) {
      const base = state.formToBase.get(c);
      return { base, entry: state.dictMap.get(base) || null };
    }
  }

  return { base: token, entry: null };
}

// --- ЗАГРУЗКА ДАННЫХ В ПАМЯТЬ ---

async function reloadMemory() {
  const [texts, dict, progress] = await Promise.all([
    getAll('texts'),
    getAll('dictionary'),
    getAll('progress')
  ]);

  state.texts = texts.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  state.dictMap.clear();
  state.formToBase.clear();
  for (const entry of dict) {
    state.dictMap.set(entry.word, entry);
    if (Array.isArray(entry.forms)) {
      for (const f of entry.forms) state.formToBase.set(f, entry.word);
    }
  }

  state.progressMap.clear();
  for (const p of progress) state.progressMap.set(p.word, p);

  if (!state.texts.find((t) => t.id === state.currentTextId)) {
    state.currentTextId = state.texts[0]?.id || null;
  }

  updateDueBadge();
}

async function seedIfNeeded() {
  const [dict, texts] = await Promise.all([getAll('dictionary'), getAll('texts')]);
  const savedDictVer = localStorage.getItem('er_base_dict_v');
  if (dict.length === 0 || savedDictVer !== BASE_DICT_VERSION) {
    try {
      const res = await fetch('./data/base-dict.json');
      if (res.ok) {
        const starter = await res.json();
        await bulkUpsertDictionary(starter, { onlyMissing: dict.length > 0 });
        localStorage.setItem('er_base_dict_v', BASE_DICT_VERSION);
      }
    } catch (_) {}
  }
  if (texts.length === 0) {
    await putOne('texts', DEMO_TEXT);
  }
}

// --- SM-2 ---

function calcSM2(card, quality) {
  let reps = card.reps || 0;
  let interval = card.interval || 0;
  let ease = card.ease || 2.5;

  if (quality < 3) {
    reps = 0;
    interval = 0;
  } else {
    if (reps === 0) {
      interval = quality === 5 ? 4 : quality === 4 ? 2 : 1;
    } else if (reps === 1) {
      interval = quality === 5 ? 8 : quality === 4 ? 6 : 3;
    } else {
      const mult = quality === 5 ? 1.3 : quality === 3 ? 0.8 : 1;
      interval = Math.max(1, Math.round(interval * ease * mult));
    }
    reps += 1;
  }

  ease = Math.max(
    1.3,
    +(ease + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02))).toFixed(2)
  );

  const nextReview =
    interval === 0
      ? Date.now() + 10 * 60 * 1000
      : Date.now() + interval * 24 * 60 * 60 * 1000;

  return { ...card, reps, interval, ease, nextReview };
}

function previewInterval(card, quality) {
  const next = calcSM2(card, quality);
  if (next.interval === 0) return '10 мин';
  return `${next.interval} дн`;
}

function getDueCards() {
  const now = Date.now();
  return Array.from(state.progressMap.values())
    .filter((p) => p.status === 'learning' && (p.nextReview || 0) <= now)
    .sort((a, b) => (a.nextReview || 0) - (b.nextReview || 0));
}

function updateDueBadge() {
  const count = getDueCards().length;
  const badge = document.getElementById('due-badge');
  badge.textContent = count;
  badge.classList.toggle('hidden', count === 0);
}

// --- РЕНДЕР: ЧИТАЛКА ---

function getCurrentText() {
  return state.texts.find((t) => t.id === state.currentTextId) || null;
}

function renderReader() {
  const text = getCurrentText();
  const titleEl = document.getElementById('topbar-title');
  const metaEl = document.getElementById('reader-meta');
  const contentEl = document.getElementById('reader-content');

  if (!text) {
    titleEl.textContent = 'Читалка';
    metaEl.textContent = '';
    contentEl.innerHTML = '<p class="hint">Нет загруженных текстов. Открой вкладку «Тексты» и добавь свой.</p>';
    return;
  }

  if (state.tab === 'reader') titleEl.textContent = text.title;
  metaEl.textContent = `${text.sentences.length} предл. • Перевод скрыт, нажми на ${state.mode === 'word' ? 'слово' : 'предложение'}`;

  // Группируем предложения по абзацам (поле para)
  const paragraphs = [];
  let currentParaKey = null;
  text.sentences.forEach((s, sIdx) => {
    const pKey = s.para ?? 0;
    if (paragraphs.length === 0 || pKey !== currentParaKey) {
      paragraphs.push([]);
      currentParaKey = pKey;
    }
    const parts = String(s.en || '').split(/([A-Za-z]+(?:['’-][A-Za-z]+)*)/g);
    const inner = parts
      .map((part) => {
        if (!/^[A-Za-z]/.test(part)) return esc(part);
        const { base } = resolveWord(part);
        const prog = state.progressMap.get(base);
        const cls = prog ? (prog.status === 'learning' ? 'w w-learning' : 'w w-known') : 'w';
        return `<span class="${cls}" data-s="${sIdx}" data-w="${esc(part)}">${esc(part)}</span>`;
      })
      .join('');
    paragraphs[paragraphs.length - 1].push(`<span class="sentence" data-s="${sIdx}">${inner}</span>`);
  });

  contentEl.innerHTML = paragraphs
    .map((sents) => `<p class="reader-para">${sents.join(' ')}</p>`)
    .join('');
}

function clearActiveHighlights() {
  document.querySelectorAll('.w.active, .sentence.active').forEach((el) => el.classList.remove('active'));
}

// --- ШТОРКА ---

function openSheet(html) {
  document.getElementById('sheet-body').innerHTML = html;
  document.getElementById('sheet-backdrop').classList.remove('hidden');
  document.getElementById('sheet').classList.remove('hidden');
}

function closeSheet() {
  document.getElementById('sheet-backdrop').classList.add('hidden');
  document.getElementById('sheet').classList.add('hidden');
  state.activeSentence = null;
  clearActiveHighlights();
}

function showSentenceSheet(sentence) {
  const ruHtml = sentence.ru
    ? `<div class="sheet-trans">${esc(sentence.ru)}</div>`
    : `<p class="hint">В этом файле нет русского перевода для данного предложения.</p>`;

  openSheet(`
    <div class="sheet-head">
      <div style="font-size:18px;line-height:1.45;font-weight:600">${esc(sentence.en)}</div>
      <button type="button" class="btn btn-sm" data-speak="${esc(sentence.en)}">🔊</button>
    </div>
    ${ruHtml}
  `);
}

function showWordSheet(rawWord, sentence = null) {
  if (sentence) state.activeSentence = sentence;
  const ctxSentence = sentence || state.activeSentence;

  const { base, entry } = resolveWord(rawWord);
  if (!base) return;
  const prog = state.progressMap.get(base);
  const status = prog?.status || null;

  if (!entry) {
    openSheet(`
      <div class="sheet-head">
        <div>
          <div class="sheet-word">${esc(base)}</div>
          <div class="sheet-tr">Слова пока нет в словаре</div>
        </div>
        <button type="button" class="btn btn-sm" data-speak="${esc(base)}">🔊</button>
      </div>
      ${renderWordFormHTML({ word: base, forms: [], transcription: '', translation: '', examples: [] }, ctxSentence, '')}
    `);
    return;
  }

  const formsLine = entry.forms.length ? `<div class="sheet-tr">Формы: ${esc(entry.forms.join(', '))}</div>` : '';
  const examplesHtml = entry.examples
    .map(
      (ex) => `
      <div class="example-box">
        <div style="display:flex;justify-content:space-between;gap:8px;align-items:flex-start">
          <span>${esc(ex.en)}</span>
          <button type="button" class="btn btn-sm" data-speak="${esc(ex.en)}">🔊</button>
        </div>
        ${ex.ru ? `<div class="example-ru">${esc(ex.ru)}</div>` : ''}
      </div>`
    )
    .join('');

  const ctxEn = ctxSentence ? ctxSentence.en : prog?.contextEn || '';
  const ctxRu = ctxSentence ? ctxSentence.ru : prog?.contextRu || '';

  openSheet(`
    <div class="sheet-head">
      <div>
        <div class="sheet-word">${esc(entry.word)}</div>
        ${entry.transcription ? `<div class="sheet-tr">${esc(entry.transcription)}</div>` : ''}
        ${formsLine}
      </div>
      <button type="button" class="btn btn-sm" data-speak="${esc(entry.word)}">🔊</button>
    </div>
    <div class="sheet-trans">${esc(entry.translation || 'Без перевода')}</div>
    <div class="sheet-actions">
      <button type="button" class="btn btn-sm ${status === 'learning' ? 'btn-yellow' : ''}"
        data-set-status="learning" data-word="${esc(entry.word)}"
        data-ctx-en="${esc(ctxEn)}" data-ctx-ru="${esc(ctxRu)}">
        ${status === 'learning' ? '✓ Учу+' : 'Учу+'}
      </button>
      <button type="button" class="btn btn-sm ${status === 'known' ? 'btn-green' : ''}"
        data-set-status="known" data-word="${esc(entry.word)}"
        data-ctx-en="${esc(ctxEn)}" data-ctx-ru="${esc(ctxRu)}">
        ${status === 'known' ? '✓ Знаю' : 'Знаю'}
      </button>
      ${status ? `<button type="button" class="btn btn-sm" data-set-status="clear" data-word="${esc(entry.word)}">Сбросить</button>` : ''}
      <button type="button" class="btn btn-sm" data-edit-word="${esc(entry.word)}">Править</button>
    </div>
    ${examplesHtml}
  `);
}

function renderWordFormHTML(entry, sentence = null, origWord = '') {
  const examplesLines = entry.examples.length
    ? entry.examples.map((ex) => (ex.ru ? `${ex.en} | ${ex.ru}` : ex.en)).join('\n')
    : sentence?.en
    ? (sentence.ru ? `${sentence.en} | ${sentence.ru}` : sentence.en)
    : '';

  return `
    <form id="word-form" data-orig-word="${esc(origWord)}">
      <input class="input" name="word" value="${esc(entry.word)}" placeholder="Базовое слово (например: go)" required />
      <input class="input" name="forms" value="${esc(entry.forms.join(', '))}" placeholder="Формы через запятую (went, gone, going)" />
      <input class="input" name="transcription" value="${esc(entry.transcription)}" placeholder="Транскрипция (/ɡəʊ/)" />
      <input class="input" name="translation" value="${esc(entry.translation)}" placeholder="Перевод" required />
      <textarea class="textarea" name="examples" rows="3" placeholder="Примеры (по строке: EN | RU)">${esc(examplesLines)}</textarea>
      <div class="sheet-actions">
        <button type="submit" class="btn btn-primary full">Сохранить в словарь</button>
        ${origWord ? `<button type="button" class="btn btn-danger full" data-delete-word="${esc(origWord)}">Удалить слово из словаря</button>` : ''}
      </div>
    </form>
  `;
}

// --- РЕНДЕР: КАРТОЧКИ SM-2 ---

function startCardSession(practiceAll = false) {
  const due = getDueCards();
  const allLearning = Array.from(state.progressMap.values()).filter((p) => p.status === 'learning');
  state.cardSession = {
    queue: practiceAll ? [...allLearning] : [...due],
    revealed: false,
    practiceAll
  };
  renderCards();
}

function renderCards() {
  const root = document.getElementById('cards-root');
  const allLearning = Array.from(state.progressMap.values()).filter((p) => p.status === 'learning');
  const dueCount = getDueCards().length;

  if (state.cardSession.queue.length === 0) {
    root.innerHTML = `
      <div class="panel" style="text-align:center;padding:28px 16px">
        <h2>${dueCount === 0 ? 'На сегодня всё повторено' : 'Сессия завершена'}</h2>
        <p class="hint">Слов со статусом «Учу+»: ${allLearning.length}. К повторению сейчас: ${dueCount}.</p>
        ${
          allLearning.length > 0
            ? `<button id="cards-practice-all" type="button" class="btn btn-primary">Повторить все «Учу+» (${allLearning.length})</button>`
            : `<p class="hint">Нажми на незнакомое слово в тексте и отметь его кнопкой «Учу+».</p>`
        }
      </div>
    `;
    return;
  }

  const card = state.cardSession.queue[0];
  const entry = state.dictMap.get(card.word);
  const tr = entry?.transcription || '';
  const translation = entry?.translation || 'Нет перевода в словаре';
  const example = entry?.examples?.[0];

  const answerHtml = state.cardSession.revealed
    ? `
      <div class="flash-answer">
        <div class="sheet-trans" style="margin-top:0">${esc(translation)}</div>
        ${card.contextRu ? `<div class="hint" style="margin-bottom:8px">${esc(card.contextRu)}</div>` : ''}
        ${
          example
            ? `<div class="example-box">
                 <div>${esc(example.en)}</div>
                 ${example.ru ? `<div class="example-ru">${esc(example.ru)}</div>` : ''}
               </div>`
            : ''
        }
      </div>
    `
    : '';

  const controlsHtml = state.cardSession.revealed
    ? `
      <div class="sm2-grid">
        <button type="button" class="sm2-btn" data-rate="1" style="border-color:var(--red);color:var(--red)">Снова<small>${previewInterval(card, 1)}</small></button>
        <button type="button" class="sm2-btn" data-rate="3" style="border-color:var(--peach);color:var(--peach)">Трудно<small>${previewInterval(card, 3)}</small></button>
        <button type="button" class="sm2-btn" data-rate="4" style="border-color:var(--accent);color:var(--accent)">Хорошо<small>${previewInterval(card, 4)}</small></button>
        <button type="button" class="sm2-btn" data-rate="5" style="border-color:var(--green);color:var(--green)">Легко<small>${previewInterval(card, 5)}</small></button>
      </div>
      <button type="button" class="btn btn-sm" data-card-known="${esc(card.word)}">Уже знаю (убрать из карточек)</button>
    `
    : `<button id="card-reveal-btn" type="button" class="btn btn-primary full">Показать ответ</button>`;

  root.innerHTML = `
    <div class="card-stats">
      <span>Осталось: ${state.cardSession.queue.length}</span>
      <span>Всего «Учу+»: ${allLearning.length}</span>
    </div>
    <div class="flashcard">
      <div>
        <div class="flash-word">${esc(card.word)}</div>
        ${tr ? `<div class="sheet-tr">${esc(tr)}</div>` : ''}
        <div style="margin-top:10px">
          <button type="button" class="btn btn-sm" data-speak="${esc(card.word)}">🔊 Слово</button>
          ${card.contextEn ? `<button type="button" class="btn btn-sm" data-speak="${esc(card.contextEn)}">🔊 Контекст</button>` : ''}
        </div>
        ${card.contextEn ? `<div class="flash-context">${esc(card.contextEn)}</div>` : ''}
      </div>
      ${answerHtml}
    </div>
    ${controlsHtml}
  `;
}

// --- РЕНДЕР: ТЕКСТЫ ---

function renderTexts() {
  const list = document.getElementById('texts-list');
  if (state.texts.length === 0) {
    list.innerHTML = '<p class="hint">Список пуст.</p>';
    return;
  }
  list.innerHTML = state.texts
    .map(
      (t) => `
      <div class="list-item">
        <div class="list-item-main" data-open-text="${esc(t.id)}">
          <div class="list-item-title">
            ${esc(t.title)}
            ${t.id === state.currentTextId ? '<span class="pill pill-known">открыт</span>' : ''}
          </div>
          <div class="list-item-sub">${t.sentences.length} предложений</div>
        </div>
        <button type="button" class="btn btn-sm btn-danger" data-del-text="${esc(t.id)}">Удалить</button>
      </div>
    `
    )
    .join('');
}

// --- РЕНДЕР: СЛОВАРЬ ---

function renderDict() {
  const countEl = document.getElementById('dict-count');
  const listEl = document.getElementById('dict-list');
  const q = state.dictQuery.trim().toLowerCase();

  let items = Array.from(state.dictMap.values());
  countEl.textContent = items.length;

  if (state.dictFilter !== 'all') {
    items = items.filter((e) => state.progressMap.get(e.word)?.status === state.dictFilter);
  }
  if (q) {
    items = items.filter(
      (e) =>
        e.word.includes(q) ||
        e.translation.toLowerCase().includes(q) ||
        e.forms.some((f) => f.includes(q))
    );
  }

  items.sort((a, b) => a.word.localeCompare(b.word));
  const slice = items.slice(0, 150);

  if (slice.length === 0) {
    listEl.innerHTML = '<p class="hint">Ничего не найдено.</p>';
    return;
  }

  listEl.innerHTML =
    slice
      .map((e) => {
        const st = state.progressMap.get(e.word)?.status;
        const badge =
          st === 'learning'
            ? '<span class="pill pill-learning">Учу+</span>'
            : st === 'known'
            ? '<span class="pill pill-known">Знаю</span>'
            : '';
        return `
        <div class="list-item">
          <div class="list-item-main" data-open-word="${esc(e.word)}">
            <div class="list-item-title">${esc(e.word)} ${badge}</div>
            <div class="list-item-sub">${esc(e.translation)}</div>
          </div>
          <button type="button" class="btn btn-sm" data-speak="${esc(e.word)}">🔊</button>
        </div>
      `;
      })
      .join('') + (items.length > 150 ? `<p class="hint">Показаны первые 150 из ${items.length}. Используй поиск.</p>` : '');
}

// --- НАВИГАЦИЯ ---

function switchTab(tab) {
  state.tab = tab;
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  document.getElementById(`view-${tab}`).classList.add('active');
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));

  const modeSwitch = document.getElementById('mode-switch');
  const titleEl = document.getElementById('topbar-title');
  modeSwitch.classList.toggle('hidden', tab !== 'reader');

  if (tab === 'reader') {
    titleEl.textContent = getCurrentText()?.title || 'Читалка';
    renderReader();
  } else if (tab === 'cards') {
    titleEl.textContent = 'Карточки SM-2';
    startCardSession(false);
  } else if (tab === 'texts') {
    titleEl.textContent = 'Тексты';
    renderTexts();
  } else if (tab === 'dict') {
    titleEl.textContent = 'Словарь';
    renderDict();
  }
}

// --- ПАРСЕРЫ ТЕКСТА И СЛОВАРЯ (JSON / XML) ---

function parseManualText(raw) {
  const blocks = String(raw || '').split(/\r?\n\s*\r?\n/);
  const sentences = [];
  let paraIdx = 0;
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    for (const line of lines) {
      if (line.includes('|')) {
        const [en, ...rest] = line.split('|');
        if (en.trim()) sentences.push({ en: en.trim(), ru: rest.join('|').trim(), para: paraIdx });
      } else {
        const split = line.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [line];
        split.forEach((s) => {
          if (s.trim()) sentences.push({ en: s.trim(), ru: '', para: paraIdx });
        });
      }
    }
    paraIdx++;
  }
  return sentences;
}

function parseDictionaryFile(filename, rawText) {
  const clean = stripBom(rawText);
  if (filename.toLowerCase().endsWith('.xml') || clean.startsWith('<')) {
    const doc = new DOMParser().parseFromString(clean, 'application/xml');
    if (doc.querySelector('parsererror')) throw new Error('Invalid XML');
    const nodes = doc.querySelectorAll('entry, item, card');
    const list = [];
    nodes.forEach((node) => {
      const getText = (sel) => node.querySelector(sel)?.textContent?.trim() || '';
      const word = getText('word') || node.getAttribute('word') || '';
      if (!word) return;
      const formNodes = node.querySelectorAll('form');
      const forms = formNodes.length
        ? Array.from(formNodes).map((n) => n.textContent.trim()).filter(Boolean)
        : getText('forms').split(',').map((s) => s.trim()).filter(Boolean);
      const exNodes = node.querySelectorAll('example');
      const examples = Array.from(exNodes)
        .map((ex) => ({
          en: ex.getAttribute('en') || ex.querySelector('en')?.textContent?.trim() || ex.textContent.trim(),
          ru: ex.getAttribute('ru') || ex.querySelector('ru')?.textContent?.trim() || ''
        }))
        .filter((ex) => ex.en);
      list.push({
        word,
        forms,
        transcription: getText('transcription') || getText('ipa'),
        translation: getText('translation') || getText('tr') || getText('ru'),
        examples
      });
    });
    if (list.length === 0) throw new Error('Empty XML dictionary');
    return list;
  }

  const parsed = JSON.parse(clean);
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed.words)) return parsed.words;
  if (Array.isArray(parsed.dictionary)) return parsed.dictionary;

  // Поддержка формата объекта { "go": { ... } } или { "go": "идти" }
  const sourceObj = parsed.glossary && typeof parsed.glossary === 'object' ? parsed.glossary : parsed;
  if (sourceObj && typeof sourceObj === 'object') {
    return Object.entries(sourceObj).map(([k, v]) =>
      typeof v === 'string' ? { word: k, translation: v } : { word: k, ...v }
    );
  }
  throw new Error('Invalid dictionary JSON');
}

function parseTextJSON(rawText, fallbackTitle) {
  const parsed = JSON.parse(stripBom(rawText));
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.sentences)
    ? parsed.sentences
    : Array.isArray(parsed.paragraphs)
    ? parsed.paragraphs
    : null;

  if (!list || list.length === 0) throw new Error('No sentences found');

  const isParagraphs = !Array.isArray(parsed) && Array.isArray(parsed.paragraphs);
  const sentences = list
    .map((s, idx) => ({
      en: String(s.en || '').trim(),
      ru: String(s.ru || s.translation || '').trim(),
      para: s.para !== undefined ? Number(s.para) : isParagraphs ? idx : 0
    }))
    .filter((s) => s.en);

  if (sentences.length === 0) throw new Error('Empty text');

  return {
    id: `txt-${Date.now()}`,
    title: String(parsed.title || fallbackTitle || 'Без названия').trim(),
    createdAt: Date.now(),
    sentences
  };
}

// --- СОБЫТИЯ ---

function bindEvents() {
  // Табы
  document.querySelector('.tabbar').addEventListener('click', (e) => {
    const btn = e.target.closest('.tab');
    if (btn) switchTab(btn.dataset.tab);
  });

  // Режим Слово / Предложение
  document.getElementById('mode-switch').addEventListener('click', (e) => {
    const btn = e.target.closest('.mode-btn');
    if (!btn) return;
    state.mode = btn.dataset.mode;
    document.querySelectorAll('.mode-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderReader();
  });

  // Клик по тексту в читалке
  document.getElementById('reader-content').addEventListener('click', (e) => {
    const text = getCurrentText();
    if (!text) return;

    if (state.mode === 'sentence') {
      const sentEl = e.target.closest('.sentence');
      if (!sentEl) return;
      clearActiveHighlights();
      sentEl.classList.add('active');
      const sentence = text.sentences[Number(sentEl.dataset.s)];
      if (sentence) showSentenceSheet(sentence);
      return;
    }

    const wordEl = e.target.closest('.w');
    if (!wordEl) return;
    clearActiveHighlights();
    wordEl.classList.add('active');
    const sentence = text.sentences[Number(wordEl.dataset.s)];
    showWordSheet(wordEl.dataset.w, sentence);
  });

  // Закрытие шторки
  document.getElementById('sheet-backdrop').addEventListener('click', closeSheet);

  // Глобальный синхронный перехват озвучки (чтобы iOS Safari никогда не блокировал звук)
  document.addEventListener('click', (e) => {
    const speakBtn = e.target.closest('[data-speak]');
    if (speakBtn) {
      e.stopPropagation();
      speak(speakBtn.dataset.speak);
    }
  });

  // Действия внутри шторки
  document.getElementById('sheet-body').addEventListener('click', async (e) => {
    const statusBtn = e.target.closest('[data-set-status]');
    if (statusBtn) {
      const action = statusBtn.dataset.setStatus;
      const word = statusBtn.dataset.word;
      if (action === 'clear') {
        await deleteOne('progress', word);
      } else {
        const prev = state.progressMap.get(word);
        const rec = {
          word,
          status: action,
          contextEn: statusBtn.dataset.ctxEn || prev?.contextEn || '',
          contextRu: statusBtn.dataset.ctxRu || prev?.contextRu || '',
          reps: prev?.reps || 0,
          interval: prev?.interval || 0,
          ease: prev?.ease || 2.5,
          nextReview: action === 'learning' ? (prev?.status === 'learning' ? prev.nextReview : Date.now()) : 0
        };
        await putOne('progress', rec);
      }
      await reloadMemory();
      renderReader();
      if (state.tab === 'dict') renderDict();
      showWordSheet(word);
      return;
    }

    const editBtn = e.target.closest('[data-edit-word]');
    if (editBtn) {
      const entry = state.dictMap.get(editBtn.dataset.editWord);
      if (entry) {
        openSheet(`
          <div class="sheet-head"><div class="sheet-word">Правка: ${esc(entry.word)}</div></div>
          ${renderWordFormHTML(entry, state.activeSentence, entry.word)}
        `);
      }
      return;
    }

    const delWordBtn = e.target.closest('[data-delete-word]');
    if (delWordBtn) {
      const w = delWordBtn.dataset.deleteWord;
      await deleteOne('dictionary', w);
      await reloadMemory();
      renderReader();
      if (state.tab === 'dict') renderDict();
      closeSheet();
      toast(`Удалено: ${w}`);
    }
  });

  // Сохранение слова из формы в шторке (с сохранением всех примеров и поддержкой переименования)
  document.getElementById('sheet-body').addEventListener('submit', async (e) => {
    if (e.target.id !== 'word-form') return;
    e.preventDefault();
    const origWord = e.target.dataset.origWord || '';
    const fd = new FormData(e.target);

    const examplesRaw = String(fd.get('examples') || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        if (line.includes('|')) {
          const [en, ...rest] = line.split('|');
          return { en: en.trim(), ru: rest.join('|').trim() };
        }
        return { en: line, ru: '' };
      })
      .filter((ex) => ex.en);

    const raw = {
      word: fd.get('word'),
      forms: String(fd.get('forms') || '').split(',').map((s) => s.trim()).filter(Boolean),
      transcription: fd.get('transcription'),
      translation: fd.get('translation'),
      examples: examplesRaw
    };
    const clean = normalizeEntry(raw);
    if (!clean) return;

    if (origWord && origWord !== clean.word) {
      await deleteOne('dictionary', origWord);
      const oldProg = state.progressMap.get(origWord);
      if (oldProg) {
        await deleteOne('progress', origWord);
        await putOne('progress', { ...oldProg, word: clean.word });
      }
    }

    await putOne('dictionary', clean);
    await reloadMemory();
    renderReader();
    if (state.tab === 'dict') renderDict();
    showWordSheet(clean.word);
    toast(`Сохранено: ${clean.word}`);
  });

  // Карточки SM-2
  document.getElementById('cards-root').addEventListener('click', async (e) => {
    if (e.target.id === 'cards-practice-all') {
      startCardSession(true);
      return;
    }
    if (e.target.id === 'card-reveal-btn') {
      state.cardSession.revealed = true;
      renderCards();
      return;
    }
    const rateBtn = e.target.closest('[data-rate]');
    if (rateBtn) {
      const q = Number(rateBtn.dataset.rate);
      const current = state.cardSession.queue.shift();
      const updated = calcSM2(current, q);
      await putOne('progress', updated);
      await reloadMemory();
      if (q === 1) state.cardSession.queue.push(updated);
      state.cardSession.revealed = false;
      renderCards();
      return;
    }
    const knownBtn = e.target.closest('[data-card-known]');
    if (knownBtn) {
      const current = state.cardSession.queue.shift();
      await putOne('progress', { ...current, status: 'known', nextReview: 0 });
      await reloadMemory();
      state.cardSession.revealed = false;
      renderCards();
      toast('Перенесено в «Знаю»');
    }
  });

  // Тексты: открыть / удалить
  document.getElementById('texts-list').addEventListener('click', async (e) => {
    const openEl = e.target.closest('[data-open-text]');
    if (openEl) {
      state.currentTextId = openEl.dataset.openText;
      localStorage.setItem('er_last_text', state.currentTextId);
      switchTab('reader');
      return;
    }
    const delBtn = e.target.closest('[data-del-text]');
    if (delBtn) {
      await deleteOne('texts', delBtn.dataset.delText);
      await reloadMemory();
      renderTexts();
      toast('Текст удалён (словарь не тронут)');
    }
  });

  // Тексты: ручная вставка
  document.getElementById('manual-save-btn').addEventListener('click', async () => {
    const title = document.getElementById('manual-title').value.trim() || `Текст ${new Date().toLocaleDateString()}`;
    const body = document.getElementById('manual-body').value.trim();
    const sentences = parseManualText(body);
    if (sentences.length === 0) {
      toast('Вставь хотя бы одно предложение');
      return;
    }
    const item = { id: `txt-${Date.now()}`, title, createdAt: Date.now(), sentences };
    await putOne('texts', item);
    state.currentTextId = item.id;
    localStorage.setItem('er_last_text', item.id);
    document.getElementById('manual-title').value = '';
    document.getElementById('manual-body').value = '';
    await reloadMemory();
    switchTab('reader');
    toast('Текст добавлен');
  });

  // Тексты: загрузка JSON
  document.getElementById('text-file-input').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const item = parseTextJSON(await file.text(), file.name.replace(/\.json$/i, ''));
      await putOne('texts', item);
      state.currentTextId = item.id;
      localStorage.setItem('er_last_text', item.id);
      await reloadMemory();
      switchTab('reader');
      toast(`Загружен: ${item.title}`);
    } catch {
      toast('Неверный формат JSON текста');
    }
    e.target.value = '';
  });

  // Словарь: поиск, фильтры, добавление, клик
  document.getElementById('dict-search').addEventListener('input', (e) => {
    state.dictQuery = e.target.value;
    renderDict();
  });

  document.getElementById('dict-filters').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    state.dictFilter = chip.dataset.filter;
    document.querySelectorAll('#dict-filters .chip').forEach((c) => c.classList.toggle('active', c === chip));
    renderDict();
  });

  document.getElementById('dict-add-btn').addEventListener('click', () => {
    openSheet(`
      <div class="sheet-head"><div class="sheet-word">Новое слово</div></div>
      ${renderWordFormHTML({ word: '', forms: [], transcription: '', translation: '', examples: [] }, null, '')}
    `);
  });

  document.getElementById('dict-list').addEventListener('click', (e) => {
    const item = e.target.closest('[data-open-word]');
    if (item) showWordSheet(item.dataset.openWord);
  });

  // Импорт словаря JSON / XML (upsert)
  document.getElementById('dict-file-input').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const arr = parseDictionaryFile(file.name, await file.text());
      const added = await bulkUpsertDictionary(arr);
      await reloadMemory();
      renderReader();
      renderDict();
      toast(`Импортировано слов: ${added}`);
    } catch {
      toast('Ошибка формата словаря (нужен JSON или XML)');
    }
    e.target.value = '';
  });

  // Полный экспорт бэкапа (безопасно для iOS Safari)
  document.getElementById('backup-export-btn').addEventListener('click', async () => {
    const data = await exportFullBackup();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `english-reader-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast('Бэкап сохранён');
  });

  // Полный импорт бэкапа
  document.getElementById('backup-file-input').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const data = JSON.parse(stripBom(await file.text()));
      await importFullBackup(data);
      await reloadMemory();
      renderReader();
      renderDict();
      toast('База восстановлена');
    } catch {
      toast('Ошибка чтения файла бэкапа');
    }
    e.target.value = '';
  });
}

// --- СТАРТ ---

async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  if ('speechSynthesis' in window) {
    window.speechSynthesis.getVoices();
  }
  await openDB();
  await seedIfNeeded();
  await reloadMemory();
  bindEvents();
  switchTab('reader');
}

init();
