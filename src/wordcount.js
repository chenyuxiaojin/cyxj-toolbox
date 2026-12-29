// 稿子字数 + 念稿时长:显示在窗口右下角状态栏。选中一段就只算选中的。
const vscode = require('vscode');

const LANGS = new Set(['markdown', 'plaintext']);

// 去掉不会念出口的东西:文件头属性、代码块、注释、标题行、图片、链接地址
function spokenText(text) {
  return text
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^\s{0,3}#{1,6}\s.*$/gm, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/!\[\[[^\]]*\]\]/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '');
}

// 汉字每个算 1,数字每位算 1,英文单词每个算 2(按念出来的长短估)
function count(text) {
  const t = spokenText(text);
  const han = (t.match(/\p{Script=Han}/gu) || []).length;
  const digits = (t.match(/\d/g) || []).length;
  const words = (t.match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g) || []).length;
  return han + digits + words * 2;
}

function formatDuration(seconds) {
  const s = Math.round(seconds);
  if (s < 60) return `${s} 秒`;
  return `${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒`;
}

function activate(context) {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 200);
  context.subscriptions.push(item);

  const update = () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || !LANGS.has(editor.document.languageId)) {
      item.hide();
      return;
    }
    const wpm = vscode.workspace.getConfiguration('chenTools').get('wordsPerMinute') || 300;
    const selected = editor.selections.filter((s) => !s.isEmpty);
    const text = selected.length
      ? selected.map((s) => editor.document.getText(s)).join('\n')
      : editor.document.getText();
    const n = count(text);
    item.text = `${selected.length ? '选中 ' : ''}${n.toLocaleString('en-US')} 字 · 约 ${formatDuration((n / wpm) * 60)}`;
    item.tooltip = `按每分钟 ${wpm} 字估的念稿时长。\n汉字每个算 1,数字每位算 1,英文单词每个算 2;\n标题行、代码块、图片、链接地址不算。`;
    item.show();
  };

  let timer;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(update, 150);
  };

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(update),
    vscode.window.onDidChangeTextEditorSelection(schedule),
    vscode.workspace.onDidChangeTextDocument(schedule),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('chenTools') && update()),
    { dispose: () => clearTimeout(timer) }
  );
  update();
}

module.exports = { activate, count, spokenText, formatDuration };
