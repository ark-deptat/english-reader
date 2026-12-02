const DB_NAME = 'EnglishReaderDB';
const DB_VERSION = 1;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('texts')) {
        db.createObjectStore('texts', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('dictionary')) {
        const dict = db.createObjectStore('dictionary', { keyPath: 'word' });
        dict.createIndex('forms', 'forms', { multiEntry: true });
      }
      if (!db.objectStoreNames.contains('progress')) {
        const prog = db.createObjectStore('progress', { keyPath: 'word' });
        prog.createIndex('status', 'status');
        prog.createIndex('nextReview', 'nextReview');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getAll(storeName) {
  const db = await openDB();
  const tx = db.transaction(storeName, 'readonly');
  return reqPromise(tx.objectStore(storeName).getAll());
}

export async function getOne(storeName, key) {
  const db = await openDB();
  const tx = db.transaction(storeName, 'readonly');
  return reqPromise(tx.objectStore(storeName).get(key));
}

export async function putOne(storeName, value) {
  const db = await openDB();
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).put(value);
  return txDone(tx);
}

export async function deleteOne(storeName, key) {
  const db = await openDB();
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).delete(key);
  return txDone(tx);
}

export function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const word = String(raw.word || '').trim().toLowerCase().replace(/[’‘]/g, "'");
  if (!word) return null;

  const rawForms = Array.isArray(raw.forms)
    ? raw.forms
    : typeof raw.forms === 'string'
    ? raw.forms.split(',')
    : [];

  const forms = Array.from(
    new Set(
      rawForms
        .map((f) => String(f).trim().toLowerCase().replace(/[’‘]/g, "'"))
        .filter((f) => f && f !== word)
    )
  );

  const rawExamples = Array.isArray(raw.examples) ? raw.examples : [];
  const examples = rawExamples
    .map((ex) => {
      if (typeof ex === 'string') return { en: ex.trim(), ru: '' };
      if (!ex || typeof ex !== 'object') return null;
      return { en: String(ex.en || '').trim(), ru: String(ex.ru || '').trim() };
    })
    .filter((ex) => ex && ex.en);

  if (examples.length === 0 && (raw.exEn || raw.exampleEn)) {
    examples.push({
      en: String(raw.exEn || raw.exampleEn).trim(),
      ru: String(raw.exRu || raw.exampleRu || '').trim()
    });
  }

  return {
    word,
    forms,
    transcription: String(raw.transcription || raw.ipa || '').trim(),
    translation: String(raw.translation || raw.tr || raw.ru || '').trim(),
    examples
  };
}

export async function bulkUpsertDictionary(entries, { onlyMissing = false } = {}) {
  const db = await openDB();
  const existingKeys = onlyMissing
    ? new Set((await getAll('dictionary')).map((e) => e.word))
    : null;

  const tx = db.transaction('dictionary', 'readwrite');
  const store = tx.objectStore('dictionary');
  let count = 0;
  for (const raw of entries) {
    const clean = normalizeEntry(raw);
    if (!clean) continue;
    if (existingKeys && existingKeys.has(clean.word)) continue;
    store.put(clean);
    count++;
  }
  await txDone(tx);
  return count;
}

export async function exportFullBackup() {
  const [texts, dictionary, progress] = await Promise.all([
    getAll('texts'),
    getAll('dictionary'),
    getAll('progress')
  ]);
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    texts,
    dictionary,
    progress
  };
}

export async function importFullBackup(data) {
  const db = await openDB();
  const tx = db.transaction(['texts', 'dictionary', 'progress'], 'readwrite');
  if (Array.isArray(data.texts)) {
    const s = tx.objectStore('texts');
    data.texts.forEach((t) => {
      if (t && t.id && Array.isArray(t.sentences)) s.put(t);
    });
  }
  if (Array.isArray(data.dictionary)) {
    const s = tx.objectStore('dictionary');
    data.dictionary.forEach((d) => {
      const clean = normalizeEntry(d);
      if (clean) s.put(clean);
    });
  }
  if (Array.isArray(data.progress)) {
    const s = tx.objectStore('progress');
    data.progress.forEach((p) => {
      if (p && p.word) s.put(p);
    });
  }
  await txDone(tx);
}
