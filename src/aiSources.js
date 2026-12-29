// 从四家 AI 存在本机的对话记录里,读出「你问了什么、它答了什么」的原文。
// 这个文件不依赖 VS Code,可以单独用 node 跑来核对。
//
//   Claude Code  ~/.claude/projects/<项目路径把非字母数字换成->/<会话>.jsonl
//   Codex        ~/.codex/sessions/年/月/日/rollout-*.jsonl
//   agy          ~/.gemini/antigravity-cli/conversations/<会话>.db(SQLite,内容是 protobuf)
//   Pi           ~/.pi/agent/sessions/<项目路径把斜杠换成->/<时间>_<会话>.jsonl(第一行写着真实路径 cwd)
//
// agy 的格式没有公开说明,是对着实际文件摸出来的:
//   steps 表里 step_type=14 是你的提问(原文在 字段19 → 字段2),
//   step_type=15 是 AI 的一步(给你看的回复在 字段20 → 字段1,没有就说明这一步只是在调工具)。
// agy 升级后如果读不出来,先核对这两个位置有没有变。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const TAIL_BYTES = 6 << 20; // 大文件只读最后 6MB,够覆盖最近很多轮
const HOME = os.homedir();

const isUnder = (p, folder) => p === folder || p.startsWith(folder + path.sep);

function readTail(file) {
  const size = fs.statSync(file).size;
  if (size <= TAIL_BYTES) return fs.readFileSync(file, 'utf8');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(TAIL_BYTES);
    fs.readSync(fd, buf, 0, TAIL_BYTES, size - TAIL_BYTES);
    const text = buf.toString('utf8');
    return text.slice(text.indexOf('\n') + 1); // 丢掉开头那半行
  } finally {
    fs.closeSync(fd);
  }
}

function stat(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

// 去掉系统自动塞进提问里的东西,只留你自己打的字
function cleanPrompt(text) {
  const t = String(text || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, '')
    .trim();
  if (!t || /^<(command-name|command-message|local-command-stdout|environment_context|user_instructions)/.test(t)) return '';
  if (t.startsWith('# AGENTS.md instructions')) return '';
  return t;
}

// ---------- Claude Code ----------

function claudeCandidates(folders) {
  const out = [];
  for (const folder of folders) {
    const dir = path.join(HOME, '.claude', 'projects', folder.replace(/[^A-Za-z0-9]/g, '-'));
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(dir, name);
      const st = stat(file);
      if (st) out.push({ ai: 'Claude Code', file, folder, mtimeMs: st.mtimeMs, size: st.size });
    }
  }
  return out;
}

function parseClaude(candidate) {
  const turns = [];
  const cwds = new Set();
  let cur = null;
  for (const line of readTail(candidate.file).split('\n')) {
    if (!line) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    if (d.isSidechain) continue; // 子任务的对话不算
    if (d.cwd) cwds.add(d.cwd);
    const content = d.message && d.message.content;
    if (d.type === 'user') {
      if (d.isMeta || d.isCompactSummary) continue;
      const text = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.filter((x) => x.type === 'text').map((x) => x.text).join('\n')
          : '';
      const prompt = cleanPrompt(text);
      if (!prompt) continue; // 工具返回的结果、斜杠命令,都不算一次提问
      cur = { user: prompt, parts: [] };
      turns.push(cur);
    } else if (d.type === 'assistant' && Array.isArray(content)) {
      const texts = content.filter((x) => x.type === 'text' && x.text && x.text.trim()).map((x) => x.text);
      if (!texts.length) continue;
      if (!cur) {
        cur = { user: '', parts: [] };
        turns.push(cur);
      }
      cur.parts.push(...texts);
    }
  }
  // 不同项目的路径可能撞成同一个文件夹名,用记录里的真实路径再核一次
  if (cwds.size && ![...cwds].some((c) => isUnder(c, candidate.folder))) return null;
  return { turns };
}

// ---------- Codex ----------

const codexCwdCache = new Map();

function codexCwd(file) {
  if (codexCwdCache.has(file)) return codexCwdCache.get(file);
  let cwd = '';
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(16384);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const m = buf.toString('utf8', 0, n).match(/"cwd":"((?:[^"\\]|\\.)*)"/);
    if (m) cwd = JSON.parse(`"${m[1]}"`);
  } catch {
    /* 读不了就当没有 */
  }
  codexCwdCache.set(file, cwd);
  return cwd;
}

function latestDirs(root, depth, limit) {
  if (depth === 0) return [root];
  let names;
  try {
    names = fs.readdirSync(root).filter((n) => /^\d+$/.test(n)).sort().reverse();
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    out.push(...latestDirs(path.join(root, name), depth - 1, limit - out.length));
    if (out.length >= limit) break;
  }
  return out.slice(0, limit);
}

function codexCandidates(folders) {
  const out = [];
  // 只看最近 4 天的文件夹
  for (const dir of latestDirs(path.join(HOME, '.codex', 'sessions'), 3, 4)) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
      const file = path.join(dir, name);
      const cwd = codexCwd(file);
      const folder = folders.find((f) => cwd && isUnder(cwd, f));
      const st = folder && stat(file);
      if (st) out.push({ ai: 'Codex', file, folder, mtimeMs: st.mtimeMs, size: st.size });
    }
  }
  return out;
}

function parseCodex(candidate) {
  const turns = [];
  let cur = null;
  const start = () => {
    cur = { user: '', parts: [] };
    turns.push(cur);
  };
  for (const line of readTail(candidate.file).split('\n')) {
    if (!line) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    const p = d.payload || {};
    if (d.type === 'event_msg' && p.type === 'task_started') {
      start();
    } else if (d.type === 'response_item' && p.type === 'message' && Array.isArray(p.content)) {
      if (p.role === 'user') {
        const prompt = cleanPrompt(p.content.filter((x) => x.type === 'input_text').map((x) => x.text).join('\n'));
        if (!prompt) continue;
        if (!cur || cur.parts.length) start();
        cur.user = prompt;
      } else if (p.role === 'assistant') {
        const texts = p.content.filter((x) => x.type === 'output_text' && x.text && x.text.trim()).map((x) => x.text);
        if (!texts.length) continue;
        if (!cur) start();
        cur.parts.push(...texts);
      }
    }
  }
  return { turns };
}

// ---------- agy ----------

const AGY_DIR = path.join(HOME, '.gemini', 'antigravity-cli');

function agyCandidates(folders) {
  let map;
  try {
    map = JSON.parse(fs.readFileSync(path.join(AGY_DIR, 'cache', 'last_conversations.json'), 'utf8'));
  } catch {
    return [];
  }
  const out = [];
  for (const [cwd, id] of Object.entries(map)) {
    const folder = folders.find((f) => isUnder(cwd, f));
    if (!folder) continue;
    const file = path.join(AGY_DIR, 'conversations', `${id}.db`);
    const st = stat(file);
    if (!st) continue;
    const wal = stat(`${file}-wal`); // 对话进行中,最新内容先写在这个旁边的文件里
    out.push({
      ai: 'agy',
      file,
      folder,
      mtimeMs: Math.max(st.mtimeMs, wal ? wal.mtimeMs : 0),
      size: st.size + (wal ? wal.size : 0),
    });
  }
  return out;
}

// 读一层 protobuf:返回 字段号 -> [内容...](只留带长度的内容,数字类跳过)
function pbFields(buf) {
  const out = new Map();
  let i = 0;
  const varint = () => {
    let result = 0;
    let scale = 1;
    for (;;) {
      if (i >= buf.length) throw new Error('截断');
      const byte = buf[i++];
      result += (byte & 0x7f) * scale;
      scale *= 128;
      if (!(byte & 0x80)) return result;
    }
  };
  while (i < buf.length) {
    const key = varint();
    const field = Math.floor(key / 8);
    const wire = key % 8;
    if (wire === 0) varint();
    else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else if (wire === 2) {
      const len = varint();
      if (i + len > buf.length) throw new Error('截断');
      if (!out.has(field)) out.set(field, []);
      out.get(field).push(buf.subarray(i, i + len));
      i += len;
    } else throw new Error('不认识的格式');
  }
  return out;
}

function pbString(buf, fieldPath) {
  try {
    let cur = buf;
    for (const field of fieldPath) {
      const values = pbFields(cur).get(field);
      if (!values || !values.length) return '';
      cur = values[0];
    }
    return cur.toString('utf8');
  } catch {
    return '';
  }
}

function sqlite(uri, sql) {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/sqlite3', [uri, sql], { maxBuffer: 256 << 20 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

async function parseAgy(candidate) {
  const sql =
    'select idx, step_type, hex(step_payload) from ' +
    '(select idx, step_type, step_payload from steps where step_type in (14, 15) order by idx desc limit 120) order by idx';
  let stdout;
  try {
    stdout = await sqlite(`file:${candidate.file}?mode=ro`, sql);
  } catch {
    // 正常的只读打开不了时(比如没有写旁边文件的权限),退一步按「不会变的文件」读,可能看不到最后几秒的内容
    stdout = await sqlite(`file:${candidate.file}?mode=ro&immutable=1`, sql);
  }
  const turns = [];
  let cur = null;
  for (const line of stdout.split('\n')) {
    const [, type, hex] = line.split('|');
    if (!hex) continue;
    const payload = Buffer.from(hex, 'hex');
    if (type === '14') {
      cur = { user: cleanPrompt(pbString(payload, [19, 2])), parts: [] };
      turns.push(cur);
    } else if (type === '15') {
      const text = pbString(payload, [20, 1]);
      if (!text.trim()) continue;
      if (!cur) {
        cur = { user: '', parts: [] };
        turns.push(cur);
      }
      cur.parts.push(text);
    }
  }
  return { turns };
}

// ---------- Pi ----------

const PI_DIR = path.join(HOME, '.pi', 'agent', 'sessions');
const piCwdCache = new Map(); // 文件夹 -> 它是哪个项目路径的对话

// 每个文件夹里的对话都属于同一个项目路径,读其中一份的第一行就知道是哪个
function piCwd(dir, names) {
  if (piCwdCache.has(dir)) return piCwdCache.get(dir);
  let cwd = '';
  try {
    const fd = fs.openSync(path.join(dir, names[0]), 'r');
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const m = buf.toString('utf8', 0, n).match(/"cwd":"((?:[^"\\]|\\.)*)"/);
    if (m) cwd = JSON.parse(`"${m[1]}"`);
  } catch {
    /* 读不了就当没有 */
  }
  piCwdCache.set(dir, cwd);
  return cwd;
}

function piCandidates(folders) {
  let dirs;
  try {
    dirs = fs.readdirSync(PI_DIR);
  } catch {
    return [];
  }
  const out = [];
  for (const name of dirs) {
    const dir = path.join(PI_DIR, name);
    let names;
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'));
    } catch {
      continue;
    }
    if (!names.length) continue;
    const cwd = piCwd(dir, names);
    const folder = folders.find((f) => cwd && isUnder(cwd, f));
    if (!folder) continue;
    for (const n of names) {
      const file = path.join(dir, n);
      const st = stat(file);
      if (st) out.push({ ai: 'Pi', file, folder, mtimeMs: st.mtimeMs, size: st.size });
    }
  }
  return out;
}

function parsePi(candidate) {
  const turns = [];
  let cur = null;
  const textOf = (content) =>
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.filter((x) => x.type === 'text' && x.text).map((x) => x.text).join('\n')
        : '';
  for (const line of readTail(candidate.file).split('\n')) {
    if (!line) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    const m = d.type === 'message' && d.message;
    if (!m) continue;
    if (m.role === 'user') {
      const prompt = cleanPrompt(textOf(m.content));
      if (!prompt) continue;
      cur = { user: prompt, parts: [] };
      turns.push(cur);
    } else if (m.role === 'assistant') {
      const text = textOf(m.content);
      if (!text.trim()) continue; // 这一步只是在想或在调工具
      if (!cur) {
        cur = { user: '', parts: [] };
        turns.push(cur);
      }
      cur.parts.push(text);
    }
  }
  return { turns };
}

// ---------- 汇总 ----------

const PARSERS = { 'Claude Code': parseClaude, Codex: parseCodex, agy: parseAgy, Pi: parsePi };

// 这些文件夹里,四家 AI 所有的对话记录,最近动过的排最前
function listCandidates(folders) {
  return [...claudeCandidates(folders), ...codexCandidates(folders), ...agyCandidates(folders), ...piCandidates(folders)].sort(
    (a, b) => b.mtimeMs - a.mtimeMs
  );
}

// 读一份对话记录。返回 { turns: [{ user, parts }] },只留 AI 说过话的那些轮;读不了返回 null
async function parse(candidate) {
  try {
    const result = await PARSERS[candidate.ai](candidate);
    if (!result) return null;
    const last = result.turns[result.turns.length - 1];
    return {
      turns: result.turns.filter((t) => t.parts.length),
      pending: Boolean(last && !last.parts.length), // 你刚问完,它还没开口
    };
  } catch {
    return null;
  }
}

const safeDecode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

// agy 把文件链接写成 [名字](file:///带中文和括号的原始路径#L141)。
// 这种写法排版时不会被当成链接(file: 开头的不认,路径里的空格和括号还会把它截断),
// 所以排版前先换成一种内部写法 chenfile:编码后的路径,点击时再由 resolveLink 换回来。
// 路径里如果有右括号,靠「这个路径在不在硬盘上」来判断链接到底在哪结束。
function protectFileLinks(markdown) {
  return markdown.replace(/\]\(file:\/\/([^\n]*)/g, (whole, rest) => {
    const closes = [];
    for (let i = 0; i < rest.length; i++) if (rest[i] === ')') closes.push(i);
    if (!closes.length) return whole;
    const pathOf = (end) => safeDecode(rest.slice(0, end).split('#')[0]);
    const end = closes.find((i) => fs.existsSync(pathOf(i))) ?? closes[0];
    const hash = rest.slice(0, end).indexOf('#');
    const fragment = hash >= 0 ? rest.slice(hash, end) : '';
    // encodeURIComponent 不会编码括号这几个符号,而括号留在链接里会把链接截断,所以手动补上
    const encoded = encodeURIComponent(pathOf(end)).replace(/[()!'*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return `](chenfile:${encoded}${fragment})${protectFileLinks(rest.slice(end + 1))}`;
  });
}

// AI 回复里的链接点了该去哪:网址交给浏览器;文件算出真实位置和行号。
// 认得这几种写法:稿.md#L141、稿.md:141、file:///…/稿.md#L141、~/…、相对项目文件夹的路径
function resolveLink(href, baseFolder) {
  if (/^(https?|mailto):/i.test(href)) return { external: href };
  let target = String(href || '');
  let fragment = '';
  const hash = target.indexOf('#');
  if (hash >= 0) {
    fragment = target.slice(hash + 1);
    target = target.slice(0, hash);
  }
  if (target.startsWith('chenfile:')) target = target.slice('chenfile:'.length);
  try {
    target = /^file:/i.test(target) ? require('url').fileURLToPath(target) : decodeURIComponent(target);
  } catch {
    /* 解不开就按原样用 */
  }
  if (!target) return null;
  if (target.startsWith('~/')) target = path.join(HOME, target.slice(2));
  const absolute = (p) => (path.isAbsolute(p) ? p : path.join(baseFolder, p));

  let line = 0;
  const fromFragment = fragment.match(/^L(\d+)/i);
  if (fromFragment) line = Number(fromFragment[1]);
  const fromSuffix = target.match(/^(.*?):(\d+)(?::\d+)?$/);
  if (!line && fromSuffix && !fs.existsSync(absolute(target))) {
    target = fromSuffix[1];
    line = Number(fromSuffix[2]);
  }
  const file = absolute(target);
  return fs.existsSync(file) ? { file, line } : { missing: file };
}

module.exports = { listCandidates, parse, resolveLink, protectFileLinks };
