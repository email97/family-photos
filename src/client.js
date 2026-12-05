(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const album = $('#album');
  const yearIndex = $('#year-index');
  const lb = $('#lightbox');
  let photos = [];
  let current = -1;

  const SOURCE_LABEL = {
    exif: '사진 속 촬영 정보로 정한 연도',
    ai: 'AI가 사진을 보고 추정한 연도',
    manual: '가족이 직접 고친 연도',
    unknown: '연도를 아직 모르는 사진',
  };

  const CONF = { low: '낮음', medium: '보통', high: '높음' };
  function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function dateLabel(p) {
    if (p.takenAt) { const [, m, d] = p.takenAt.slice(0, 10).split('-'); return `${+m}월 ${+d}일`; }
    return '';
  }
  function stamp(p) {
    if (p.yearSource === 'ai') return '<span class="stamp" title="AI 추정">추정</span>';
    if (p.yearSource === 'manual') return '<span class="stamp manual">고침</span>';
    return '';
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, { credentials: 'same-origin', ...opts });
    if (res.status === 401) { location.href = '/login'; throw new Error('unauthorized'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `오류 (${res.status})`);
    return data;
  }

  async function load() {
    const data = await api('/api/photos');
    photos = data.photos;
    render();
  }

  function groups() {
    const map = new Map();
    for (const p of photos) {
      const k = p.year ?? 'unknown';
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(p);
    }
    return [...map.entries()];
  }

  function render() {
    album.setAttribute('aria-busy', 'false');
    const total = photos.length;
    $('#issue-line').textContent = total ? `가족 사진첩 · ${total}장` : '가족 사진첩';
    if (!total) {
      album.innerHTML = `<div class="empty"><h2>아직 한 장도 붙어 있지 않아요.</h2>
        <p>휴대폰 앨범에서 여러 장을 한꺼번에 골라도 돼요. 찍은 날짜가 남아 있으면 그 해에, 없으면 사진을 보고 연도를 짐작해서 넣어 둘게요.</p>
        <label class="btn-ink" for="file-input">첫 사진 올리기</label></div>`;
      yearIndex.innerHTML = '';
      return;
    }
    const gs = groups();
    let idx = 0;
    album.innerHTML = gs.map(([year, list]) => {
      const known = year !== 'unknown';
      const guessed = list.filter((p) => p.yearSource === 'ai').length;
      const items = list.map((p) => {
        const i = idx++;
        return `<button class="print" type="button" data-i="${i}" aria-label="${esc(known ? year + '년 사진' : '연도 미상 사진')} 크게 보기">
          <img src="${esc(p.thumb)}" alt="" loading="lazy" decoding="async">
          <figcaption><span>${esc(dateLabel(p))}</span>${stamp(p)}</figcaption></button>`;
      }).join('');
      return `<section class="year-section" id="y-${year}">
        <header class="year-head">
          <h2 class="year-num${known ? '' : ' unknown'}">${known ? year : '연도 미상'}</h2>
          <p class="year-side"><strong>${known ? '년의 사진' : '언제인지 알려 주세요'}</strong>${list.length}장${guessed ? ` · 추정 ${guessed}장` : ''}</p>
        </header>
        <div class="grid">${items}</div></section>`;
    }).join('');
    yearIndex.innerHTML = gs.map(([y]) => `<a href="#y-${y}">${y === 'unknown' ? '미상' : y}</a>`).join('');
  }

  album.addEventListener('click', (e) => {
    const b = e.target.closest('.print');
    if (b) open(+b.dataset.i);
  });

  // ---------- lightbox ----------
  function open(i) {
    current = i;
    show();
    if (!lb.open) lb.showModal();
  }
  function show() {
    const p = photos[current];
    if (!p) return lb.close();
    const img = $('#lb-img');
    img.src = p.src;
    img.alt = p.year ? `${p.year}년 사진` : '연도 미상 사진';
    $('#lb-count').textContent = `${current + 1} / ${photos.length}`;
    $('#lb-year').textContent = p.year ? `${p.year}년${p.yearSource === 'ai' ? ' (추정)' : ''}${dateLabel(p) ? ' ' + dateLabel(p) : ''}` : '연도 미상';
    $('#lb-source').textContent = SOURCE_LABEL[p.yearSource] || '';
    const [conf, reason] = String(p.aiNote || '').split('|');
    const note = $('#lb-note');
    note.textContent = p.yearSource === 'ai' ? `AI 확신 정도: ${CONF[conf] || '낮음'} · 틀렸다면 아래에서 고쳐 주세요` : '';
    note.title = p.yearSource === 'ai' && reason ? reason : '';
    $('#lb-year-input').value = p.year || '';
    $('#lb-orig').href = p.src;
    $('#lb-prev').hidden = current <= 0;
    $('#lb-next').hidden = current >= photos.length - 1;
  }
  const step = (d) => { const n = current + d; if (n >= 0 && n < photos.length) { current = n; show(); } };
  $('#lb-prev').onclick = () => step(-1);
  $('#lb-next').onclick = () => step(1);
  $('#lb-close').onclick = () => lb.close();
  lb.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT') return;
    if (e.key === 'ArrowLeft') step(-1);
    if (e.key === 'ArrowRight') step(1);
  });
  let touchX = null;
  $('#lb-stage').addEventListener('touchstart', (e) => { touchX = e.touches[0].clientX; }, { passive: true });
  $('#lb-stage').addEventListener('touchend', (e) => {
    if (touchX === null) return;
    const dx = e.changedTouches[0].clientX - touchX; touchX = null;
    if (Math.abs(dx) > 50) step(dx < 0 ? 1 : -1);
  });
  $('#lb-fix').addEventListener('submit', async (e) => {
    e.preventDefault();
    const p = photos[current];
    const v = $('#lb-year-input').value.trim();
    try {
      const { photo } = await api(`/api/photos/${p.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ year: v ? +v : null }),
      });
      await load();
      current = Math.max(0, photos.findIndex((x) => x.id === photo.id));
      show();
    } catch (err) { alert(err.message); }
  });
  $('#lb-delete').onclick = async () => {
    const p = photos[current];
    if (!confirm('이 사진을 앨범에서 지울까요? 되돌릴 수 없어요.')) return;
    try {
      await api(`/api/photos/${p.id}`, { method: 'DELETE' });
      await load();
      if (!photos.length) lb.close(); else { current = Math.min(current, photos.length - 1); show(); }
    } catch (err) { alert(err.message); }
  };

  // ---------- upload ----------
  const tray = $('#upload-tray');
  const list = $('#upload-list');
  $('#tray-close').onclick = () => { tray.hidden = true; };
  $('#file-input').addEventListener('change', (e) => { enqueue([...e.target.files]); e.target.value = ''; });

  async function makeThumb(file) {
    const MAX = 1280;
    let src;
    try { src = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch {
      src = await new Promise((res, rej) => {
        const im = new Image(); const u = URL.createObjectURL(file);
        im.onload = () => { URL.revokeObjectURL(u); res(im); };
        im.onerror = () => { URL.revokeObjectURL(u); rej(new Error('decode')); };
        im.src = u;
      });
    }
    const w = src.width, h = src.height, s = Math.min(1, MAX / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.round(w * s); c.height = Math.round(h * s);
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.82));
  }

  function resultText(p) {
    if (!p.year) return '연도 미상';
    if (p.yearSource === 'ai') return `${p.year}년 추정`;
    return `${p.year}년`;
  }

  async function uploadOne(file, row) {
    const st = row.querySelector('.st');
    try {
      st.textContent = '준비 중…';
      let thumb = null;
      try { thumb = await makeThumb(file); } catch { thumb = null; }
      const fd = new FormData();
      fd.append('file', file, file.name);
      if (thumb) fd.append('thumb', thumb, 'thumb.jpg');
      st.textContent = '올리는 중…';
      const { photo } = await api('/api/photos', { method: 'POST', body: fd });
      st.textContent = resultText(photo);
      st.classList.add('ok');
    } catch (err) {
      st.textContent = err.message || '실패';
      st.classList.add('err');
    }
  }

  async function enqueue(files) {
    files = files.filter((f) => /^image\//.test(f.type) || /\.(heic|heif)$/i.test(f.name));
    if (!files.length) return;
    tray.hidden = false;
    const jobs = files.map((f) => {
      const li = document.createElement('li');
      li.innerHTML = `<span class="fname">${esc(f.name)}</span><span class="st">기다리는 중</span>`;
      list.prepend(li);
      return () => uploadOne(f, li);
    });
    const workers = Array.from({ length: Math.min(2, jobs.length) }, async () => { while (jobs.length) await jobs.shift()(); });
    await Promise.all(workers);
    await load();
  }

  // drag & drop (desktop)
  const hint = $('#drop-hint');
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; hint.hidden = false; } });
  window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; hint.hidden = true; } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault(); dragDepth = 0; hint.hidden = true;
    if (e.dataTransfer?.files?.length) enqueue([...e.dataTransfer.files]);
  });

  load().catch((err) => { album.innerHTML = `<p class="empty">앨범을 불러오지 못했어요. ${esc(err.message)}</p>`; });
})();
