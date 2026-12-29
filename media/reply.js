// 「AI 回复」阅读页的界面:只负责把后台送来的内容摆出来,和把点击告诉后台。
(() => {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const content = $('content'), asked = $('asked'), empty = $('empty'), meta = $('meta');
  const filter = $('filter'), prev = $('prev'), next = $('next'), latest = $('latest'), copy = $('copy'), position = $('position');
  const ASKED_MAX = 140;

  let turnKey = '';

  $('prev').addEventListener('click', () => vscode.postMessage({ type: 'prev' }));
  $('next').addEventListener('click', () => vscode.postMessage({ type: 'next' }));
  $('latest').addEventListener('click', () => vscode.postMessage({ type: 'latest' }));
  filter.addEventListener('change', () => vscode.postMessage({ type: 'filter', value: filter.value }));
  copy.addEventListener('click', () => {
    vscode.postMessage({ type: 'copy' });
    copy.textContent = '已复制';
    setTimeout(() => (copy.textContent = '复制原文'), 1200);
  });

  // 链接一律交给后台:文件在旁边打开并跳到那一行,网址用浏览器开
  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    e.preventDefault();
    vscode.postMessage({ type: 'open', href: a.dataset.href || a.getAttribute('href') });
  });

  function setNav(show, msg) {
    for (const el of [prev, next, latest, copy, position]) el.hidden = !show;
    if (!show) return;
    prev.disabled = !msg.hasPrev;
    next.disabled = !msg.hasNext;
    latest.disabled = !msg.hasNext;
    position.textContent = msg.position;
  }

  window.addEventListener('message', (e) => {
    const msg = e.data;
    filter.value = msg.filter;
    if (msg.type === 'empty') {
      turnKey = '';
      content.textContent = '';
      asked.hidden = true;
      meta.textContent = '';
      empty.textContent = msg.text;
      empty.hidden = false;
      setNav(false);
      return;
    }
    if (msg.type !== 'show') return;

    empty.hidden = true;
    meta.textContent = `${msg.ai} · ${msg.time}${msg.pending ? ' · 正在回你新问的那句…' : ''}`;
    const question = (msg.user || '').replace(/\s+/g, ' ').trim();
    asked.hidden = !question;
    asked.textContent = question.length > ASKED_MAX ? `你问:${question.slice(0, ASKED_MAX)}…` : `你问:${question}`;
    asked.title = msg.user || '';
    content.innerHTML = msg.html;
    setNav(true, msg);

    // 换了一条回复就回到开头;同一条回复还在变长时,不动你正在看的位置
    if (msg.turnKey !== turnKey) {
      turnKey = msg.turnKey;
      window.scrollTo(0, 0);
    }

    if (window.__SELFTEST) {
      const count = (sel) => content.querySelectorAll(sel).length;
      vscode.postMessage({
        type: 'selftest',
        data: {
          meta: meta.textContent,
          asked: asked.textContent.slice(0, 80),
          position: position.textContent,
          textLength: content.textContent.length,
          firstText: content.textContent.trim().slice(0, 80),
          headings: count('h1,h2,h3,h4'),
          bold: count('strong'),
          listItems: count('li'),
          tables: count('table'),
          codeBlocks: count('pre'),
          links: [...content.querySelectorAll('a[href]')].slice(0, 6).map((a) => a.dataset.href || a.getAttribute('href')),
          rawMarkersLeft: (content.textContent.match(/\*\*|^#{1,6} /gm) || []).length,
          fontSize: getComputedStyle(content).fontSize,
        },
      });
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
