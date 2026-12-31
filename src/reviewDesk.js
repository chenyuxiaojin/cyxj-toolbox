// 审片台:把统一审片页(命令 `review`)装进 VS Code 标签页。
//
// 页面本身只有一份,在 视频制作台/Remotion/cyxj-remotion/tools/qa-still/review.html,由 `review` 起的本机服务给出来;
// 这里只负责:接 `review` 递来的条子开标签页、替页面转请求、服务睡着了把它叫醒。改审片页的样子和功能去改那一份,不用重装插件。
const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const SLIPS = path.join(os.homedir(), '.cache/chen-review'); // `review` 在这里放条子:{ root, port }
const API = new Set(['/round', '/poll', '/save', '/send']);
const desks = new Map(); // 工程目录 -> { root, port, panel, waking }

const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
// 标签很窄,日期开头会把后面全挤掉:去掉日期,沙盒只写沙盒名
const label = (root) => { const [film, box] = path.basename(root).replace(/^\d{4}-\d\d-\d\d-?/, '').split('.沙盒.'); return box || film || path.basename(root); };
const deskFile = (root, name) => path.join(root, 'out/qa/审片', name);

// 走登录 shell,才找得到 node、ffmpeg 和 review 这几个命令
function review(root, args) {
  return new Promise((resolve, reject) => {
    execFile('/bin/zsh', ['-lc', 'exec "$HOME/.local/bin/review" "$@"', 'review', ...args], { cwd: root, timeout: 180000 },
      (err, _out, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve()));
  });
}

async function call(port, p, body) {
  const base = `http://127.0.0.1:${port}`;
  const r = await fetch(base + p, {
    signal: AbortSignal.timeout(8000),
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) } : {}),
  });
  if (!r.ok) throw new Error(`审片服务回了 ${r.status}`);
  return r;
}

// 服务两小时没人用会自己退,用到时再叫醒
async function talk(desk, p, body) {
  try { return await call(desk.port, p, body); } catch (err) {
    if (!err.cause) throw err; // 服务活着但拒绝了,重启没用
    desk.waking ??= review(desk.root, ['--no-open']).finally(() => { desk.waking = null; });
    await desk.waking;
    const port = readJson(deskFile(desk.root, '服务.json'))?.port;
    const moved = port && port !== desk.port;
    if (port) desk.port = port;
    const r = await call(desk.port, p, body);
    if (moved && p !== '/') setTimeout(() => load(desk), 0); // 换了端口,画面地址也要跟着换
    return r;
  }
}

async function load(desk) {
  try {
    const page = await (await talk(desk, '/')).text();
    const base = `http://127.0.0.1:${desk.port}`, nonce = crypto.randomBytes(16).toString('hex');
    const csp = `default-src 'none'; style-src 'unsafe-inline'; img-src ${base} data:; media-src ${base}; script-src 'nonce-${nonce}'`;
    desk.panel.webview.html = page
      .replace('<head>', () => `<head><meta http-equiv="Content-Security-Policy" content="${csp}"><script nonce="${nonce}">window.__HOST=${JSON.stringify({ base })}</script>`)
      .replace(/<script>/g, () => `<script nonce="${nonce}">`);
    desk.panel.title = `审片 · ${label(desk.root)}`;
  } catch (err) {
    vscode.window.showErrorMessage(`审片台打不开:${err.message || err}`);
  }
}

async function open(root, port, focus) {
  let desk = desks.get(root);
  if (desk) { desk.port = port; desk.panel.reveal(undefined, !focus); return; }
  const panel = vscode.window.createWebviewPanel('chenTools.reviewDesk', '审片', { viewColumn: vscode.ViewColumn.Active, preserveFocus: !focus },
    { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
  desk = { root, port, panel, waking: null };
  desks.set(root, desk);
  panel.onDidDispose(() => desks.delete(root));
  panel.webview.onDidReceiveMessage(async (m) => {
    if (m.type === 'reload') return load(desk);
    if (m.type === 'news') { panel.title = `● 新版 · ${label(root)}`; return; }
    if (m.type !== 'api' || !API.has(m.path)) return;
    let reply;
    try { reply = { ask: m.ask, data: await (await talk(desk, m.path, m.body)).json() }; } catch (err) { reply = { ask: m.ask, error: String(err.message || err) }; }
    if (desks.get(root) === desk) panel.webview.postMessage(reply);
  });
  await load(desk);
}

// 看片时点「写意见」:这条片正好就是当前这一轮就直接打开,不是就为它开新一轮
async function comment(file) {
  file = real(file);
  let root = path.dirname(file);
  while (!fs.existsSync(path.join(root, 'package.json'))) {
    if (root === path.dirname(root)) return vscode.window.showWarningMessage('这条片不在出片工程里,没法交给 AI 改。');
    root = path.dirname(root);
  }
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: '正在打开审片台…' }, async () => {
    try {
      const now = readJson(deskFile(root, '当前.json'));
      const same = now?.items?.some((i) => path.join(root, i.file) === file);
      await review(root, [...(same ? [] : [file]), '--no-open']);
      await open(root, readJson(deskFile(root, '服务.json')).port, true);
    } catch (err) { vscode.window.showErrorMessage(`审片台打不开:${err.message || err}`); }
  });
}

// 命令面板里的「打开审片台」:回到这个文件夹里最近一次审片
async function openLatest() {
  const found = await vscode.workspace.findFiles('**/out/qa/审片/当前.json', '**/node_modules/**');
  const at = (u) => fs.statSync(u.fsPath).mtimeMs;
  const last = found.sort((a, b) => at(b) - at(a))[0];
  if (!last) return vscode.window.showInformationMessage('这个文件夹里还没有审过的片子。点开一条视频,按「写意见」就行。');
  const root = real(path.resolve(path.dirname(last.fsPath), '../../..'));
  try { await review(root, ['--no-open']); await open(root, readJson(deskFile(root, '服务.json')).port, true); } catch (err) { vscode.window.showErrorMessage(`审片台打不开:${err.message || err}`); }
}

function takeSlip(name) {
  const f = path.join(SLIPS, name), slip = readJson(f);
  if (!slip?.root || !Number.isInteger(slip.port)) return;
  const mine = (vscode.workspace.workspaceFolders || []).some((w) => `${slip.root}/`.startsWith(`${real(w.uri.fsPath)}/`));
  const take = () => { try { fs.unlinkSync(f); } catch { return; } open(slip.root, slip.port, false); }; // 删得掉才算自己拿到,几个窗口不会重复开
  if (mine) take(); else if (vscode.window.state.focused) setTimeout(take, 500); // 先让给开着这个工程的窗口
}

function activate(context) {
  fs.mkdirSync(SLIPS, { recursive: true });
  const watcher = fs.watch(SLIPS, (_e, name) => { if (name && name.endsWith('.json')) takeSlip(name); });
  context.subscriptions.push(
    { dispose: () => watcher.close() },
    vscode.commands.registerCommand('chenTools.openReviewDesk', openLatest),
    { dispose: () => { for (const d of desks.values()) d.panel.dispose(); } },
  );
}

module.exports = { activate, comment };
