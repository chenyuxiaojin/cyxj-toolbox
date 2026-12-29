// 「AI 回复」阅读页:把终端里 AI 最新一条回复,用正常文档的排版显示在一个标签页里。
// 不抓终端里的字,而是读 AI 存在本机的对话原文(见 aiSources.js),所以排版是干净的。
const vscode = require('vscode');
const fs = require('fs');
const crypto = require('crypto');
const { listCandidates, parse, resolveLink, protectFileLinks } = require('./aiSources');
// 排版用自带的 markdown-it。原来借 VS Code 自带的 Markdown 组件,它有一次启动卡住、永远不答复,这一页就一直全白(2026-12-29)
const md = require('./vendor/markdown-it.min.js')({ html: true, linkify: true });

const VIEW_TYPE = 'chenTools.aiReply';
const POLL_MS = 1500;
const MAX_TRIES = 12; // 最新的那份对话还没内容时,最多往回找这么多份
const FILTERS = ['自动', 'Claude Code', 'Codex', 'agy', 'Pi'];

let context;
let panel = null;
let timer = null;
let busy = false;
let lastKey = '';
let filter = '自动';
let browse = null; // 正在翻旧回复时:{ file, fromEnd, count };跟着最新时是 null
let current = null; // 正显示的那一轮:{ turn, folder }
const parsed = new Map(); // 文件 -> { sig, data },文件没变就不重读

async function pickLatest(folders) {
  let tries = 0;
  for (const cand of listCandidates(folders)) {
    if (filter !== '自动' && cand.ai !== filter) continue;
    const sig = `${cand.mtimeMs}:${cand.size}`;
    let entry = parsed.get(cand.file);
    if (!entry || entry.sig !== sig) {
      entry = { sig, data: await parse(cand) };
      parsed.set(cand.file, entry);
    }
    if (entry.data && entry.data.turns.length) return { cand, sig, data: entry.data };
    if (++tries >= MAX_TRIES) break;
  }
  return null;
}

const render = (parts) => parts.map((part) => md.render(protectFileLinks(part))).join('\n<hr class="part">\n');

async function tick(force) {
  if (!panel || busy || (!panel.visible && !force)) return;
  busy = true;
  try {
    const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
    const picked = folders.length ? await pickLatest(folders) : null;
    if (!picked) {
      const key = `empty:${filter}:${folders.length}`;
      if (key === lastKey && !force) return;
      lastKey = key;
      current = null;
      panel.webview.postMessage({
        type: 'empty',
        filter,
        text: folders.length
          ? '这个项目里还没找到 AI 的回复。在下面终端里跟 AI 说句话,它答完这里就会出现。'
          : '先打开一个项目文件夹。',
      });
      return;
    }

    const { cand, data } = picked;
    const count = data.turns.length;
    if (browse && browse.file === cand.file) {
      browse.fromEnd = Math.min(count - 1, browse.fromEnd + Math.max(0, count - browse.count)); // 来了新回复,停在原来那条不动
      browse.count = count;
    } else {
      browse = null;
    }
    const index = count - 1 - (browse ? browse.fromEnd : 0);
    const key = `${cand.file}:${picked.sig}:${index}:${filter}`;
    if (key === lastKey && !force) return;
    lastKey = key;

    const turn = data.turns[index];
    current = { turn, folder: cand.folder, file: cand.file, count };
    panel.webview.postMessage({
      type: 'show',
      turnKey: `${cand.file}:${index}`,
      filter,
      ai: cand.ai,
      time: new Date(cand.mtimeMs).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }),
      user: turn.user,
      html: render(turn.parts),
      position: `${index + 1} / ${count}`,
      hasPrev: index > 0,
      hasNext: index < count - 1,
      pending: data.pending && index === count - 1,
    });
  } catch (err) {
    console.error('[小陈工具箱] AI 回复:', err);
    lastKey = ''; // 下一次再试,别停在白页上
    panel?.webview.postMessage({ type: 'empty', filter, text: `这条回复显示不出来:${err.message || err}` });
  } finally {
    busy = false;
  }
}

function move(delta) {
  if (!current) return;
  const fromEnd = Math.min(current.count - 1, Math.max(0, (browse ? browse.fromEnd : 0) + delta));
  browse = fromEnd ? { file: current.file, fromEnd, count: current.count } : null;
  tick(true);
}

function openLink(href) {
  const target = resolveLink(href, current ? current.folder : '');
  if (!target) return;
  if (target.external) return vscode.env.openExternal(vscode.Uri.parse(target.external));
  if (target.missing) return vscode.window.showInformationMessage(`找不到这个文件:${target.missing}`);
  const options = { viewColumn: vscode.ViewColumn.Beside };
  if (target.line && fs.statSync(target.file).isFile()) {
    options.selection = new vscode.Range(target.line - 1, 0, target.line - 1, 0);
  }
  vscode.commands.executeCommand('vscode.open', vscode.Uri.file(target.file), options);
}

function html(webview) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const media = (name) => webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', name));
  // AI 的回复是直接当网页内容摆进去的,所以这里把页面权限收到最紧:
  // 只跑本插件自己的脚本,不加载任何外网的东西(包括图片),不能提交表单。
  // 这样即使回复里混进了恶意内容,也跑不起来、也没法往外发东西。
  const csp = [
    "default-src 'none'",
    `img-src ${webview.cspSource} data:`,
    `style-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ');
  const options = FILTERS.map((f) => `<option value="${f}">${f === '自动' ? '自动(最近说话的那个)' : f}</option>`).join('');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<link rel="stylesheet" href="${media('reply.css')}">
</head>
<body>
<header>
  <select id="filter" title="看哪个 AI 的回复">${options}</select>
  <span id="meta"></span>
  <span class="spacer"></span>
  <button id="prev" title="看上一条回复">◀ 上一条</button>
  <span id="position"></span>
  <button id="next" title="看下一条回复">下一条 ▶</button>
  <button id="latest" title="回到最新一条">最新</button>
  <button id="copy" title="把这条回复的原文复制下来">复制原文</button>
</header>
<main>
  <div id="asked"></div>
  <article id="content"></article>
  <div id="empty" hidden></div>
</main>
<script nonce="${nonce}">window.__SELFTEST = ${Boolean(process.env.CHEN_TOOLS_SELFTEST_REPLY_OUT)};</script>
<script nonce="${nonce}" src="${media('reply.js')}"></script>
</body>
</html>`;
}

function attach(p) {
  panel = p;
  lastKey = '';
  browse = null;
  panel.webview.options = {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
  };
  panel.webview.onDidReceiveMessage((msg) => {
    if (msg.type === 'ready') tick(true);
    else if (msg.type === 'prev') move(1);
    else if (msg.type === 'next') move(-1);
    else if (msg.type === 'latest') move(-Infinity);
    else if (msg.type === 'open') openLink(msg.href);
    else if (msg.type === 'copy' && current) vscode.env.clipboard.writeText(current.turn.parts.join('\n\n'));
    else if (msg.type === 'filter' && FILTERS.includes(msg.value)) {
      filter = msg.value;
      context.workspaceState.update('aiReply.filter', filter);
      browse = null;
      tick(true);
    } else if (msg.type === 'selftest' && process.env.CHEN_TOOLS_SELFTEST_REPLY_OUT) {
      fs.writeFileSync(process.env.CHEN_TOOLS_SELFTEST_REPLY_OUT, JSON.stringify(msg.data, null, 2));
      vscode.commands.executeCommand('workbench.action.quit');
    }
  });
  panel.onDidChangeViewState(() => panel && panel.visible && tick(true));
  panel.onDidDispose(() => {
    panel = null;
    clearInterval(timer);
    timer = null;
  });
  panel.webview.html = html(panel.webview);
  clearInterval(timer);
  timer = setInterval(() => tick(false), POLL_MS);
}

function open() {
  if (panel) return panel.reveal(undefined, false);
  attach(vscode.window.createWebviewPanel(VIEW_TYPE, 'AI 回复', vscode.ViewColumn.Active, { retainContextWhenHidden: true }));
}

function activate(ctx) {
  context = ctx;
  filter = context.workspaceState.get('aiReply.filter', '自动');

  const button = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  button.text = '$(book) AI 回复';
  button.tooltip = '打开阅读页:把终端里 AI 最新的回复排好版给你看';
  button.command = 'chenTools.openAiReply';
  button.show();

  context.subscriptions.push(
    button,
    vscode.commands.registerCommand('chenTools.openAiReply', open),
    // 关掉 VS Code 再打开,这个标签页还在
    vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
      async deserializeWebviewPanel(restored) {
        attach(restored);
      },
    }),
    { dispose: () => clearInterval(timer) }
  );

  if (process.env.CHEN_TOOLS_SELFTEST_REPLY_OUT) open();
}

module.exports = { activate };
