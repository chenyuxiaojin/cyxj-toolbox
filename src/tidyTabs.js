// 收拾标签:图片、视频、文字稿各只留最近看过的一个,更早的自动关掉(只关标签,文件不动)。
//
// 起因:AI 用 `code 某片.mp4` 给小陈看片,每次都留下一个不会自己关的标签,几天攒到 117 个,上面的标签栏翻不到头。
// 小陈 2026-12-29 定:一共三个,图片一个、视频一个、文字稿一个。
// 终端、审片台、AI 回复、改动对比、没存过的新文件都不碰;正显示着的、手动「固定」的、还没存盘的也不关。
const vscode = require('vscode');

const VIDEO = /\.(mp4|mov|m4v|mkv|webm)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;
const seen = new Map(); // 标签 -> 第几次被看到,越大越新
let tick = 0;

const keyOf = (tab) => `${tab.group.viewColumn}|${tab.input.uri}`;
function kindOf({ input }) {
  if (input instanceof vscode.TabInputCustom) return VIDEO.test(input.uri.path) ? '视频' : IMAGE.test(input.uri.path) ? '图片' : null;
  return input instanceof vscode.TabInputText && input.uri.scheme === 'file' ? '文字' : null; // 代码文件也算文字
}
const allTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter(kindOf);

async function tidy() {
  const keep = vscode.workspace.getConfiguration('chenTools').get('keepTabsPerKind');
  if (!(keep > 0)) return;
  const tabs = allTabs();
  for (const t of tabs) if (!seen.has(keyOf(t))) seen.set(keyOf(t), ++tick); // 刚启动时没有先后记录,按从左到右算
  // 正显示着的排最前,名额先给它
  tabs.sort((a, b) => b.isActive - a.isActive || seen.get(keyOf(b)) - seen.get(keyOf(a)));
  const count = {};
  const old = tabs.filter((t) => {
    if (t.isPinned) return false; // 固定的不占名额
    const n = (count[kindOf(t)] = (count[kindOf(t)] ?? 0) + 1);
    return n > keep && !t.isActive && !t.isDirty;
  });
  if (old.length) await vscode.window.tabGroups.close(old, true);
  const left = new Set(allTabs().map(keyOf));
  for (const k of seen.keys()) if (!left.has(k)) seen.delete(k);
}

function activate(context) {
  let timer;
  const later = (ms) => { clearTimeout(timer); timer = setTimeout(() => tidy().catch((e) => console.error('[小陈工具箱] 收拾标签:', e)), ms); };
  context.subscriptions.push(
    vscode.window.tabGroups.onDidChangeTabs((e) => {
      for (const t of [...e.opened, ...e.changed.filter((x) => x.isActive)]) if (kindOf(t)) seen.set(keyOf(t), ++tick);
      if (e.opened.length || e.changed.length) later(500);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('chenTools.keepTabsPerKind')) later(0); }),
    { dispose: () => clearTimeout(timer) },
  );
  later(2000); // 开窗口时把上次留下的一起收了
}

module.exports = { activate };
