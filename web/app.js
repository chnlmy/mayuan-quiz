(() => {
  'use strict';

  const LETTERS = 'ABCDE';
  const IDB_NAME = 'mayuan_quiz_offline_v1';
  const IDB_STORE = 'kv';
  const IDB_KEY = 'state';
  const LS_FALLBACK_KEY = 'mayuan_quiz_state_fallback_v2';
  const IOS_HINT_DISMISSED_KEY = 'mayuan_quiz_ios_hint_dismissed_v1';

  // Runtime storage mode: 'server' (local desktop server.py) | 'offline' (IndexedDB + localStorage PWA)
  let storageMode = 'offline';
  let swReady = false;
  let idbPromise = null;

  // Data state
  let builtinBanks = [];
  let state = {
    version: 2,
    activeBankId: 'mayuan_single',
    customBanks: [],
    progress: {},
    wrongBook: {},
  };

  // UI state (not persisted in state.json)
  let appMode = 'quiz'; // 'quiz' | 'wrong'
  let quizWrongOnly = false;
  let viewList = [];
  let cursor = 0;
  let picked = new Set();

  // Wrong book UI state
  let wrongView = 'redo'; // 'redo' | 'list' | 'mastered'
  let wrongFilter = 'all'; // 'all' | 'single' | 'multi' | 'judge'
  let wrongSort = 'order'; // 'order' | 'random' | 'freq'
  let randomSeedOrder = []; // cached shuffled keys for 'random' sort
  let redoSession = {
    keys: [],
    cursor: 0,
    sessionAnswers: {}, // { [key]: { choice, correct } }
    picked: new Set(),
  };

  // Pending backup import payload
  let pendingBackupData = null;

  // Save queue state
  let saveInFlight = false;
  let saveQueued = false;
  let lastSavedAt = null;
  let lastSaveFailed = false;

  // Confirm arming timers
  const armedTimers = new WeakMap();

  const $ = (id) => document.getElementById(id);

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  function toast(msg, duration = 2400) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(t._t);
    t._t = setTimeout(() => t.classList.remove('show'), duration);
  }

  function allBanks() {
    return [...builtinBanks, ...(state.customBanks || [])];
  }

  function getBankById(id) {
    return allBanks().find((b) => b.id === id) || null;
  }

  function currentBank() {
    return getBankById(state.activeBankId) || allBanks()[0] || null;
  }

  function ensureProgress(bankId) {
    if (!state.progress || typeof state.progress !== 'object') state.progress = {};
    if (!state.progress[bankId]) {
      state.progress[bankId] = { answers: {}, current: 0 };
    }
    if (!state.progress[bankId].answers || typeof state.progress[bankId].answers !== 'object') {
      state.progress[bankId].answers = {};
    }
    return state.progress[bankId];
  }

  function cleanAnswer(ans) {
    return String(ans || '').toUpperCase().replace(/[^A-E]/g, '');
  }

  function isMultiQuestion(q) {
    return cleanAnswer(q?.answer).length > 1;
  }

  function isJudgeBank(b) {
    return b && b.type === 'judge';
  }

  function questionTypeOf(b, q) {
    if (isJudgeBank(b)) return 'judge';
    if (b && b.type === 'multi') return 'multi';
    if (b && b.type === 'single') return 'single';
    return isMultiQuestion(q) ? 'multi' : 'single';
  }

  function isMultiOf(b, q) {
    return questionTypeOf(b, q) === 'multi';
  }

  function typeLabel(type) {
    if (type === 'judge') return '判断题';
    if (type === 'multi') return '多选题';
    return '单选题';
  }

  function formatChoice(b, choice) {
    const c = cleanAnswer(choice);
    if (isJudgeBank(b)) {
      return [...c].map((ch) => (ch === 'A' ? '正确' : ch === 'B' ? '错误' : ch)).join('');
    }
    return c;
  }

  function wrongKey(bankId, qIndex) {
    return `${bankId}::${qIndex}`;
  }

  function formatTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function formatDateTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  // ---------- Dual-Mode Storage & Persistence ----------

  function isLoopbackHost() {
    const h = location.hostname;
    return h === '127.0.0.1' || h === 'localhost';
  }

  async function detectStorageMode() {
    if (!isLoopbackHost()) {
      return 'offline';
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 1000) : null;
    try {
      const resp = await fetch('/api/health', {
        method: 'GET',
        cache: 'no-store',
        signal: controller ? controller.signal : undefined,
      });
      if (resp.ok) {
        const data = await resp.json().catch(() => null);
        if (data && data.ok === true) {
          return 'server';
        }
      }
    } catch (_err) {
      // Static hosting on loopback or server not running -> offline mode
    } finally {
      if (timer) clearTimeout(timer);
    }
    return 'offline';
  }

  function openOfflineDB() {
    if (idbPromise) return idbPromise;
    if (typeof indexedDB === 'undefined') {
      return Promise.reject(new Error('浏览器不支持 IndexedDB'));
    }
    idbPromise = new Promise((resolve, reject) => {
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          idbPromise = null;
          reject(req.error || new Error('IndexedDB 打开失败'));
        };
        req.onblocked = () => {
          idbPromise = null;
          reject(new Error('IndexedDB 被占用'));
        };
      } catch (err) {
        idbPromise = null;
        reject(err);
      }
    });
    return idbPromise;
  }

  async function readOfflineIDB() {
    try {
      const db = await openOfflineDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const store = tx.objectStore(IDB_STORE);
        const req = store.get(IDB_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error || new Error('IndexedDB 读取失败'));
      });
    } catch (_err) {
      return null;
    }
  }

  async function writeOfflineIDB(record) {
    const db = await openOfflineDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      store.put(record, IDB_KEY);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || new Error('IndexedDB 写入失败'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB 写入中止'));
    });
  }

  function readOfflineLocalStorage() {
    try {
      const raw = localStorage.getItem(LS_FALLBACK_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_err) {
      return null;
    }
  }

  function writeOfflineLocalStorage(record) {
    try {
      localStorage.setItem(LS_FALLBACK_KEY, JSON.stringify(record));
      return true;
    } catch (_err) {
      return false;
    }
  }

  function recordTimestamp(rec) {
    if (!rec || typeof rec !== 'object') return 0;
    const t = Number(rec.savedAt ?? rec.updatedAt ?? 0);
    return Number.isFinite(t) ? t : 0;
  }

  async function loadOfflineState() {
    const [idbRec, lsRec] = await Promise.all([
      readOfflineIDB(),
      Promise.resolve(readOfflineLocalStorage()),
    ]);
    if (idbRec && lsRec) {
      const lsTs = recordTimestamp(lsRec);
      const idbTs = recordTimestamp(idbRec);
      if (lsTs > idbTs) {
        writeOfflineIDB(lsRec).catch(() => {});
        return lsRec;
      }
      return idbRec;
    }
    if (lsRec && !idbRec) {
      writeOfflineIDB(lsRec).catch(() => {});
      return lsRec;
    }
    return idbRec || null;
  }

  async function persistOfflineState(payload) {
    const savedAt = Date.now();
    const record = {
      ...payload,
      updatedAt: savedAt,
      savedAt,
    };
    const lsOk = writeOfflineLocalStorage(record);
    let idbOk = false;
    let idbErr = null;
    try {
      await writeOfflineIDB(record);
      idbOk = true;
    } catch (err) {
      idbErr = err;
    }
    if (!idbOk && !lsOk) {
      throw idbErr || new Error('离线存储写入失败');
    }
    return savedAt;
  }

  function requestPersistentStorage() {
    try {
      if (navigator.storage && typeof navigator.storage.persist === 'function') {
        navigator.storage.persist().catch(() => {});
      }
    } catch (_err) {
      // ignore
    }
  }

  async function unregisterLegacyServiceWorkers() {
    if (!('serviceWorker' in navigator)) return;
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    } catch (_err) {
      // ignore
    }
  }

  async function setupOfflineServiceWorker() {
    const pill = $('offlineStatusPill');
    const text = $('offlineStatusText');
    if (!pill || !text) return;
    pill.classList.remove('hidden');

    const refreshOfflineBadge = () => {
      pill.classList.remove('ready', 'offline-now');
      if (swReady) {
        pill.classList.add('ready');
        if (navigator.onLine === false) {
          pill.classList.add('offline-now');
          text.textContent = '已断网 · 可断网离线使用';
        } else {
          text.textContent = '可断网离线使用';
        }
      } else if (navigator.onLine === false) {
        pill.classList.add('offline-now');
        text.textContent = '当前离线';
      } else {
        text.textContent = '离线缓存准备中…';
      }
    };

    window.addEventListener('online', refreshOfflineBadge);
    window.addEventListener('offline', refreshOfflineBadge);
    refreshOfflineBadge();

    if (!('serviceWorker' in navigator)) {
      text.textContent = '本机离线存储';
      return;
    }

    try {
      await navigator.serviceWorker.register('./sw.js', { scope: './' });
      await navigator.serviceWorker.ready;
      swReady = true;
      refreshOfflineBadge();
    } catch (_err) {
      text.textContent = '本机离线存储';
    }
  }

  function isIosSafariNonStandalone() {
    const ua = navigator.userAgent || '';
    const isIOS =
      /iPhone|iPad|iPod/i.test(ua) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isStandalone =
      window.navigator.standalone === true ||
      Boolean(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
    const isSafari = /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);
    return isIOS && isSafari && !isStandalone;
  }

  function setupIosInstallBanner() {
    const banner = $('iosInstallBanner');
    const dismissBtn = $('dismissIosBannerBtn');
    if (!banner || !dismissBtn) return;

    let dismissed = false;
    try {
      dismissed = localStorage.getItem(IOS_HINT_DISMISSED_KEY) === '1';
    } catch (_err) {
      dismissed = false;
    }

    if (storageMode === 'offline' && !dismissed && isIosSafariNonStandalone()) {
      banner.classList.remove('hidden');
    }

    dismissBtn.addEventListener('click', () => {
      banner.classList.add('hidden');
      try {
        localStorage.setItem(IOS_HINT_DISMISSED_KEY, '1');
      } catch (_err) {
        // ignore
      }
    });
  }

  function savedLabelForMode(ts) {
    const base = storageMode === 'server' ? '已保存到本机文件' : '已保存到本机离线存储';
    return ts ? `${base} ${formatTime(ts)}` : base;
  }

  function updateSaveStatus(kind, text) {
    const pill = $('saveStatusBtn');
    const label = $('saveStatusText');
    pill.classList.remove('saved', 'saving', 'error');
    pill.classList.add(kind);
    label.textContent = text;
  }

  function serializeStateForSave() {
    return {
      version: 2,
      activeBankId: state.activeBankId || 'mayuan_single',
      customBanks: Array.isArray(state.customBanks) ? state.customBanks : [],
      progress: state.progress || {},
      wrongBook: state.wrongBook || {},
    };
  }

  async function flushSaveQueue() {
    if (saveInFlight) {
      saveQueued = true;
      return;
    }
    saveInFlight = true;
    saveQueued = false;
    updateSaveStatus('saving', '保存中…');

    try {
      const payload = serializeStateForSave();
      if (storageMode === 'server') {
        const resp = await fetch('/api/state', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify(payload),
          cache: 'no-store',
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.ok) {
          throw new Error(data.error || `HTTP ${resp.status}`);
        }
        lastSavedAt = data.savedAt || Date.now();
      } else {
        lastSavedAt = await persistOfflineState(payload);
      }
      lastSaveFailed = false;
      updateSaveStatus('saved', savedLabelForMode(lastSavedAt));
    } catch (err) {
      lastSaveFailed = true;
      updateSaveStatus('error', '保存失败 · 点击重试');
      const hint = storageMode === 'server' ? '请检查本地服务是否运行' : '请检查浏览器存储权限或可用空间';
      toast(`保存失败：${err.message || hint}`, 3500);
    } finally {
      saveInFlight = false;
      if (saveQueued) {
        flushSaveQueue();
      }
    }
  }

  function saveState() {
    flushSaveQueue();
  }

  // ---------- Wrong-Book Core Business Rules ----------

  function recordWrongAnswer(bankId, qIndex, choice, isRedo) {
    const key = wrongKey(bankId, qIndex);
    const now = Date.now();
    if (!state.wrongBook || typeof state.wrongBook !== 'object') state.wrongBook = {};
    const existing = state.wrongBook[key];
    if (!existing) {
      state.wrongBook[key] = {
        bankId,
        qIndex,
        wrongCount: 1,
        redoCorrectCount: 0,
        lastWrongChoice: choice,
        firstWrongAt: now,
        lastWrongAt: now,
        lastRedoAt: isRedo ? now : null,
        mastered: false,
        masteredAt: null,
      };
    } else {
      existing.wrongCount = (Number(existing.wrongCount) || 0) + 1;
      existing.lastWrongChoice = choice;
      existing.lastWrongAt = now;
      if (isRedo) existing.lastRedoAt = now;
      if (existing.mastered) {
        existing.mastered = false;
        existing.masteredAt = null;
      }
    }
  }

  function recordRedoCorrect(bankId, qIndex) {
    // Rule 2: Never auto-remove or auto-master; only increment redoCorrectCount and update lastRedoAt.
    const key = wrongKey(bankId, qIndex);
    const existing = state.wrongBook?.[key];
    if (!existing) return;
    existing.redoCorrectCount = (Number(existing.redoCorrectCount) || 0) + 1;
    existing.lastRedoAt = Date.now();
  }

  function markMastered(key) {
    const rec = state.wrongBook?.[key];
    if (!rec) return;
    rec.mastered = true;
    rec.masteredAt = Date.now();
    saveState();
  }

  function restoreFromMastered(key) {
    const rec = state.wrongBook?.[key];
    if (!rec) return;
    rec.mastered = false;
    rec.masteredAt = null;
    saveState();
  }

  function resolveWrongEntries({ mastered = false, filter = 'all' } = {}) {
    const banks = allBanks();
    const bankOrder = new Map(banks.map((b, idx) => [b.id, idx]));
    const bankMap = new Map(banks.map((b) => [b.id, b]));

    const items = [];
    for (const [key, rec] of Object.entries(state.wrongBook || {})) {
      if (!rec || Boolean(rec.mastered) !== Boolean(mastered)) continue;
      const b = bankMap.get(rec.bankId);
      if (!b) continue;
      const qi = Number(rec.qIndex);
      const q = b.questions?.[qi];
      if (!q) continue;
      const qType = questionTypeOf(b, q);
      if (filter !== 'all' && qType !== filter) continue;
      items.push({
        key,
        rec,
        bank: b,
        bankOrder: bankOrder.get(b.id) ?? 999,
        qIndex: qi,
        question: q,
        qType,
      });
    }
    return items;
  }

  function sortWrongItems(items, sortMode) {
    const list = items.slice();
    if (sortMode === 'freq') {
      list.sort((a, b) => {
        const diffCount = (b.rec.wrongCount || 0) - (a.rec.wrongCount || 0);
        if (diffCount !== 0) return diffCount;
        const diffTime = (b.rec.lastWrongAt || 0) - (a.rec.lastWrongAt || 0);
        if (diffTime !== 0) return diffTime;
        if (a.bankOrder !== b.bankOrder) return a.bankOrder - b.bankOrder;
        return a.qIndex - b.qIndex;
      });
      return list;
    }

    if (sortMode === 'random') {
      const rank = new Map(randomSeedOrder.map((k, i) => [k, i]));
      const missing = list.filter((item) => !rank.has(item.key));
      if (missing.length) {
        shuffleInPlace(missing);
        for (const item of missing) {
          rank.set(item.key, randomSeedOrder.length);
          randomSeedOrder.push(item.key);
        }
      }
      list.sort((a, b) => (rank.get(a.key) ?? 999999) - (rank.get(b.key) ?? 999999));
      return list;
    }

    // Default: 'order' (bank order -> original question index)
    list.sort((a, b) => {
      if (a.bankOrder !== b.bankOrder) return a.bankOrder - b.bankOrder;
      return a.qIndex - b.qIndex;
    });
    return list;
  }

  function shuffleInPlace(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  function refreshRandomOrder() {
    const allKeys = Object.keys(state.wrongBook || {});
    randomSeedOrder = shuffleInPlace(allKeys.slice());
  }

  function updateWrongCounters() {
    const activeItems = resolveWrongEntries({ mastered: false, filter: 'all' });
    const masteredItems = resolveWrongEntries({ mastered: true, filter: 'all' });

    const badge = $('wrongBadge');
    badge.textContent = String(activeItems.length);
    badge.classList.toggle('zero', activeItems.length === 0);

    $('wrongListCount').textContent = String(activeItems.length);
    $('masteredCount').textContent = String(masteredItems.length);
    $('wrongSummaryTag').textContent = `待攻克 ${activeItems.length} 题`;
    $('wrongMasteredStat').textContent = `已掌握 ${masteredItems.length} 题`;
  }

  // ---------- Quiz Mode (Fixed buildView) ----------

  function buildQuizView() {
    const b = currentBank();
    if (!b || !b.questions.length) {
      viewList = [];
      cursor = 0;
      picked = new Set();
      return;
    }
    const p = ensureProgress(b.id);
    const all = b.questions.map((_, i) => i);

    if (quizWrongOnly) {
      const wrong = all.filter((i) => p.answers[i] && !p.answers[i].correct);
      if (wrong.length) {
        viewList = wrong;
      } else {
        quizWrongOnly = false;
        viewList = all;
      }
    } else {
      viewList = all;
    }

    // Fixed bug from original site: p.current stores question index (qi),
    // so map it back to viewList index instead of clamping directly.
    const savedQi = Number(p.current) || 0;
    const foundIdx = viewList.indexOf(savedQi);
    cursor = foundIdx >= 0 ? foundIdx : 0;
    picked = new Set();
  }

  function renderBankStrip() {
    const strip = $('bankStrip');
    const banks = allBanks();
    strip.innerHTML = banks.map((b) => {
      const active = b.id === state.activeBankId ? 'active' : '';
      return `<button class="bank-pill ${active}" data-bank-pill="${esc(b.id)}" type="button">${esc(b.name)} (${b.questions.length})</button>`;
    }).join('');
    strip.querySelectorAll('[data-bank-pill]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.bankPill;
        if (id === state.activeBankId) return;
        state.activeBankId = id;
        quizWrongOnly = false;
        saveState();
        buildQuizView();
        render();
      });
    });
  }

  function renderQuiz() {
    renderBankStrip();
    const b = currentBank();
    const bar = $('progressBar');
    const card = $('quizCard');

    if (!b || !b.questions.length) {
      $('bankTitle').textContent = '暂无题库';
      $('topTag').textContent = '空';
      $('topStat').textContent = '已答 0/0';
      bar.style.width = '0%';
      $('metaLeft').textContent = '';
      $('metaRight').textContent = '';
      card.innerHTML = '<div class="empty-box"><div class="empty-title">暂无题目</div><div>点击右上角「题库/数据」导入题目</div></div>';
      $('quizNav').classList.add('hidden');
      return;
    }

    $('quizNav').classList.remove('hidden');
    const p = ensureProgress(b.id);
    const total = b.questions.length;
    const answeredList = Object.values(p.answers);
    const answered = answeredList.length;
    const correctCount = answeredList.filter((a) => a.correct).length;

    const qi = viewList[cursor];
    const q = b.questions[qi];
    const rec = p.answers[qi];
    const ans = cleanAnswer(q.answer);
    const qType = questionTypeOf(b, q);
    const multi = qType === 'multi';
    const wbRec = state.wrongBook?.[wrongKey(b.id, qi)];

    $('bankTitle').textContent = b.name;
    $('topTag').textContent = typeLabel(qType);
    $('topStat').textContent = `已答 ${answered}/${total}`;
    bar.style.width = `${total ? (answered / total * 100).toFixed(1) : 0}%`;
    $('metaLeft').textContent = `第 ${cursor + 1} / ${viewList.length} 题${quizWrongOnly ? ' · 仅看本库错题' : ''}`;
    $('metaRight').innerHTML = answered
      ? `正确率 <b>${Math.round(correctCount / answered * 100)}%</b>（${correctCount}/${answered}）`
      : '开始作答吧';

    let html = `<div class="qhead">
      <span class="type-tag">${typeLabel(qType)}</span>
      <span class="qno">第 ${qi + 1} 题</span>
      ${wbRec && !wbRec.mastered ? `<span class="wrong-stat-tag">错题本 · 错 ${wbRec.wrongCount} 次</span>` : ''}
      <span class="qhint">${isJudgeBank(b) ? '判断正误' : (multi ? '请选择所有正确选项' : '选择一个选项')}</span>
    </div>`;

    html += `<div class="qtext">${esc(q.q)}</div><div class="opts">`;
    q.options.forEach((opt, idx) => {
      const L = LETTERS[idx];
      let cls = 'opt';
      let tag = '';
      if (rec) {
        const isA = ans.includes(L);
        const isC = rec.choice.includes(L);
        if (isA) cls += ' correct';
        else if (isC) cls += ' wrong';
        else cls += ' dim';
        if (isA) tag = '<span class="tag">✓ 正确答案</span>';
        else if (isC) tag = `<span class="tag">✗ ${multi ? '你多选了' : '你的选择'}</span>`;
      } else if (picked.has(L)) {
        cls += ' picked';
      }
      html += `<button class="${cls}" data-choice="${L}" type="button" ${rec ? 'disabled' : ''}>
        <span class="key">${L}</span>
        <span class="val">${esc(opt)}</span>
        ${tag}
      </button>`;
    });
    html += '</div>';

    if (!rec) {
      const pickedStr = [...picked].sort().join('');
      html += `<button class="submit" id="submitBtn" type="button" ${picked.size ? '' : 'disabled'}>提交答案${picked.size ? `（已选 ${pickedStr}）` : ''}</button>`;
    } else {
      const ok = rec.correct;
      html += `<div class="result ${ok ? 'ok' : 'no'}">
        <b>${ok ? '✓ 回答正确' : '✗ 回答错误'}</b>
        　正确答案：${formatChoice(b, ans)}　你的选择：${formatChoice(b, rec.choice)}`;
      if (!ok && multi) {
        const missed = [...ans].filter((c) => !rec.choice.includes(c));
        const extra = [...rec.choice].filter((c) => !ans.includes(c));
        if (missed.length) html += `<div class="line">漏选：${missed.join('、')}</div>`;
        if (extra.length) html += `<div class="line">多选：${extra.join('、')}</div>`;
      }
      if (!ok) {
        html += `<div class="sub-note">已自动收录至错题本（累计错 ${wbRec?.wrongCount || 1} 次）</div>`;
      }
      if (q.explain) {
        html += `<div class="line">解析：${esc(q.explain)}</div>`;
      }
      html += '</div>';
      html += `<div class="card-footer-link">
        <button class="retry" id="retryBtn" type="button">重新作答本题</button>
      </div>`;
    }

    card.innerHTML = html;
    card.querySelectorAll('[data-choice]').forEach((btn) => {
      btn.addEventListener('click', () => toggleQuizChoice(btn.dataset.choice));
    });
    const submitBtn = $('submitBtn');
    if (submitBtn) submitBtn.addEventListener('click', submitQuizAnswer);
    const retryBtn = $('retryBtn');
    if (retryBtn) {
      retryBtn.addEventListener('click', () => {
        delete p.answers[qi];
        picked = new Set();
        saveState();
        renderQuiz();
      });
    }

    $('prevBtn').disabled = cursor <= 0;
    $('nextBtn').disabled = cursor >= viewList.length - 1;
    $('nextBtn').textContent = cursor >= viewList.length - 1 ? '已是最后一题' : '下一题 →';
    $('wrongModeBtn').textContent = quizWrongOnly ? '退出仅看错题（显示全部）' : '只看本库错题';
    $('sheetSub').textContent = `${b.name} · 共 ${viewList.length} 题`;
    renderQuizNums();
  }

  function renderQuizNums() {
    const b = currentBank();
    if (!b) return;
    const p = ensureProgress(b.id);
    const box = $('nums');
    box.innerHTML = viewList.map((qi, idx) => {
      const r = p.answers[qi];
      const cls = r ? (r.correct ? 'ok' : 'no') : '';
      return `<button class="num ${cls} ${idx === cursor ? 'cur' : ''}" data-idx="${idx}" type="button">${qi + 1}</button>`;
    }).join('');
    box.querySelectorAll('[data-idx]').forEach((el) => {
      el.addEventListener('click', () => {
        goQuiz(Number(el.dataset.idx));
        $('sheet').classList.remove('show');
      });
    });
  }

  function toggleQuizChoice(L) {
    const b = currentBank();
    if (!b) return;
    const p = ensureProgress(b.id);
    const qi = viewList[cursor];
    if (p.answers[qi]) return;
    const q = b.questions[qi];
    if (!isMultiOf(b, q)) {
      picked = picked.has(L) ? new Set() : new Set([L]);
    } else if (picked.has(L)) {
      picked.delete(L);
    } else {
      picked.add(L);
    }
    renderQuiz();
  }

  function submitQuizAnswer() {
    if (!picked.size) return;
    const b = currentBank();
    if (!b) return;
    const p = ensureProgress(b.id);
    const qi = viewList[cursor];
    if (p.answers[qi]) return;

    const q = b.questions[qi];
    const choice = [...picked].sort().join('');
    const ans = cleanAnswer(q.answer);
    const correct = choice === ans;

    p.answers[qi] = { choice, correct, updatedAt: Date.now() };
    if (!correct) {
      recordWrongAnswer(b.id, qi, choice, false);
    }
    // Note: if correct in normal quiz, NEVER auto-remove from wrongBook and do not touch redoCorrectCount.
    saveState();
    updateWrongCounters();
    renderQuiz();
  }

  function goQuiz(idx) {
    if (!viewList.length) return;
    cursor = Math.max(0, Math.min(idx, viewList.length - 1));
    const b = currentBank();
    if (b) {
      ensureProgress(b.id).current = viewList[cursor];
    }
    picked = new Set();
    saveState();
    renderQuiz();
  }

  // ---------- Wrong-Book Mode ----------

  function buildRedoSession(focusKey = null) {
    const items = sortWrongItems(
      resolveWrongEntries({ mastered: false, filter: wrongFilter }),
      wrongSort
    );
    const keys = items.map((x) => x.key);
    let nextCursor = 0;
    if (focusKey) {
      const idx = keys.indexOf(focusKey);
      if (idx >= 0) nextCursor = idx;
    }
    redoSession = {
      keys,
      cursor: nextCursor,
      sessionAnswers: {},
      picked: new Set(),
    };
  }

  function getRedoItemByKey(key) {
    const rec = state.wrongBook?.[key];
    if (!rec) return null;
    const b = getBankById(rec.bankId);
    if (!b) return null;
    const q = b.questions?.[rec.qIndex];
    if (!q) return null;
    return {
      key,
      rec,
      bank: b,
      qIndex: rec.qIndex,
      question: q,
      qType: questionTypeOf(b, q),
    };
  }

  function renderWrongToolbarState() {
    document.querySelectorAll('#wrongViewTabs [data-view]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === wrongView);
    });
    document.querySelectorAll('#wrongFilterGroup [data-filter]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.filter === wrongFilter);
    });
    $('wrongSortSelect').value = wrongSort;
    $('reshuffleBtn').classList.toggle('hidden', wrongSort !== 'random');

    $('wrongRedoPane').classList.toggle('hidden', wrongView !== 'redo');
    $('wrongListPane').classList.toggle('hidden', wrongView === 'redo');
  }

  function renderWrongMode() {
    updateWrongCounters();
    renderWrongToolbarState();

    if (wrongView === 'redo') {
      renderWrongRedo();
    } else {
      renderWrongList(wrongView === 'mastered');
    }
  }

  function renderWrongRedo() {
    // Prune keys that are no longer valid unmastered items
    redoSession.keys = redoSession.keys.filter((k) => {
      const rec = state.wrongBook?.[k];
      return rec && !rec.mastered && getRedoItemByKey(k);
    });
    if (redoSession.cursor >= redoSession.keys.length) {
      redoSession.cursor = Math.max(0, redoSession.keys.length - 1);
    }

    const total = redoSession.keys.length;
    const answeredKeys = redoSession.keys.filter((k) => Boolean(redoSession.sessionAnswers[k]));
    const sessionCorrect = answeredKeys.filter((k) => redoSession.sessionAnswers[k].correct).length;

    $('wrongProgressBar').style.width = `${total ? (answeredKeys.length / total * 100).toFixed(1) : 0}%`;

    const card = $('wrongRedoCard');
    if (!total) {
      $('wrongMetaLeft').textContent = '当前筛选条件下没有待重做的错题';
      $('wrongMetaRight').textContent = '答错的题目会自动进入错题本';
      $('wrongNav').classList.add('hidden');
      $('wrongSheet').classList.remove('show');

      const totalUnmastered = resolveWrongEntries({ mastered: false, filter: 'all' }).length;
      const msg = totalUnmastered > 0
        ? '当前题型筛选下暂无错题，可切换为「全部」查看其他错题。'
        : '太棒了，目前没有待攻克的错题！继续去题库刷题巩固吧。';

      card.innerHTML = `<div class="empty-box">
        <div class="empty-title">${totalUnmastered > 0 ? '该筛选下暂无错题' : '错题本已清空 / 全部掌握'}</div>
        <div>${msg}</div>
        <div class="btn-row" style="justify-content:center;margin-top:14px">
          ${totalUnmastered > 0 ? '<button class="btn sec" id="resetWrongFilterBtn" type="button">查看全部错题</button>' : ''}
          <button class="btn" id="backToQuizBtn" type="button">返回题库刷题</button>
        </div>
      </div>`;

      const rf = $('resetWrongFilterBtn');
      if (rf) {
        rf.addEventListener('click', () => {
          wrongFilter = 'all';
          buildRedoSession();
          renderWrongMode();
        });
      }
      const bq = $('backToQuizBtn');
      if (bq) bq.addEventListener('click', () => switchMode('quiz'));
      return;
    }

    $('wrongNav').classList.remove('hidden');
    const key = redoSession.keys[redoSession.cursor];
    const item = getRedoItemByKey(key);
    const { bank: b, qIndex: qi, question: q, rec: wbRec, qType } = item;
    const multi = qType === 'multi';
    const ans = cleanAnswer(q.answer);
    const sessionAns = redoSession.sessionAnswers[key];

    $('wrongMetaLeft').textContent = `本轮重做 第 ${redoSession.cursor + 1} / ${total} 题 · 已答 ${answeredKeys.length}/${total}`;
    $('wrongMetaRight').innerHTML = answeredKeys.length
      ? `本轮答对 <b>${sessionCorrect}/${answeredKeys.length}</b> · 答对不自动移出`
      : '本轮干净作答，不提前暴露上次错答';

    let html = `<div class="qhead">
      <span class="source-tag">${esc(b.name)}</span>
      <span class="qno">原第 ${qi + 1} 题</span>
      <span class="type-tag">${typeLabel(qType)}</span>
      <span class="wrong-stat-tag">错 ${wbRec.wrongCount} 次 · 重做对 ${wbRec.redoCorrectCount || 0} 次</span>
      <span class="qhint">${isJudgeBank(b) ? '判断正误' : (multi ? '请选择所有正确选项' : '选择一个选项')}</span>
    </div>`;

    html += `<div class="qtext">${esc(q.q)}</div><div class="opts">`;
    q.options.forEach((opt, idx) => {
      const L = LETTERS[idx];
      let cls = 'opt';
      let tag = '';
      if (sessionAns) {
        const isA = ans.includes(L);
        const isC = sessionAns.choice.includes(L);
        if (isA) cls += ' correct';
        else if (isC) cls += ' wrong';
        else cls += ' dim';
        if (isA) tag = '<span class="tag">✓ 正确答案</span>';
        else if (isC) tag = `<span class="tag">✗ ${multi ? '你多选了' : '本次选择'}</span>`;
      } else if (redoSession.picked.has(L)) {
        cls += ' picked';
      }
      html += `<button class="${cls}" data-redo-choice="${L}" type="button" ${sessionAns ? 'disabled' : ''}>
        <span class="key">${L}</span>
        <span class="val">${esc(opt)}</span>
        ${tag}
      </button>`;
    });
    html += '</div>';

    if (!sessionAns) {
      const pickedStr = [...redoSession.picked].sort().join('');
      html += `<button class="submit" id="redoSubmitBtn" type="button" ${redoSession.picked.size ? '' : 'disabled'}>提交重做答案${redoSession.picked.size ? `（已选 ${pickedStr}）` : ''}</button>`;
      html += `<div class="card-footer-link">
        <span class="inline-note">提示：答对不会自动移出错题本</span>
        <button class="mini-btn green" id="redoMasterEarlyBtn" type="button">已掌握 / 移出</button>
      </div>`;
    } else {
      const ok = sessionAns.correct;
      html += `<div class="result ${ok ? 'ok' : 'no'}">
        <b>${ok ? '✓ 本次重做答对' : '✗ 本次重做答错'}</b>
        　正确答案：${formatChoice(b, ans)}　本次选择：${formatChoice(b, sessionAns.choice)}`;
      if (!ok && multi) {
        const missed = [...ans].filter((c) => !sessionAns.choice.includes(c));
        const extra = [...sessionAns.choice].filter((c) => !ans.includes(c));
        if (missed.length) html += `<div class="line">漏选：${missed.join('、')}</div>`;
        if (extra.length) html += `<div class="line">多选：${extra.join('、')}</div>`;
      }
      if (q.explain) {
        html += `<div class="line">解析：${esc(q.explain)}</div>`;
      }
      html += `<div class="sub-note">历史统计：累计错 ${wbRec.wrongCount} 次 · 重做答对 ${wbRec.redoCorrectCount || 0} 次${ok ? '（答对不自动移出，确认掌握后点击下方移出）' : '（已累加错次）'}</div>`;
      html += '</div>';

      html += `<div class="redo-actions">
        <button class="btn green" id="redoMasterBtn" type="button">标记已掌握并移出</button>
        <button class="btn sec" id="redoAgainBtn" type="button">再做一次本题</button>
        <button class="btn" id="redoNextInlineBtn" type="button">${redoSession.cursor < total - 1 ? '下一题 →' : '回到第 1 题'}</button>
      </div>`;
    }

    card.innerHTML = html;

    card.querySelectorAll('[data-redo-choice]').forEach((btn) => {
      btn.addEventListener('click', () => toggleRedoChoice(btn.dataset.redoChoice));
    });

    const subBtn = $('redoSubmitBtn');
    if (subBtn) subBtn.addEventListener('click', submitRedoAnswer);

    const handleMaster = () => {
      markMastered(key);
      delete redoSession.sessionAnswers[key];
      redoSession.keys = redoSession.keys.filter((k) => k !== key);
      if (redoSession.cursor >= redoSession.keys.length) {
        redoSession.cursor = Math.max(0, redoSession.keys.length - 1);
      }
      redoSession.picked = new Set();
      toast('已标记为「已掌握」并移出待攻克错题');
      renderWrongMode();
    };

    const masterBtn = $('redoMasterBtn');
    if (masterBtn) masterBtn.addEventListener('click', handleMaster);
    const masterEarlyBtn = $('redoMasterEarlyBtn');
    if (masterEarlyBtn) masterEarlyBtn.addEventListener('click', handleMaster);

    const againBtn = $('redoAgainBtn');
    if (againBtn) {
      againBtn.addEventListener('click', () => {
        delete redoSession.sessionAnswers[key];
        redoSession.picked = new Set();
        renderWrongRedo();
      });
    }

    const nextInlineBtn = $('redoNextInlineBtn');
    if (nextInlineBtn) {
      nextInlineBtn.addEventListener('click', () => {
        if (redoSession.cursor < redoSession.keys.length - 1) {
          goRedo(redoSession.cursor + 1);
        } else {
          goRedo(0);
        }
      });
    }

    $('wrongPrevBtn').disabled = redoSession.cursor <= 0;
    $('wrongNextBtn').disabled = redoSession.cursor >= total - 1;
    $('wrongNextBtn').textContent = redoSession.cursor >= total - 1 ? '已是最后一题' : '下一题 →';
    $('wrongSheetSub').textContent = `共 ${total} 题 · 本轮已答 ${answeredKeys.length}`;
    renderWrongNums();
  }

  function renderWrongNums() {
    const box = $('wrongNums');
    box.innerHTML = redoSession.keys.map((key, idx) => {
      const item = getRedoItemByKey(key);
      const ans = redoSession.sessionAnswers[key];
      const cls = ans ? (ans.correct ? 'ok' : 'no') : '';
      const numLabel = item ? item.qIndex + 1 : idx + 1;
      const title = item ? `${item.bank.name} 第${item.qIndex + 1}题` : '';
      return `<button class="num ${cls} ${idx === redoSession.cursor ? 'cur' : ''}" data-widx="${idx}" title="${esc(title)}" type="button">${numLabel}</button>`;
    }).join('');
    box.querySelectorAll('[data-widx]').forEach((el) => {
      el.addEventListener('click', () => {
        goRedo(Number(el.dataset.widx));
        $('wrongSheet').classList.remove('show');
      });
    });
  }

  function toggleRedoChoice(L) {
    if (!redoSession.keys.length) return;
    const key = redoSession.keys[redoSession.cursor];
    if (redoSession.sessionAnswers[key]) return;
    const item = getRedoItemByKey(key);
    if (!item) return;

    if (item.qType !== 'multi') {
      redoSession.picked = redoSession.picked.has(L) ? new Set() : new Set([L]);
    } else if (redoSession.picked.has(L)) {
      redoSession.picked.delete(L);
    } else {
      redoSession.picked.add(L);
    }
    renderWrongRedo();
  }

  function submitRedoAnswer() {
    if (!redoSession.picked.size || !redoSession.keys.length) return;
    const key = redoSession.keys[redoSession.cursor];
    if (redoSession.sessionAnswers[key]) return;
    const item = getRedoItemByKey(key);
    if (!item) return;

    const choice = [...redoSession.picked].sort().join('');
    const ans = cleanAnswer(item.question.answer);
    const correct = choice === ans;

    redoSession.sessionAnswers[key] = { choice, correct };
    if (correct) {
      recordRedoCorrect(item.bank.id, item.qIndex);
    } else {
      recordWrongAnswer(item.bank.id, item.qIndex, choice, true);
    }
    saveState();
    updateWrongCounters();
    renderWrongRedo();
  }

  function goRedo(idx) {
    if (!redoSession.keys.length) return;
    redoSession.cursor = Math.max(0, Math.min(idx, redoSession.keys.length - 1));
    redoSession.picked = new Set();
    renderWrongRedo();
  }

  function renderWrongList(isMastered) {
    const items = sortWrongItems(
      resolveWrongEntries({ mastered: isMastered, filter: wrongFilter }),
      wrongSort
    );

    const totalAll = resolveWrongEntries({ mastered: isMastered, filter: 'all' }).length;
    $('wrongProgressBar').style.width = isMastered ? '100%' : '0%';
    $('wrongMetaLeft').textContent = `${isMastered ? '已掌握列表' : '待攻克错题清单'} · 显示 ${items.length} 题`;
    $('wrongMetaRight').textContent = isMastered
      ? '随时可重新加入错题本复习'
      : '点击「去重做」直接定位本题练习';

    const container = $('wrongListContainer');
    if (!items.length) {
      container.innerHTML = `<div class="card"><div class="empty-box">
        <div class="empty-title">${isMastered ? '暂无已掌握的错题' : (totalAll > 0 ? '当前题型筛选下暂无错题' : '错题清单为空')}</div>
        <div>${isMastered ? '在错题重做或错题清单中手动标记「已掌握」后，题目会出现在这里。' : '答错的题目会自动汇总到这里，跨题库统一管理。'}</div>
      </div></div>`;
      return;
    }

    container.innerHTML = items.map((item) => {
      const { key, bank: b, qIndex: qi, question: q, rec, qType } = item;
      const lastChoice = rec.lastWrongChoice ? formatChoice(b, rec.lastWrongChoice) : '—';
      const stem = q.q.length > 110 ? `${q.q.slice(0, 110)}…` : q.q;
      const actions = isMastered
        ? `<button class="mini-btn primary" data-restore="${esc(key)}" type="button">重新加入错题本</button>`
        : `<button class="mini-btn primary" data-goto-redo="${esc(key)}" type="button">去重做</button>
           <button class="mini-btn green" data-master-key="${esc(key)}" type="button">已掌握 / 移出</button>`;

      return `<article class="wrong-item" data-wrong-key="${esc(key)}">
        <div class="wrong-item-top">
          <span class="source-tag">${esc(b.name)}</span>
          <span class="qno">第 ${qi + 1} 题</span>
          <span class="type-tag soft">${typeLabel(qType)}</span>
          <span class="wrong-stat-tag">错 ${rec.wrongCount} 次 · 重做对 ${rec.redoCorrectCount || 0} 次</span>
        </div>
        <div class="wrong-item-q">${esc(stem)}</div>
        <div class="wrong-item-meta">
          <span>最近错选：<b>${esc(lastChoice)}</b>${isMastered && rec.masteredAt ? ` · 掌握于 ${formatDateTime(rec.masteredAt)}` : ''}</span>
          <div class="wrong-item-actions">${actions}</div>
        </div>
      </article>`;
    }).join('');

    container.querySelectorAll('[data-goto-redo]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.gotoRedo;
        wrongView = 'redo';
        buildRedoSession(key);
        renderWrongMode();
      });
    });

    container.querySelectorAll('[data-master-key]').forEach((btn) => {
      btn.addEventListener('click', () => {
        markMastered(btn.dataset.masterKey);
        toast('已移入「已掌握」');
        renderWrongMode();
      });
    });

    container.querySelectorAll('[data-restore]').forEach((btn) => {
      btn.addEventListener('click', () => {
        restoreFromMastered(btn.dataset.restore);
        toast('已重新加入错题本（保留历史记录）');
        renderWrongMode();
      });
    });
  }

  // ---------- Mode Switching ----------

  function switchMode(mode) {
    appMode = mode;
    const isQuiz = mode === 'quiz';
    $('modeQuizBtn').classList.toggle('active', isQuiz);
    $('modeQuizBtn').setAttribute('aria-selected', String(isQuiz));
    $('modeWrongBtn').classList.toggle('active', !isQuiz);
    $('modeWrongBtn').setAttribute('aria-selected', String(!isQuiz));

    $('quizSubheader').classList.toggle('hidden', !isQuiz);
    $('quizSection').classList.toggle('hidden', !isQuiz);
    $('wrongSubheader').classList.toggle('hidden', isQuiz);
    $('wrongSection').classList.toggle('hidden', isQuiz);

    if (!isQuiz) {
      if (wrongSort === 'random' && !randomSeedOrder.length) {
        refreshRandomOrder();
      }
      buildRedoSession();
    } else {
      buildQuizView();
    }
    render();
  }

  function render() {
    updateWrongCounters();
    if (appMode === 'quiz') {
      renderQuiz();
    } else {
      renderWrongMode();
    }
  }

  // ---------- In-Page Two-Step Confirm Helper ----------

  function disarmButton(btn) {
    const timer = armedTimers.get(btn);
    if (timer) clearTimeout(timer);
    armedTimers.delete(btn);
    btn.classList.remove('armed');
    if (btn.dataset.label) btn.textContent = btn.dataset.label;
  }

  function armOrRun(btn, armedText, action) {
    if (!btn.classList.contains('armed')) {
      btn.classList.add('armed');
      btn.textContent = armedText;
      const t = setTimeout(() => disarmButton(btn), 6000);
      armedTimers.set(btn, t);
      return;
    }
    disarmButton(btn);
    action();
  }

  // ---------- Import Parser (Original Site Compatible) ----------

  function parseTextBank(text, name) {
    const qs = [];
    let cur = null;
    const optRe = /^\s*([A-Ea-e])\s*[.、．)）:：]\s*(.+)$/;
    const ansRe = /^\s*(?:【?\s*(?:参考)?(?:正确)?答案\s*】?\s*[:：]?\s*|答\s*[:：]\s*)([A-Ea-e，,、\s和]+)/;
    const expRe = /^\s*(?:【?\s*解析\s*】?\s*[:：]?\s*)(.+)$/;
    const numRe = /^\s*(?:[（(]?(\d+)[)）]?)\s*[.、．)）:：]\s*(.+)$/;

    function flush() {
      if (cur && cur.q && cur.options.length >= 2 && cur.answer) {
        const a = cleanAnswer(cur.answer);
        const max = LETTERS[cur.options.length - 1];
        if (a && [...a].every((c) => c <= max)) {
          qs.push({
            n: qs.length + 1,
            q: cur.q.trim(),
            options: cur.options,
            answer: a,
            explain: cur.explain.trim(),
          });
        }
      }
      cur = null;
    }

    for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      let m = line.match(optRe);
      if (m && cur) {
        cur.options.push(m[2].trim());
        continue;
      }
      m = line.match(ansRe);
      if (m && cur) {
        cur.answer = m[1].toUpperCase();
        continue;
      }
      m = line.match(expRe);
      if (m && cur) {
        cur.explain += (cur.explain ? '\n' : '') + m[1].trim();
        continue;
      }
      m = line.match(numRe);
      if (m) {
        flush();
        const stem = m[2].replace(/[（(]\s*[A-Ea-e]{1,5}\s*[)）]\s*[。.]?\s*$/, '').trim();
        cur = { q: stem, options: [], answer: '', explain: '' };
        const tail = m[2].match(/[（(]\s*([A-Ea-e]{1,5})\s*[)）]\s*[。.]?\s*$/);
        if (tail) cur.answer = tail[1].toUpperCase();
        continue;
      }
      if (cur && !cur.options.length) {
        cur.q += `\n${line}`;
      }
    }
    flush();

    return {
      id: `custom_${Date.now()}`,
      name: name || '导入题库',
      type: 'custom',
      builtin: false,
      questions: qs,
    };
  }

  function doImportCustomBank(text, name) {
    if (!text.trim()) {
      toast('请先粘贴题目内容');
      return;
    }
    let bankObj;
    const trimmed = text.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        let parsed = JSON.parse(trimmed);
        if (!Array.isArray(parsed) && Array.isArray(parsed.questions)) {
          parsed = parsed.questions;
        }
        if (!Array.isArray(parsed)) throw new Error('not array');
        const qs = parsed.map((x, idx) => {
          const opts = Array.isArray(x.options)
            ? x.options
            : ['A', 'B', 'C', 'D', 'E'].map((k) => x[k]).filter((v) => v != null);
          let a = x.answer;
          if (typeof a === 'number') a = LETTERS[a - 1] || String(a);
          return {
            n: x.n ?? idx + 1,
            q: String(x.q || x.question || '').trim(),
            options: opts.map(String),
            answer: cleanAnswer(a),
            explain: String(x.explain || ''),
          };
        }).filter((x) => x.q && x.options.length >= 2 && x.answer);

        bankObj = {
          id: `custom_${Date.now()}`,
          name: name || '导入题库',
          type: 'custom',
          builtin: false,
          questions: qs,
        };
      } catch (e) {
        toast('JSON 格式有误，请检查内容');
        return;
      }
    } else {
      bankObj = parseTextBank(trimmed, name);
    }

    if (!bankObj.questions.length) {
      toast('未识别到有效题目，请检查格式');
      return;
    }

    if (!Array.isArray(state.customBanks)) state.customBanks = [];
    state.customBanks.push(bankObj);
    state.activeBankId = bankObj.id;
    quizWrongOnly = false;
    ensureProgress(bankObj.id);
    saveState();

    $('bankName').value = '';
    $('bankText').value = '';
    switchMode('quiz');
    renderBankList();
    closeModal();
    toast(`已导入「${bankObj.name}」共 ${bankObj.questions.length} 题`);
  }

  function deleteCustomBank(bankId) {
    const target = (state.customBanks || []).find((b) => b.id === bankId);
    if (!target) return;

    // Rule 5: Remove custom bank, its progress, and all linked wrongBook entries.
    state.customBanks = state.customBanks.filter((b) => b.id !== bankId);
    if (state.progress) delete state.progress[bankId];
    if (state.wrongBook) {
      for (const [k, rec] of Object.entries(state.wrongBook)) {
        if (rec?.bankId === bankId || k.startsWith(`${bankId}::`)) {
          delete state.wrongBook[k];
        }
      }
    }
    if (state.activeBankId === bankId) {
      state.activeBankId = allBanks()[0]?.id || 'mayuan_single';
    }
    quizWrongOnly = false;
    saveState();
    buildQuizView();
    buildRedoSession();
    render();
    renderBankList();
    toast(`已删除「${target.name}」及其进度和错题`);
  }

  // ---------- Modal & Backup ----------

  function renderBankList() {
    const box = $('bankList');
    const banks = allBanks();
    box.innerHTML = banks.map((b) => {
      const done = Object.keys(ensureProgress(b.id).answers).length;
      const wrongCount = Object.values(state.wrongBook || {}).filter(
        (r) => r && r.bankId === b.id && !r.mastered
      ).length;
      const isActive = b.id === state.activeBankId;
      return `<div class="bank-item ${isActive ? 'active' : ''}">
        <div class="info">
          <div class="name">${esc(b.name)}</div>
          <div class="sub">${b.questions.length} 题 · 已答 ${done} · 错题 ${wrongCount}</div>
        </div>
        <button class="mini-btn ${isActive ? 'primary' : ''}" data-use-bank="${esc(b.id)}" type="button">${isActive ? '当前' : '切换'}</button>
        ${b.builtin ? '' : `<button class="mini-btn danger-confirm" data-del-bank="${esc(b.id)}" data-label="删除" type="button">删除</button>`}
      </div>`;
    }).join('');

    box.querySelectorAll('[data-use-bank]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeBankId = btn.dataset.useBank;
        quizWrongOnly = false;
        saveState();
        switchMode('quiz');
        renderBankList();
        closeModal();
      });
    });

    box.querySelectorAll('[data-del-bank]').forEach((btn) => {
      btn.addEventListener('click', () => {
        armOrRun(btn, '再点确认删除', () => deleteCustomBank(btn.dataset.delBank));
      });
    });
  }

  function exportBackup() {
    const savedAt = lastSavedAt || Date.now();
    const payload = {
      ...serializeStateForSave(),
      updatedAt: savedAt,
      exportedAt: new Date().toISOString(),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const fname = `mayuan-quiz-backup-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.json`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fname;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Delay revoke so iOS Safari does not abort the download.
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast(`已导出备份：${fname}`);
  }

  function validateBackupObject(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('备份文件必须是 JSON 对象');
    }
    if (obj.customBanks !== undefined && !Array.isArray(obj.customBanks)) {
      throw new Error('customBanks 字段格式无效');
    }
    if (obj.progress !== undefined && (typeof obj.progress !== 'object' || Array.isArray(obj.progress))) {
      throw new Error('progress 字段格式无效');
    }
    if (obj.wrongBook !== undefined && (typeof obj.wrongBook !== 'object' || Array.isArray(obj.wrongBook))) {
      throw new Error('wrongBook 字段格式无效');
    }
    const cleaned = {
      version: 2,
      activeBankId: typeof obj.activeBankId === 'string' && obj.activeBankId ? obj.activeBankId : 'mayuan_single',
      customBanks: Array.isArray(obj.customBanks) ? obj.customBanks : [],
      progress: obj.progress && typeof obj.progress === 'object' ? obj.progress : {},
      wrongBook: obj.wrongBook && typeof obj.wrongBook === 'object' ? obj.wrongBook : {},
    };
    return cleaned;
  }

  function openModal() {
    pendingBackupData = null;
    $('backupConfirmBox').classList.add('hidden');
    $('modal').classList.add('show');
    renderBankList();
  }

  function closeModal() {
    $('modal').classList.remove('show');
    pendingBackupData = null;
    $('backupConfirmBox').classList.add('hidden');
  }

  // ---------- Event Wiring ----------

  function wireEvents() {
    $('modeQuizBtn').addEventListener('click', () => switchMode('quiz'));
    $('modeWrongBtn').addEventListener('click', () => switchMode('wrong'));

    $('saveStatusBtn').addEventListener('click', () => {
      if (lastSaveFailed) saveState();
    });

    $('openManageBtn').addEventListener('click', openModal);
    $('closeModalBtn').addEventListener('click', closeModal);
    $('modal').addEventListener('click', (e) => {
      if (e.target.id === 'modal') closeModal();
    });

    // Quiz navigation
    $('prevBtn').addEventListener('click', () => goQuiz(cursor - 1));
    $('nextBtn').addEventListener('click', () => goQuiz(cursor + 1));
    $('gridBtn').addEventListener('click', () => $('sheet').classList.toggle('show'));

    $('wrongModeBtn').addEventListener('click', () => {
      const b = currentBank();
      if (!b) return;
      const p = ensureProgress(b.id);
      const wrong = b.questions.map((_, i) => i).filter((i) => p.answers[i] && !p.answers[i].correct);
      if (!quizWrongOnly && !wrong.length) {
        toast('当前题库目前还没有答错的题目');
        return;
      }
      quizWrongOnly = !quizWrongOnly;
      buildQuizView();
      renderQuiz();
    });

    // Reset current bank progress (Rule 4: NEVER touches wrongBook!)
    const handleResetProgress = (btn) => {
      armOrRun(btn, '再点一次确认清空进度', () => {
        const b = currentBank();
        if (!b) return;
        state.progress[b.id] = { answers: {}, current: 0 };
        quizWrongOnly = false;
        saveState();
        buildQuizView();
        render();
        renderBankList();
        toast(`「${b.name}」刷题进度已清空（错题本不受影响）`);
      });
    };
    $('resetProgressBtn').addEventListener('click', (e) => handleResetProgress(e.currentTarget));
    $('resetProgressBtn2').addEventListener('click', (e) => handleResetProgress(e.currentTarget));

    // Wrong-book view tabs
    document.querySelectorAll('#wrongViewTabs [data-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        wrongView = btn.dataset.view;
        if (wrongView === 'redo') {
          buildRedoSession();
        }
        renderWrongMode();
      });
    });

    // Wrong-book filter pills
    document.querySelectorAll('#wrongFilterGroup [data-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        wrongFilter = btn.dataset.filter;
        buildRedoSession();
        renderWrongMode();
      });
    });

    // Wrong-book sort select
    $('wrongSortSelect').addEventListener('change', (e) => {
      wrongSort = e.target.value;
      if (wrongSort === 'random') {
        refreshRandomOrder();
      }
      buildRedoSession();
      renderWrongMode();
    });

    $('reshuffleBtn').addEventListener('click', () => {
      refreshRandomOrder();
      buildRedoSession();
      renderWrongMode();
      toast('已重新洗牌');
    });

    // Clear entire wrong book (independent, in-page two-step confirm)
    $('clearWrongBookBtn').addEventListener('click', (e) => {
      armOrRun(e.currentTarget, '再点一次确认清空错题本', () => {
        state.wrongBook = {};
        randomSeedOrder = [];
        buildRedoSession();
        saveState();
        render();
        toast('错题本已清空');
      });
    });

    // Wrong-book redo navigation
    $('wrongPrevBtn').addEventListener('click', () => goRedo(redoSession.cursor - 1));
    $('wrongNextBtn').addEventListener('click', () => goRedo(redoSession.cursor + 1));
    $('wrongGridBtn').addEventListener('click', () => $('wrongSheet').classList.toggle('show'));

    // Import custom bank
    $('importTextBtn').addEventListener('click', () => {
      doImportCustomBank($('bankText').value, $('bankName').value.trim());
    });
    $('fileInput').addEventListener('change', (e) => {
      const f = e.target.files[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        const defaultName = f.name.replace(/\.[^.]+$/, '');
        doImportCustomBank(String(reader.result || ''), $('bankName').value.trim() || defaultName);
      };
      reader.readAsText(f, 'UTF-8');
      e.target.value = '';
    });

    // Export / Import JSON backup
    $('exportBackupBtn').addEventListener('click', exportBackup);
    $('importBackupInput').addEventListener('change', (e) => {
      const f = e.target.files[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result || ''));
          const validated = validateBackupObject(parsed);
          pendingBackupData = validated;
          const totalAnswers = Object.values(validated.progress).reduce(
            (sum, p) => sum + Object.keys(p?.answers || {}).length,
            0
          );
          const wrongCount = Object.values(validated.wrongBook).filter((r) => r && !r.mastered).length;
          const masteredCount = Object.values(validated.wrongBook).filter((r) => r && r.mastered).length;
          $('backupSummaryText').textContent =
            `即将导入备份：已答记录 ${totalAnswers} 条、待攻克错题 ${wrongCount} 道、已掌握 ${masteredCount} 道、自定义题库 ${validated.customBanks.length} 个。此操作将覆盖当前本地数据，是否确认？`;
          $('backupConfirmBox').classList.remove('hidden');
        } catch (err) {
          pendingBackupData = null;
          $('backupConfirmBox').classList.add('hidden');
          toast(`备份文件无效：${err.message || 'JSON 解析失败'}`, 3200);
        }
      };
      reader.readAsText(f, 'UTF-8');
      e.target.value = '';
    });

    $('confirmBackupBtn').addEventListener('click', () => {
      if (!pendingBackupData) return;
      state = pendingBackupData;
      pendingBackupData = null;
      if (!getBankById(state.activeBankId)) {
        state.activeBankId = allBanks()[0]?.id || 'mayuan_single';
      }
      quizWrongOnly = false;
      saveState();
      buildQuizView();
      buildRedoSession();
      render();
      renderBankList();
      closeModal();
      toast('已恢复 JSON 备份并保存到本地');
    });

    $('cancelBackupBtn').addEventListener('click', () => {
      pendingBackupData = null;
      $('backupConfirmBox').classList.add('hidden');
    });

    // Keyboard shortcuts
    document.addEventListener('keydown', (e) => {
      if ($('modal').classList.contains('show')) {
        if (e.key === 'Escape') closeModal();
        return;
      }
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;

      const k = e.key.toUpperCase();
      if (appMode === 'quiz') {
        const b = currentBank();
        const q = b?.questions?.[viewList[cursor]];
        if (!q) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          submitQuizAnswer();
          return;
        }
        if (e.key === 'ArrowLeft') {
          goQuiz(cursor - 1);
          return;
        }
        if (e.key === 'ArrowRight') {
          goQuiz(cursor + 1);
          return;
        }
        let L = null;
        if (LETTERS.includes(k) && k.length === 1) L = k;
        else if (/^[1-5]$/.test(k)) L = LETTERS[Number(k) - 1];
        if (L && LETTERS.indexOf(L) < q.options.length) {
          toggleQuizChoice(L);
        }
      } else if (appMode === 'wrong' && wrongView === 'redo') {
        if (!redoSession.keys.length) return;
        const item = getRedoItemByKey(redoSession.keys[redoSession.cursor]);
        if (!item) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          submitRedoAnswer();
          return;
        }
        if (e.key === 'ArrowLeft') {
          goRedo(redoSession.cursor - 1);
          return;
        }
        if (e.key === 'ArrowRight') {
          goRedo(redoSession.cursor + 1);
          return;
        }
        let L = null;
        if (LETTERS.includes(k) && k.length === 1) L = k;
        else if (/^[1-5]$/.test(k)) L = LETTERS[Number(k) - 1];
        if (L && LETTERS.indexOf(L) < item.question.options.length) {
          toggleRedoChoice(L);
        }
      }
    });

    // Best-effort flush if closing tab while save is pending
    window.addEventListener('pagehide', () => {
      if (storageMode === 'server') {
        if ((saveInFlight || saveQueued) && navigator.sendBeacon) {
          const blob = new Blob([JSON.stringify(serializeStateForSave())], {
            type: 'application/json; charset=utf-8',
          });
          navigator.sendBeacon('/api/state', blob);
        }
      } else if (saveInFlight || saveQueued) {
        const savedAt = Date.now();
        writeOfflineLocalStorage({
          ...serializeStateForSave(),
          updatedAt: savedAt,
          savedAt,
        });
      }
    });
  }

  // ---------- Bootstrap ----------

  async function init() {
    wireEvents();
    try {
      storageMode = await detectStorageMode();

      const footer = $('appFooter');
      if (storageMode === 'server') {
        unregisterLegacyServiceWorkers();
        if (footer) {
          footer.textContent = '本地自动保存至 data/state.json · A-E / 1-5 选择，Enter 提交，← → 翻页';
        }
      } else {
        requestPersistentStorage();
        setupOfflineServiceWorker();
        setupIosInstallBanner();
        if (footer) {
          footer.textContent = '本机离线存储（IndexedDB + 本地兜底）· 断网可继续刷题 · 支持 JSON 备份与电脑版互通';
        }
      }

      const banksPromise = fetch(
        './banks.json',
        storageMode === 'server' ? { cache: 'no-cache' } : {}
      ).then(async (resp) => {
        if (!resp.ok) throw new Error(`题库加载失败 (HTTP ${resp.status})`);
        return resp.json();
      });

      const statePromise =
        storageMode === 'server'
          ? fetch('/api/state', { cache: 'no-store' }).then(async (resp) => {
              if (!resp.ok) throw new Error(`状态加载失败 (HTTP ${resp.status})`);
              return resp.json();
            })
          : loadOfflineState();

      const [loadedBanks, loadedStateRaw] = await Promise.all([banksPromise, statePromise]);
      builtinBanks = loadedBanks;
      const loadedState = loadedStateRaw && typeof loadedStateRaw === 'object' ? loadedStateRaw : {};

      const recovered = Boolean(loadedState._corruptRecovered);
      const backupFile = loadedState._corruptBackup || '';

      state = {
        version: 2,
        activeBankId: loadedState.activeBankId || 'mayuan_single',
        customBanks: Array.isArray(loadedState.customBanks) ? loadedState.customBanks : [],
        progress: loadedState.progress && typeof loadedState.progress === 'object' ? loadedState.progress : {},
        wrongBook: loadedState.wrongBook && typeof loadedState.wrongBook === 'object' ? loadedState.wrongBook : {},
      };

      if (!getBankById(state.activeBankId)) {
        state.activeBankId = allBanks()[0]?.id || 'mayuan_single';
      }

      const loadedTs = recordTimestamp(loadedState) || null;
      lastSavedAt = loadedTs;
      updateSaveStatus('saved', savedLabelForMode(loadedTs));

      buildQuizView();
      render();

      if (recovered) {
        toast(`检测到损坏的状态文件，已自动备份为 ${backupFile} 并初始化`, 5000);
      }
    } catch (err) {
      updateSaveStatus('error', '加载失败');
      $('quizCard').innerHTML = `<div class="empty-box">
        <div class="empty-title">初始化失败</div>
        <div>${esc(err.message || String(err))}</div>
      </div>`;
    }
  }

  init();
})();
