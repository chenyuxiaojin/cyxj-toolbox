// 给第三方插件 Markdown Inline Editor 打一个小补丁:
// 原版是「光标点到哪,那里的 ** 和 # 就显示出来」,小陈要的是「点了也不显示,照常能改」。
// 补丁只改它一个函数(filterDecorationsForEditor):算完表格之后,把「光标在哪」清空,
// 于是除了表格,其他地方永远按排好版的样子显示。表格保留原样(点进去显示竖线,否则没法改格子)。
// 要临时看原符号:点编辑器右上角的小眼睛。
//
// 插件一更新,补丁就没了。小陈工具箱每次启动会自动检查并补上(见 activate)。
// 如果插件新版改了这段代码,找不到下手的位置,就什么都不动,只提示一次。
//
// 手动用法:node src/mdInlinePatch.js <插件目录>        打补丁
//          node src/mdInlinePatch.js <插件目录> --undo  撤掉补丁
const fs = require('fs');
const path = require('path');

const EXT_ID = 'CodeSmith.markdown-inline-editor-vscode';
const MARK = '/* chen-tools:always-rendered */';
const ANCHOR =
  '  const filtered = /* @__PURE__ */ new Map();\n' +
  '  const ghostFaintRanges = [];\n' +
  '  const selectionOverlayRanges = [];\n' +
  '  const selectionOrCursorOverlaps = (range) => {\n';
const PATCHED =
  `  ${MARK} cursorPositions.length = 0; activeLines.clear(); rawRanges.length = 0;\n` +
  '  const filtered = /* @__PURE__ */ new Map();\n' +
  '  const ghostFaintRanges = [];\n' +
  '  const selectionOverlayRanges = [];\n' +
  `  const selectionOrCursorOverlaps = (range) => {\n    ${MARK} return false;\n`;

// 返回 'patched'(刚补上) | 'already'(本来就有) | 'anchor-missing'(新版代码变了,没动)
function apply(extDir) {
  const file = path.join(extDir, 'dist', 'extension.js');
  const src = fs.readFileSync(file, 'utf8');
  if (src.includes(MARK)) return 'already';
  if (src.split(ANCHOR).length !== 2) return 'anchor-missing';
  fs.writeFileSync(file, src.replace(ANCHOR, PATCHED));
  return 'patched';
}

// 返回 'undone' | 'not-patched'
function undo(extDir) {
  const file = path.join(extDir, 'dist', 'extension.js');
  const src = fs.readFileSync(file, 'utf8');
  if (!src.includes(PATCHED)) return 'not-patched';
  fs.writeFileSync(file, src.replace(PATCHED, ANCHOR));
  return 'undone';
}

function activate(context) {
  const vscode = require('vscode');
  const ext = vscode.extensions.getExtension(EXT_ID);
  if (!ext) return;
  let result;
  try { result = apply(ext.extensionPath); } catch (e) { result = 'error: ' + e.message; }
  const seenKey = 'mdInlinePatch.warned.' + ext.packageJSON.version;
  if (result === 'patched') {
    vscode.window.showInformationMessage('Markdown 插件更新了,「点了也不显示符号」已重新补上,重新加载窗口后生效。', '重新加载')
      .then((pick) => pick && vscode.commands.executeCommand('workbench.action.reloadWindow'));
  } else if (result !== 'already' && !context.globalState.get(seenKey)) {
    context.globalState.update(seenKey, true);
    vscode.window.showWarningMessage('Markdown 插件新版改了代码,「点了也不显示符号」没补上(' + result + ')。告诉 AI 修 小陈工具箱/src/mdInlinePatch.js。');
  }
}

module.exports = { apply, undo, activate, EXT_ID };

if (require.main === module) {
  const [dir, flag] = process.argv.slice(2);
  if (!dir) { console.error('用法: node mdInlinePatch.js <插件目录> [--undo]'); process.exit(1); }
  console.log(flag === '--undo' ? undo(dir) : apply(dir));
}
