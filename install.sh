#!/bin/bash
# 重新打包并装进 VS Code。装完在 VS Code 里重新加载窗口生效。
set -euo pipefail
cd "$(dirname "$0")"

CODE="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
VSIX="chen-tools.vsix"

npx --yes @vscode/vsce package --allow-missing-repository --skip-license --out "$VSIX"
"$CODE" --install-extension "$VSIX" --force
echo "装好了。在 VS Code 里按 Cmd+Shift+P → Reload Window 生效。"
