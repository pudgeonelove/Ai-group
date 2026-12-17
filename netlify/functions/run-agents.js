'use strict';

/* ================= Конфигурация ================= */
const TIMEOUT_MS = Number(process.env.AGENT_TIMEOUT_MS) || 8500;
const MAX_TASKS = 4;
const MAX_BODY_CHARS = 600000;
const MAX_PROMPT = 20000;
const MAX_FILE_CHARS = 20000;
const MAX_FILES = 6;
const JUDGE_FILE_CHARS = 24000;

const CORS = {
  'Access-Control-Allow-Origin': process.env.ALLOWED_ORIGIN || '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const reply = (statusCode, body) => ({
  statusCode,
  headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  body: JSON.stringify(body),
});

class HttpError extends Error {
  constructor(status, message, upstream = false) {
    super(message);
    this.status = status;
    this.upstream = upstream;
  }
}

/* ================= Утилиты ================= */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const str = (v, max = 2000) => (typeof v === 'string' ? v : '').slice(0, max);
const extOf = (n) => (String(n).split('.').pop() || '').toLowerCase();

const EXT_MIME = {
  html: 'text/html', css: 'text/css', js: 'text/javascript', json: 'application/json',
  md: 'text/markdown', txt: 'text/plain', py: 'text/x-python', svg: 'image/svg+xml',
};
const EXT_LANG = {
  html: 'html', css: 'css', js: 'javascript', json: 'json',
  md: 'markdown', txt: 'text', py: 'python', svg: 'svg',
};

function safeFilename(name, fallback) {
  const base = String(name || '')
    .split(/[\\/]/).pop()
    .replace(/[^\w.\-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 60);
  return base && base.includes('.') ? base : fallback;
}

function stripFences(text) {
  const t = String(text || '').trim();
  const m = t.match(/^```[\w+-]*\n([\s\S]*?)\n?```\s*$/);
  return (m ? m[1] : t).trim();
}

function extractJson(text) {
  let t = String(text || '').trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a === -1 || b <= a) throw new HttpError(502, 'Модель вернула ответ не в формате JSON');
  try {
    return JSON.parse(t.slice(a, b + 1));
  } catch {
    throw new HttpError(502, 'Не удалось разобрать JSON от модели');
  }
}

function sanitizeFiles(files) {
  if (!Array.isArray(files)) return [];
  return files.slice(0, MAX_FILES).map((f) => ({
    name: safeFilename(f && f.name, 'file.txt'),
    content: str(f && f.content, MAX_FILE_CHARS),
  }));
}

function filesContext(files) {
  if (!files.length) return '(пользователь не прикреплял файлов)';
  return files.map((f) => `--- Файл: ${f.name} ---\n${f.content}`).join('\n\n');
}

function guessMode(prompt) {
  return /презентац|слайд|presentation|slides|deck|pitch/i.test(prompt) ? 'presentation' : 'code';
}

/* ================= Договор ================= */
function normalizeAgreement(raw, forcedMode) {
  const a = raw && typeof raw === 'object' ? raw : {};
  const valid = ['code', 'presentation'];
  const mode = valid.includes(forcedMode) ? forcedMode : valid.includes(a.mode) ? a.mode : 'code';
  const usedNames = new Set();
  const usedIds = new Set();
  const tasks = (Array.isArray(a.tasks) ? a.tasks : []).slice(0, MAX_TASKS).map((t, i) => {
    const x = t && typeof t === 'object' ? t : {};
    let filename = safeFilename(x.filename, `file${i + 1}.${mode === 'presentation' ? 'html' : 'txt'}`);
    while (usedNames.has(filename)) filename = `${i + 1}_${filename}`;
    usedNames.add(filename);
    let id = str(x.id, 20).replace(/[^\w-]/g, '') || `t${i + 1}`;
    if (usedIds.has(id)) id = `t${i + 1}_${i}`;
    usedIds.add(id);
    return {
      id,
      agentName: str(x.agentName, 40) || `Агент ${i + 1}`,
      role: str(x.role, 60) || 'исполнитель',
      title: str(x.title, 120) || filename,
      filename,
      mimeType: EXT_MIME[extOf(filename)] || 'text/plain',
      instructions: str(x.instructions, 2500),
    };
  });
  return {
    mode,
    goal: str(a.goal, 600),
    style: str(a.style, 600),
    rules: (Array.isArray(a.rules) ? a.rules : []).slice(0, 12).map((r) => str(r, 300)).filter(Boolean),
    tasks,
  };
}

/* ================= Провайдеры и ротация ключей ================= */
const readKeys = (name) =>
  (process.env[name] || '').split(',').map((s) => s.trim()).filter(Boolean);

async function errText(res) {
  try { return (await res.text()).slice(0, 300); } catch { return ''; }
}

async function callGemini(key, model, o, signal) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: o.system }] },
      contents: [{ role: 'user', parts: [{ text: o.user }] }],
      generationConfig: {
        temperature: o.temperature,
        maxOutputTokens: o.maxTokens,
        responseMimeType: o.json ? 'application/json' : 'text/plain',
      },
    }),
  });
  if (!res.ok) throw new HttpError(res.status, await errText(res), true);
  const data = await res.json();
  const text = ((data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [])
    .map((p) => p.text || '').join('');
  if (!text) throw new HttpError(502, 'Gemini вернул пустой ответ', true);
  return text;
}

async function callGroq(key, model, o, signal) {
  const body = {
    model,
    temperature: o.temperature,
    max_tokens: o.maxTokens,
    messages: [
      { role: 'system', content: o.system },
      { role: 'user', content: o.user },
    ],
  };
  if (o.json) body.response_format = { type: 'json_object' };
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new HttpError(res.status, await errText(res), true);
  const data = await res.json();
  const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!text) throw new HttpError(502, 'Groq вернул пустой ответ', true);
  return text;
}

const PROVIDERS = {
  gemini: {
    keys: () => readKeys('GEMINI_API_KEY'),
    model: () => process.env.GEMINI_MODEL || 'gemini-2.0-flash',
    call: callGemini,
  },
  groq: {
    keys: () => readKeys('GROQ_API_KEY'),
    model: () => process.env.GROQ_MODEL || 'llama-3.3-70b-versatile',
    call: callGroq,
  },
};

const cursors = { gemini: 0, groq: 0 }; // живут, пока тёплый инстанс функции
const activeProviders = () => Object.keys(PROVIDERS).filter((n) => PROVIDERS[n].keys().length > 0);
const isMock = () => process.env.MOCK_MODE === '1' || activeProviders().length === 0;

/**
 * Один вызов модели с ротацией ключей (429/401/403/5xx -> следующий ключ),
 * затем переключением на другой провайдер. Общий дедлайн — TIMEOUT_MS.
 */
async function generate(opts, prefer = 0) {
  const names = activeProviders();
  if (!names.length) throw new HttpError(500, 'Не настроен ни один провайдер ИИ');
  const shift = prefer % names.length;
  const order = names.slice(shift).concat(names.slice(0, shift));
  const deadline = Date.now() + TIMEOUT_MS;
  let lastErr = null;

  for (const name of order) {
    const p = PROVIDERS[name];
    const keys = p.keys();
    for (let i = 0; i < keys.length; i++) {
      const idx = (cursors[name] + i) % keys.length;
      const remaining = deadline - Date.now();
      if (remaining < 800) throw lastErr || new HttpError(504, 'Таймаут модели');
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), remaining);
      try {
        const model = p.model();
        const text = await p.call(keys[idx], model, opts, ctrl.signal);
        cursors[name] = idx;
        return { text, provider: name, model };
      } catch (e) {
        if (e && e.name === 'AbortError') throw new HttpError(504, 'Таймаут модели');
        lastErr = e instanceof HttpError ? e : new HttpError(502, 'Сетевая ошибка при обращении к модели', true);
        console.error(`[${name}] key#${idx} failed:`, lastErr.status, lastErr.message);
        cursors[name] = (idx + 1) % keys.length;
        if (lastErr.status === 400 || lastErr.status === 404) break; // проблема не в ключе — к другому провайдеру
      } finally {
        clearTimeout(timer);
      }
    }
  }
  throw lastErr || new HttpError(502, 'Не удалось получить ответ от моделей', true);
}

/* ================= Демо-режим ================= */
const MOCK_FILES = {
  'index.html': String.raw`<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Список задач</title>
<link rel="stylesheet" href="styles.css">
</head>
<body>
<main class="app">
  <h1>Список задач</h1>
  <form id="todo-form" class="row">
    <input id="todo-input" type="text" placeholder="Что нужно сделать?" maxlength="120" autocomplete="off" required>
    <button type="submit">Добавить</button>
  </form>
  <ul id="todo-list" class="list" aria-live="polite"></ul>
  <p id="todo-empty" class="empty">Пока пусто — добавьте первую задачу.</p>
</main>
<script src="app.js"></script>
</body>
</html>`,
  'styles.css': String.raw`:root{--bg:#0f1115;--card:#171a21;--line:#2a2f3a;--text:#eceef3;--muted:#8d95a6;--accent:#f2b84b}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:start center;padding:24px 16px;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,sans-serif}
.app{width:100%;max-width:480px}
h1{font-size:1.6rem;margin:0 0 16px}
.row{display:flex;gap:8px}
input[type=text]{flex:1;min-width:0;padding:12px 14px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--text);font:inherit}
input:focus-visible,button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
button{padding:12px 16px;border:0;border-radius:10px;background:var(--accent);color:#1b1403;font:inherit;font-weight:600;cursor:pointer;transition:transform .15s,filter .15s}
button:hover{filter:brightness(1.08)}
button:active{transform:scale(.97)}
.list{list-style:none;margin:16px 0 0;padding:0;display:grid;gap:8px}
.item{display:flex;align-items:center;gap:10px;padding:12px 14px;background:var(--card);border:1px solid var(--line);border-radius:10px}
.item label{flex:1;display:flex;align-items:center;gap:10px;overflow-wrap:anywhere;cursor:pointer}
.item.done label span{color:var(--muted);text-decoration:line-through}
.item button{padding:6px 10px;background:transparent;color:var(--muted);border:1px solid var(--line)}
.empty{color:var(--muted);text-align:center;margin-top:24px}
.empty[hidden]{display:none}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}`,
  'app.js': String.raw`(function () {
  'use strict';
  var form = document.getElementById('todo-form');
  var input = document.getElementById('todo-input');
  var list = document.getElementById('todo-list');
  var empty = document.getElementById('todo-empty');
  var items = [];

  function render() {
    list.textContent = '';
    items.forEach(function (it, i) {
      var li = document.createElement('li');
      li.className = 'item' + (it.done ? ' done' : '');
      var label = document.createElement('label');
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = it.done;
      cb.addEventListener('change', function () { items[i].done = cb.checked; render(); });
      var span = document.createElement('span');
      span.textContent = it.text;
      label.appendChild(cb);
      label.appendChild(span);
      var del = document.createElement('button');
      del.type = 'button';
      del.textContent = 'Удалить';
      del.addEventListener('click', function () { items.splice(i, 1); render(); });
      li.appendChild(label);
      li.appendChild(del);
      list.appendChild(li);
    });
    empty.hidden = items.length > 0;
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var text = input.value.trim();
    if (!text) return;
    items.push({ text: text, done: false });
    input.value = '';
    render();
  });

  render();
})();`,
  'presentation.html': String.raw`<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Презентация</title>
<link rel="stylesheet" href="deck.css">
</head>
<body>
<div class="deck" id="deck">
  <section class="slide active"><h1>Умный штаб</h1><p>Команда ИИ-агентов работает над задачей параллельно</p></section>
  <section class="slide"><h2>Как это работает</h2><ul><li>Согласование плана</li><li>Параллельная работа агентов</li><li>Проверка Судьёй</li></ul></section>
  <section class="slide"><h2>Результат</h2><p>Готовые файлы — сразу к скачиванию</p></section>
</div>
<nav class="nav">
  <button id="prev" type="button" aria-label="Назад">←</button>
  <span id="counter">1 / 3</span>
  <button id="next" type="button" aria-label="Вперёд">→</button>
</nav>
<script src="deck.js"></script>
</body>
</html>`,
  'deck.css': String.raw`*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{background:#0f1115;color:#eceef3;font:18px/1.5 system-ui,sans-serif;overflow:hidden}
.deck{position:relative;height:100dvh}
.slide{position:absolute;inset:0;display:flex;flex-direction:column;justify-content:center;padding:8vmin 10vmin 16vmin;opacity:0;visibility:hidden;transform:translateX(24px);transition:opacity .35s,transform .35s,visibility .35s}
.slide.active{opacity:1;visibility:visible;transform:none}
h1{font-size:clamp(2rem,8vw,4.5rem);margin:0 0 .4em;color:#f2b84b}
h2{font-size:clamp(1.6rem,6vw,3rem);margin:0 0 .6em}
p,li{font-size:clamp(1.05rem,3.2vw,1.6rem);color:#c4c9d6}
.nav{position:fixed;left:0;right:0;bottom:calc(16px + env(safe-area-inset-bottom));display:flex;justify-content:center;align-items:center;gap:16px}
.nav button{width:48px;height:48px;border-radius:50%;border:1px solid #2a2f3a;background:#171a21;color:#eceef3;font-size:1.2rem;cursor:pointer;transition:transform .15s,background .15s}
.nav button:hover{background:#222733}
.nav button:active{transform:scale(.94)}
.nav button:focus-visible{outline:2px solid #f2b84b;outline-offset:2px}
.nav button:disabled{opacity:.35;cursor:default}
#counter{min-width:64px;text-align:center;color:#8d95a6}
@media (prefers-reduced-motion:reduce){.slide{transition:none}}`,
  'deck.js': String.raw`(function () {
  'use strict';
  var slides = Array.prototype.slice.call(document.querySelectorAll('.slide'));
  var prev = document.getElementById('prev');
  var next = document.getElementById('next');
  var counter = document.getElementById('counter');
  var i = 0;

  function show(n) {
    i = Math.max(0, Math.min(slides.length - 1, n));
    slides.forEach(function (s, k) { s.classList.toggle('active', k === i); });
    counter.textContent = (i + 1) + ' / ' + slides.length;
    prev.disabled = i === 0;
    next.disabled = i === slides.length - 1;
  }

  prev.addEventListener('click', function () { show(i - 1); });
  next.addEventListener('click', function () { show(i + 1); });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowRight' || e.key === ' ') show(i + 1);
    if (e.key === 'ArrowLeft') show(i - 1);
  });

  var x0 = null;
  document.addEventListener('touchstart', function (e) { x0 = e.touches[0].clientX; }, { passive: true });
  document.addEventListener('touchend', function (e) {
    if (x0 === null) return;
    var dx = e.changedTouches[0].clientX - x0;
    if (Math.abs(dx) > 40) show(i + (dx < 0 ? 1 : -1));
    x0 = null;
  }, { passive: true });

  show(0);
})();`,
};

function mockNegotiate(prompt, mode) {
  const m = mode === 'code' || mode === 'presentation' ? mode : guessMode(prompt);
  const topic = prompt.replace(/\s+/g, ' ').slice(0, 80);
  if (m === 'presentation') {
    return {
      messages: [
        { agent: 'Координатор', role: 'модератор', text: `Задача: «${topic}». Делаем презентацию из трёх файлов, чтобы работать параллельно.` },
        { agent: 'Сценарист', role: 'контент', text: 'Беру разметку слайдов: титул, три тезиса, итог. Классы: .deck, .slide, .active.' },
        { agent: 'Дизайнер', role: 'оформление', text: 'Тёмный фон, акцент #f2b84b, крупные заголовки. Весь стиль в deck.css.' },
        { agent: 'Инженер', role: 'логика', text: 'Навигация: кнопки #prev и #next, счётчик #counter, клавиши и свайп. Файл deck.js.' },
        { agent: 'Координатор', role: 'модератор', text: 'Договорились. Судья проверит, что имена классов и id совпадают.' },
      ],
      agreement: {
        mode: 'presentation',
        goal: `Презентация: ${topic}`,
        style: 'Тёмная тема, акцент #f2b84b, крупная типографика, плавные переходы',
        rules: ['Слайды — элементы section.slide, активный имеет класс active', 'Навигация: #prev, #next, #counter', 'Подключаются файлы deck.css и deck.js'],
        tasks: [
          { id: 't1', agentName: 'Сценарист', role: 'контент', title: 'Разметка слайдов', filename: 'presentation.html', instructions: 'Три слайда и навигация.' },
          { id: 't2', agentName: 'Дизайнер', role: 'оформление', title: 'Стили', filename: 'deck.css', instructions: 'Тёмная тема и анимации.' },
          { id: 't3', agentName: 'Инженер', role: 'логика', title: 'Навигация', filename: 'deck.js', instructions: 'Кнопки, клавиши, свайп.' },
        ],
      },
    };
  }
  return {
    messages: [
      { agent: 'Координатор', role: 'модератор', text: `Задача: «${topic}». Режем на три файла, чтобы агенты не мешали друг другу.` },
      { agent: 'Архитектор', role: 'структура', text: 'Беру index.html: форма #todo-form, поле #todo-input, список #todo-list, заглушка #todo-empty.' },
      { agent: 'Дизайнер', role: 'оформление', text: 'Тёмная тема, акцент #f2b84b, крупные зоны нажатия под палец. Файл styles.css.' },
      { agent: 'Инженер', role: 'логика', text: 'Добавление, отметка и удаление задач через textContent. Файл app.js.' },
      { agent: 'Координатор', role: 'модератор', text: 'Договорились. Судья сверит id и классы между файлами.' },
    ],
    agreement: {
      mode: 'code',
      goal: `Рабочее веб-приложение: ${topic}`,
      style: 'Тёмная тема, акцент #f2b84b, mobile-first, без внешних зависимостей',
      rules: ['id: todo-form, todo-input, todo-list, todo-empty', 'Классы: app, row, list, item, done, empty', 'Подключаются styles.css и app.js'],
      tasks: [
        { id: 't1', agentName: 'Архитектор', role: 'структура', title: 'Разметка', filename: 'index.html', instructions: 'Семантическая разметка по договору.' },
        { id: 't2', agentName: 'Дизайнер', role: 'оформление', title: 'Стили', filename: 'styles.css', instructions: 'Тёмная тема, состояния hover/focus/active.' },
        { id: 't3', agentName: 'Инженер', role: 'логика', title: 'Поведение', filename: 'app.js', instructions: 'Добавление, отметка, удаление.' },
      ],
    },
  };
}

function mockExecute(task) {
  const content = MOCK_FILES[task.filename] ||
    `Демо-содержимое файла ${task.filename}\nЗадача: ${task.title}\n`;
  return {
    agentName: task.agentName,
    role: task.role,
    outputTitle: task.title,
    content,
    filename: task.filename,
    mimeType: task.mimeType,
    note: 'демо-режим',
  };
}

function consistencyReport(artifacts, intro) {
  const names = new Set(artifacts.map((a) => a.filename));
  const problems = [];
  for (const a of artifacts) {
    if (extOf(a.filename) !== 'html') continue;
    for (const m of a.content.matchAll(/(?:href|src)=["']([^"':#?]+\.(?:css|js))["']/gi)) {
      if (!names.has(m[1])) problems.push(`${a.filename} ссылается на отсутствующий файл ${m[1]}`);
    }
  }
  return problems.length
    ? `${intro}\nНайдены нестыковки: ${problems.join('; ')}.`
    : `${intro}\nПроверено: имена файлов и 
