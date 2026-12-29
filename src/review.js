// 审片:点开视频就是带帧号的审片界面。
//
// VS Code 自己放不了 H.265 画面和 AAC 声音,所以这里在后台起一个只对本机开放的小服务,
// 用本机 ffmpeg 读原片:
//   /frame  取某一帧的原尺寸画面(暂停、逐帧、拖进度条时用,帧号以它为准)
//   /stream 从某一帧开始,边解边转成 VS Code 能放的格式(播放时用,不落任何文件)
const vscode = require('vscode');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const reviewDesk = require('./reviewDesk');

const VIEW_TYPE = 'chenTools.videoReview';
const FRAME_CACHE_MAX = 60;

let server = null;
let serverReady = null;
let port = 0;
let token = '';
const videos = new Map(); // id -> { file, num, den, total, hasAudio }
const frameCache = new Map(); // "id:n" -> Buffer(最近用过的排后面)
const framePending = new Map(); // "id:n" -> Promise<Buffer>
const children = new Set();

function findBin(name) {
  const configured = vscode.workspace.getConfiguration('chenTools').get(`${name}Path`);
  if (configured) return configured;
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin']) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return name;
}

function run(bin, args) {
  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  child.on('close', () => children.delete(child));
  return child;
}

function probe(file) {
  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,codec_name,width,height,r_frame_rate,nb_frames,duration:format=duration',
      '-of', 'json', file,
    ];
    execFile(findBin('ffprobe'), args, { maxBuffer: 4 << 20 }, (err, stdout) => {
      if (err) return reject(new Error(`读不了这个视频(ffprobe):${err.message}`));
      try {
        const info = JSON.parse(stdout);
        const v = (info.streams || []).find((s) => s.codec_type === 'video' && s.width);
        if (!v) return reject(new Error('这个文件里没有画面'));
        const [num, den] = String(v.r_frame_rate || '30/1').split('/').map(Number);
        const duration = Number(v.duration) || Number(info.format && info.format.duration) || 0;
        const total = Number(v.nb_frames) || Math.round((duration * num) / (den || 1));
        resolve({
          num: num || 30,
          den: den || 1,
          total: Math.max(1, total),
          width: v.width,
          height: v.height,
          codec: v.codec_name,
          hasAudio: (info.streams || []).some((s) => s.codec_type === 'audio'),
        });
      } catch (e) {
        reject(e);
      }
    });
  });
}

// 定位到第 n 帧:往前留四分之一帧的余量,保证取到的第一帧正好是第 n 帧
function seekArgs(v, n) {
  if (n <= 0) return [];
  return ['-ss', (((n - 0.25) * v.den) / v.num).toFixed(6)];
}

function grabFrame(id, v, n) {
  const key = `${id}:${n}`;
  if (frameCache.has(key)) {
    const buf = frameCache.get(key);
    frameCache.delete(key);
    frameCache.set(key, buf);
    return Promise.resolve(buf);
  }
  if (framePending.has(key)) return framePending.get(key);

  const promise = new Promise((resolve, reject) => {
    const child = run(findBin('ffmpeg'), [
      '-v', 'error', '-hwaccel', 'videotoolbox',
      ...seekArgs(v, n), '-i', v.file,
      '-map', '0:v:0', '-frames:v', '1', '-q:v', '2',
      '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1',
    ]);
    const chunks = [];
    let stderr = '';
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('error', reject);
    child.on('close', () => {
      const buf = Buffer.concat(chunks);
      if (!buf.length) return reject(new Error(stderr.trim() || '没取到画面'));
      frameCache.set(key, buf);
      while (frameCache.size > FRAME_CACHE_MAX) frameCache.delete(frameCache.keys().next().value);
      resolve(buf);
    });
  }).finally(() => framePending.delete(key));

  framePending.set(key, promise);
  return promise;
}

function sendFrame(id, v, n, res) {
  grabFrame(id, v, n).then(
    (buf) => {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
      res.end(buf);
    },
    (err) => {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(err.message || err));
    }
  );
}

function sendStream(v, n, req, res) {
  const child = run(findBin('ffmpeg'), [
    '-v', 'error', '-hwaccel', 'videotoolbox',
    ...seekArgs(v, n), '-i', v.file,
    '-map', '0:v:0', ...(v.hasAudio ? ['-map', '0:a:0'] : []),
    // setpts 把画面时间戳改成「第几帧 ÷ 帧率」,播放器报的时间才能准确换回帧号
    '-vf', "scale=w='min(iw,1920)':h='min(ih,1920)':force_original_aspect_ratio=decrease:force_divisible_by=2,setpts=N/FRAME_RATE/TB",
    '-fps_mode', 'passthrough',
    '-c:v', 'h264_videotoolbox', '-b:v', '12M', '-bf', '0',
    '-g', String(Math.max(1, Math.round(v.num / v.den / 2))), '-pix_fmt', 'yuv420p',
    // 声音用 FLAC:VS Code 认,而且不像 MP3 那样会把整条时间轴往后推一点
    ...(v.hasAudio ? ['-c:a', 'flac', '-ac', '2'] : []),
    '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', 'pipe:1',
  ]);
  let stderr = '';
  child.stderr.on('data', (c) => (stderr += c));
  child.on('error', () => res.destroy());
  child.on('close', (code) => {
    if (code && stderr.trim()) console.error('[小陈工具箱] ffmpeg:', stderr.trim().slice(-500));
  });
  res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
  child.stdout.pipe(res);
  const stop = () => child.kill('SIGKILL');
  req.on('close', stop);
  res.on('close', stop);
}

function handle(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const [tok, kind, id] = url.pathname.split('/').filter(Boolean);
  const v = videos.get(id);
  if (tok !== token || !v) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.setHeader('Access-Control-Allow-Origin', '*');
  const n = Math.min(v.total - 1, Math.max(0, parseInt(url.searchParams.get('n'), 10) || 0));
  if (kind === 'frame') return sendFrame(id, v, n, res);
  if (kind === 'stream') return sendStream(v, n, req, res);
  res.writeHead(404);
  res.end();
}

function ensureServer() {
  if (!serverReady) {
    token = crypto.randomBytes(16).toString('hex');
    server = http.createServer(handle);
    serverReady = new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        port = server.address().port;
        resolve();
      });
    });
  }
  return serverReady;
}

// ---------- 界面 ----------

function html(webview, extensionUri, config) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const media = (name) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', name));
  const origin = `http://127.0.0.1:${port}`;
  const csp = [
    "default-src 'none'",
    `img-src ${origin} data:`,
    `media-src ${origin}`,
    `style-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
  ].join('; ');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<link rel="stylesheet" href="${media('review.css')}">
</head>
<body>
<div id="main">
  <div id="stage" tabindex="0">
    <video id="video" crossorigin="anonymous" playsinline></video>
    <img id="still" crossorigin="anonymous" alt="">
    <div id="message" hidden></div>
  </div>
  <div id="bar">
    <input id="scrub" type="range" min="0" max="${config.total - 1}" value="0" step="1">
    <div id="controls">
      <button data-step="-30" title="退 30 帧">−30</button>
      <button data-step="-10" title="退 10 帧(Option + ←)">−10</button>
      <button data-step="-1" title="上一帧(←)">◀ 上一帧</button>
      <button id="play" title="播放 / 暂停(空格)">播放</button>
      <button data-step="1" title="下一帧(→)">下一帧 ▶</button>
      <button data-step="10" title="进 10 帧(Option + →)">+10</button>
      <button data-step="30" title="进 30 帧">+30</button>
      <span id="frame"></span>
      <span id="time"></span>
      <span class="spacer"></span>
      <span id="rates"></span>
      <button id="comment" title="进审片台:在时间线上选一段写意见,直接交给 AI 改">写意见</button>
      <button id="mute" title="静音 / 开声音">声音:开</button>
    </div>
  </div>
</div>
<script nonce="${nonce}">window.__CFG = ${JSON.stringify(config)};</script>
<script nonce="${nonce}" src="${media('review.js')}"></script>
</body>
</html>`;
}

function errorHtml(message) {
  const safe = String(message).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  return `<!doctype html><html><body style="padding:24px;font-size:14px;line-height:1.7">打不开这个视频。<br>${safe}</body></html>`;
}

class ReviewProvider {
  constructor(context) {
    this.context = context;
  }

  openCustomDocument(uri) {
    return { uri, dispose() {} };
  }

  async resolveCustomEditor(document, panel) {
    const file = document.uri.fsPath;
    const id = crypto.randomBytes(8).toString('hex');
    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    panel.webview.options = { enableScripts: true, localResourceRoots: [mediaRoot] };

    let v;
    try {
      await ensureServer();
      v = { file, ...(await probe(file)) };
    } catch (err) {
      panel.webview.html = errorHtml(err.message || err);
      return;
    }
    videos.set(id, v);

    const selftestOut = process.env.CHEN_TOOLS_SELFTEST_OUT;

    panel.onDidDispose(() => {
      videos.delete(id);
      for (const key of [...frameCache.keys()]) if (key.startsWith(`${id}:`)) frameCache.delete(key);
    });

    panel.webview.onDidReceiveMessage((msg) => {
      try {
        if (msg.type === 'comment') reviewDesk.comment(file);
        if (msg.type === 'selftest' && selftestOut) {
          fs.writeFileSync(selftestOut, JSON.stringify({ video: v, ...msg.data }, null, 2));
          vscode.commands.executeCommand('workbench.action.quit');
        }
      } catch (err) {
        vscode.window.showErrorMessage(`审片:${err.message || err}`);
      }
    });

    panel.webview.html = html(panel.webview, this.context.extensionUri, {
      base: `http://127.0.0.1:${port}/${token}`,
      id,
      num: v.num,
      den: v.den,
      total: v.total,
      hasAudio: v.hasAudio,
      selftest: Boolean(selftestOut),
    });
  }
}

function activate(context) {
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, new ReviewProvider(context), {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    })
  );

  // 自测入口:只在带着这两个环境变量启动的测试窗口里生效,平时不走
  const selftestFile = process.env.CHEN_TOOLS_SELFTEST_FILE;
  if (selftestFile && process.env.CHEN_TOOLS_SELFTEST_OUT) {
    vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(selftestFile), VIEW_TYPE);
  }
}

function deactivate() {
  for (const child of children) child.kill('SIGKILL');
  if (server) server.close();
}

module.exports = { activate, deactivate };
