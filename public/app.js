'use strict';

(() => {
  const API = '/.netlify/functions/run-agents';
  const MAX_FILES = 6;
  const MAX_FILE_BYTES = 300 * 1024;
  const ALLOWED_EXT = ['txt', 'md', 'js', 'html', 'css', 'json', 'py'];

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const isMobile = () => window.matchMedia('(max-width: 899.98px)').matches;

  const messagesEl = $('#messages');
  const chatEmpty = $('#chat-empty');
  const promptEl = $('#prompt');
  const sendBtn = $('#send');
  const sendLabel = $('#send-label');
  const attachBtn = $('#attach');
  const fileInput = $('#file-input');
  const chipsEl = $('#chips');
  const teamEl = $('#team');
  const artifactsEl = $('#artifacts');
  const badgeEl = $('#mock-badge');
  const resetBtn = $('#reset');
  const composer = $('#composer');
  const modeBtns = $$('.seg button');

  const state = { mode: 'auto', files: [], busy: false };
  let taskEls = {};
  let judgeEls = null;

  /* ---------- Утилиты ---------- */
  const hue = (name) => {
    let h = 0;
    for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) % 360;
    return h;
  };
  const fmtSize = (n) => (n < 1024 ? n + ' Б' : (n / 1024).toFixed(1) + ' КБ');
  const extOf = (n) => (String(n).split('.').pop() || '').toLowerCase();
  const LANG = { js: 'javascript', html: 'html', css: 'css', json: 'json', py: 'python', md: 'markdown', txt: 'text', svg: 'html' };
  const MIME = { html: 'text/html', css: 'text/css', js: 'text/javascript', json: 'application/json', md: 'text/markdown', py: 'text/x-python', svg: 'image/svg+xml' };
  const langOf = (name, lang) => (lang && lang !== 'text' ? lang : LANG[extOf(name)] || 'text');

  /* ---------- Вкладки ---------- */
  function showTab(name) {
    document.body.dataset.tab = name;
    $$('.tabs button').forEach((b) => {
      const on = b.dataset.tab === name;
      b.setAttribute('aria-selected', String(on));
      if (on) b.classList.remove('dot');
    });
  }
  function ping(tab) {
    if (!isMobile() || document.body.dataset.tab === tab) return;
    const b = $(`.tabs button[data-tab="${tab}"]`);
    if (b) b.classList.add('dot');
  }
  $$('.tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

  /* ---------- Режимы ---------- */
  modeBtns.forEach((b) =>
    b.addEventListener('click', () => {
      if (state.busy) return;
      state.mode = b.dataset.mode;
      modeBtns.forEach((x) => x.setAttribute('aria-checked', String(x === b)));
    })
  );

  /* ---------- Сообщения ---------- */
  function scrollChat() {
    messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: reduceMotion() ? 'auto' : 'smooth' });
  }

  function addMessage({ kind = 'agent', agent = '', role = '', text = '' }) {
    if (chatEmpty.isConnected) chatEmpty.remove();
    const row = el('div', 'msg ' + kind);
    if (kind === 'agent') {
      const av = el('div', 'avatar', (agent || '?').trim().charAt(0).toUpperCase());
      av.style.setProperty('--hue', hue(agent));
      const bubble = el('div', 'bubble');
      bubble.style.setProperty('--hue', hue(agent));
      const who = el('div', 'who', agent);
      if (role) who.append(el('span', null, ' · ' + role));
      bubble.append(who, document.createTextNode(text));
      row.append(av, bubble);
    } else if (kind === 'user') {
      row.append(el('div', 'bubble', text));
    } else if (kind === 'error') {
      row.append(el('div', 'bubble', text));
    } else {
      row.append(el('span', null, text));
    }
    messagesEl.append(row);
    scrollChat();
    return row;
  }

  function addStatus(text) {
    const row = addMessage({ kind: 'system', text });
    row.prepend(el('span', 'dots'));
    return row;
  }

  /* ---------- API ---------- */
  async function api(action, payload, timeout = 60000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    let res;
    try {
      res = await fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...payload }),
        signal: ctrl.signal,
      });
    } catch (e) {
      throw new Error(e.name === 'AbortError' ? 'Сервер не ответил вовремя' : 'Нет связи с сервером');
    } finally {
      clearTimeout(timer);
    }
    let data = null;
    try { data = await res.json(); } catch { /* не JSON */ }
    if (!res.ok || !data || data.error) {
      const hint = res.status === 504 || res.status === 502 ? ' (функция превысила лимит времени)' : '';
      throw new Error((data && data.error) || `Ошибка сервера ${res.status}${hint}`);
    }
    return data;
  }

  async function withRetry(fn, retries = 1) {
    let last;
    for (let i = 0; i <= retries; i++) {
      try {
        return await fn();
      } catch (e) {
        last = e;
        if (i < retries) await sleep(900);
      }
    }
    throw last;
  }

  function setBadge(mock) {
    badgeEl.hidden = false;
    badgeEl.dataset.kind = mock ? 'mock' : 'live';
    badgeEl.textContent = mock ? 'демо-режим' : 'ИИ подключён';
  }

  /* ---------- Вложения ---------- */
  function renderChips() {
    chipsEl.textContent = '';
    chipsEl.hidden = state.files.length === 0;
    state.files.forEach((f, i) => {
      const chip = el('span', 'file-chip');
      chip.append(el('span', 'nm', f.name), el('span', 'sz', fmtSize(f.size)));
      const rm = el('button', null, '×');
      rm.type = 'button';
      rm.setAttribute('aria-label', 'Убрать файл ' + f.name);
      rm.disabled = state.busy;
      rm.addEventListener('click', () => {
        state.files.splice(i, 1);
        renderChips();
      });
      chip.append(rm);
      chipsEl.append(chip);
    });
  }

  const readText = (file) =>
    new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result || ''));
      r.onerror = () => reject(new Error('Не удалось прочитать ' + file.name));
      r.readAsText(file);
    });

  async function handleFiles(list) {
    for (const file of Array.from(list)) {
      if (state.files.length >= MAX_FILES) {
        addMessage({ kind: 'error', text: `Можно прикрепить не больше ${MAX_FILES} файлов.` });
        break;
      }
      if (!ALLOWED_EXT.includes(extOf(file.name))) {
        addMessage({ kind: 'error', text: `Файл ${file.name}: формат не поддерживается (${ALLOWED_EXT.join(', ')}).` });
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        addMessage({ kind: 'error', text: `Файл ${file.name} больше ${fmtSize(MAX_FILE_BYTES)}.` });
        continue;
      }
      try {
        state.files.push({ name: file.name, size: file.size, content: await readText(file) });
      } catch (e) {
        addMessage({ kind: 'error', text: e.message });
      }
    }
    fileInput.value = '';
    renderChips();
  }

  attachBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => handleFiles(fileInput.files));

  /* ---------- Поле ввода ---------- */
  function autosize() {
    promptEl.style.height = 'auto';
    promptEl.style.height = promptEl.scrollHeight + 2 + 'px';
  }
  promptEl.addEventListener('input', () => {
    promptEl.classList.remove('flash');
    autosize();
  });
  promptEl.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      composer.requestSubmit();
    }
  });
  $$('[data-example]').forEach((b) =>
    b.addEventListener('click', () => {
      promptEl.value = b.dataset.example;
      autosize();
      promptEl.focus();
    })
  );

  function setBusy(on) {
    state.busy = on;
    document.body.classList.toggle('busy', on);
    sendBtn.disabled = on;
    attachBtn.disabled = on;
    promptEl.disabled = on;
    resetBtn.disabled = on;
    modeBtns.forEach((b) => (b.disabled = on));
    sendLabel.textContent = on ? 'Работаем…' : 'Запустить';
    renderChips();
  }

  /* ---------- Команда ---------- */
  const STATE_LABEL = { idle: 'ожидание', running: 'в работе', done: 'готово', error: 'ошибка' };

  function kv(label, value) {
    const d = el('div', 'kv');
    d.append(el('span', 'kv-label', label), el('span', 'kv-value', value || '—'));
    return d;
  }

  function renderTeam(ag) {
    teamEl.textContent = '';
    taskEls = {};
    const sum = el('div', 'card');
    sum.append(el('h3', null, 'Договор · ' + (ag.mode === 'presentation' ? 'презентация' : 'код')));
    sum.append(kv('Цель', ag.goal), kv('Стиль', ag.style));
    if (ag.rules.length) {
      const ul = el('ul', 'rules');
      ag.rules.forEach((r) => ul.append(el('li', null, r)));
      sum.append(el('span', 'kv-label', 'Общие правила'), ul);
    }
    teamEl.append(sum);

    ag.tasks.forEach((t) => {
      const card = el('div', 'task');
      const av = el('div', 'avatar', t.agentName.charAt(0).toUpperCase());
      av.style.setProperty('--hue', hue(t.agentName));
      const body = el('div', 'task-body');
      const note = el('div', 'task-note');
      body.append(el('div', 'task-name', `${t.agentName} · ${t.role}`), el('div', 'task-file', `${t.filename} — ${t.title}`), note);
      const chip = el('span', 'chip', STATE_LABEL.idle);
      chip.dataset.state = 'idle';
      card.append(av, body, chip);
      teamEl.append(card);
      taskEls[t.id] = { chip, note };
    });

    const jc = el('div', 'task');
    const jav = el('div', 'avatar', 'С');
    jav.style.setProperty('--hue', 160);
    const jbody = el('div', 'task-body');
    const jnote = el('div', 'task-note');
    jbody.append(el('div', 'task-name', 'Судья'), el('div', 'task-file', 'Проверка стыков и финальная сборка'), jnote);
    const jchip = el('span', 'chip', STATE_LABEL.idle);
    jchip.dataset.state = 'idle';
    jc.append(jav, jbody, jchip);
    teamEl.append(jc);
    judgeEls = { chip: jchip, note: jnote };
  }

  function applyState(refs, st, note) {
    if (!refs) return;
    refs.chip.dataset.state = st;
    refs.chip.textContent = STATE_LABEL[st];
    refs.note.textContent = note || '';
    refs.note.classList.toggle('err', st === 'error');
  }
  const setTaskState = (id, st, note) => applyState(taskEls[id], st, note);
  const setJudgeState = (st, note) => applyState(judgeEls, st, note);

  /* ---------- Подсветка кода ---------- */
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const HL = {
    javascript: {
      re: /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\b(const|let|var|function|return|if|else|for|while|async|await|new|class|import|export|from|try|catch|finally|throw|switch|case|break|continue|default|typeof|instanceof|of|in|this|null|true|false|undefined)\b|(\b\d+(?:\.\d+)?\b)/g,
      cls: ['c', 's', 'k', 'n'],
    },
    html: { re: /(<!--[\s\S]*?-->)|(<\/?[A-Za-z][^>]*>)/g, cls: ['c', 'k'] },
    css: {
      re: /(\/\*[\s\S]*?\*\/)|("[^"\n]*"|'[^'\n]*')|((?<=[{;\s])[a-z-]+(?=\s*:))|(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|dvh|s|ms)?\b)/g,
      cls: ['c', 's', 'k', 'n'],
    },
    python: {
      re: /(#[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\b(def|class|return|if|elif|else|for|while|import|from|as|try|except|finally|raise|with|lambda|None|True|False|in|not|and|or|is|pass|break|continue|yield|async|await)\b|(\b\d+(?:\.\d+)?\b)/g,
      cls: ['c', 's', 'k', 'n'],
    },
    json: {
      re: /("(?:\\.|[^"\\\n])*")|\b(true|false|null)\b|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g,
      cls: ['s', 'k', 'n'],
    },
  };

  function highlight(code, lang) {
    const rule = HL[lang];
    if (!rule || code.length > 80000) return esc(code);
    let out = '';
    let last = 0;
    let m;
    rule.re.lastIndex = 0;
    while ((m = rule.re.exec(code))) {
      if (m[0] === '') { rule.re.lastIndex++; continue; }
      out += esc(code.slice(last, m.index));
      let g = 1;
      while (g < m.length && m[g] === undefined) g++;
      out += `<span class="t-${rule.cls[g - 1]}">${esc(m[0])}</span>`;
      last = m.index + m[0].length;
    }
    return out + esc(code.slice(last));
  }

  /* ---------- Артефакты ---------- */
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
      document.body.append(ta);
      ta.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { /* нет доступа */ }
      ta.remove();
      return ok;
    }
  }

  function download(art) {
    const type = (MIME[extOf(art.filename)] || 'text/plain') + ';charset=utf-8';
    const url = URL.createObjectURL(new Blob([art.content], { type }));
    const a = document.createElement('a');
    a.href = url;
    a.download = art.filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  function buildPreview(art, all) {
    const byName = new Map(all.map((a) => [a.filename, a]));
    const find = (href) => byName.get(href.replace(/^\.?\//, ''));
    let html = art.content;
    html = html.replace(/<link\b[^>]*href=["']([^"']+)["'][^>]*>/gi, (m, href) => {
      const a = find(href);
      return a && extOf(a.filename) === 'css' ? `<style>\n${a.content}\n</style>` : m;
    });
    html = html.replace(/<script\b([^>]*?)src=["']([^"']+)["']([^>]*)>\s*<\/script>/gi, (m, _a, src) => {
      const a = find(src);
      return a ? `<script>\n${a.content.replace(/<\/script/gi, '<\\/script')}\n</script>` : m;
    });
    return html;
  }

  function renderArtifacts(list, report) {
    artifactsEl.textContent = '';

    const rc = el('div', 'card');
    rc.append(el('h3', null, 'Отчёт Судьи'), el('div', 'report', report || 'Проверка выполнена.'));
    artifactsEl.append(rc);

    list.forEach((art) => {
      const lang = langOf(art.filename, art.language);
      const card = el('div', 'art');
      const head = el('div', 'art-head');
      head.append(el('span', 'art-name', art.filename), el('span', 'art-lang', lang), el('span', 'art-size', fmtSize(new Blob([art.content]).size)));
      card.append(head);
      if (art.summary) card.append(el('div', 'art-sum', art.summary));

      const actions = el('div', 'art-actions');
      const copyBtn = el('button', 'btn small', 'Копировать');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', async () => {
        const ok = await copyText(art.content);
        copyBtn.textContent = ok ? 'Скопировано ✓' : 'Не удалось';
        copyBtn.classList.toggle('ok', ok);
        setTimeout(() => {
          copyBtn.textContent = 'Копировать';
          copyBtn.classList.remove('ok');
        }, 1600);
      });
      const dlBtn = el('button', 'btn small', 'Скачать файл');
      dlBtn.type = 'button';
      dlBtn.addEventListener('click', () => download(art));
      actions.append(copyBtn, dlBtn);

      let frame = null;
      if (extOf(art.filename) === 'html') {
        const pvBtn = el('button', 'btn small', 'Превью');
        pvBtn.type = 'button';
        pvBtn.addEventListener('click', () => {
          if (frame) {
            frame.remove();
            frame = null;
            pvBtn.textContent = 'Превью';
            return;
          }
          frame = document.createElement('iframe');
          frame.className = 'preview';
          frame.title = 'Превью ' + art.filename;
          frame.setAttribute('sandbox', 'allow-scripts');
          frame.srcdoc = buildPreview(art, list);
          card.append(frame);
          pvBtn.textContent = 'Скрыть превью';
        });
        actions.append(pvBtn);
      }
      card.append(actions);

      const pre = el('pre', 'code');
      const code = document.createElement('code');
      code.innerHTML = highlight(art.content, lang);
      pre.append(code);
      card.append(pre);
      artifactsEl.append(card);
    });
  }

  /* ---------- Оркестрация ---------- */
  async function pipeline(prompt, files) {
    // 1. Согласование
    const status = addStatus('Агенты согласовывают план…');
    let neg;
    try {
      neg = await withRetry(() => api('negotiate', { prompt, mode: state.mode, files }));
    } finally {
      status.remove();
    }
    setBadge(neg.mock);

    for (const m of neg.messages) {
      addMessage({ kind: 'agent', agent: m.agent, role: m.role, text: m.text });
      if (!reduceMotion()) await sleep(380);
    }
    const agreement = neg.agreement;
    renderTeam(agreement);
    ping('team');

    // 2. Параллельное исполнение
    addMessage({ kind: 'system', text: `Договорились. В работе ${agreement.tasks.length} файла(ов) параллельно.` });
    const results = await Promise.all(
      agreement.tasks.map(async (task) => {
        setTaskState(task.id, 'running');
        try {
          const r = await withRetry(() => api('execute_task', { prompt, agreement, task, files }));
          setTaskState(task.id, 'done', r.note || '');
          return { ok: true, ...r };
        } catch (e) {
          setTaskState(task.id, 'error', e.message);
          return { ok: false, agentName: task.agentName, filename: task.filename, error: e.message };
        }
      })
    );

    const good = results.filter((r) => r.ok);
    const failed = results.filter((r) => !r.ok);
    if (!good.length) throw new Error('Ни один агент не вернул результат. Подробности — во вкладке «Команда».');
    if (failed.length) {
      addMessage({ kind: 'error', text: 'Не справились: ' + failed.map((f) => `${f.agentName} (${f.filename})`).join(', ') + '. Судья соберёт то, что есть.' });
    }

    // 3. Судья
    setJudgeState('running');
    addStatus('Судья проверяет и собирает результат…').dataset.judge = '1';
    let artifacts;
    let report;
    try {
      const j = await api('judge_finalize', {
        prompt,
        agreement,
        results: good.map(({ agentName, role, outputTitle, filename, content }) => ({ agentName, role, outputTitle, filename, content })),
      });
      artifacts = j.artifacts;
      report = j.judgeReport;
      setJudgeState('done');
    } catch (e) {
      artifacts = good.map((r) => ({ filename: r.filename, language: langOf(r.filename), content: r.content, summary: r.outputTitle || '' }));
      report = `Судья недоступен (${e.message}). Показаны файлы агентов без финальной проверки.`;
      setJudgeState('error', e.message);
    }
    $$('.msg.system[data-judge]').forEach((n) => n.remove());

    renderArtifacts(artifacts, report);
    addMessage({ kind: 'system', text: `Готово: ${artifacts.length} файл(ов) во вкладке «Файлы / Код».` });
    ping('files');
    if (isMobile()) showTab('files');
  }

  function resetResults() {
    taskEls = {};
    judgeEls = null;
    teamEl.innerHTML = '<div class="empty-state small"><p class="empty-text">Команда появится после согласования плана.</p></div>';
    artifactsEl.innerHTML = '<div class="empty-state small"><p class="empty-text">Здесь появятся готовые файлы от Судьи.</p></div>';
  }

  composer.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.busy) return;
    const prompt = promptEl.value.trim();
    if (!prompt) {
      promptEl.classList.add('flash');
      promptEl.focus();
      return;
    }
    const files = state.files.map((f) => ({ name: f.name, content: f.content }));
    const attached = state.files.length ? ` (файлов: ${state.files.length})` : '';
    addMessage({ kind: 
