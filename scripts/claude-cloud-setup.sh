#!/bin/bash
# Claude 클라우드 세션이 시작될 때 실행됩니다 (.claude/settings.json 의 SessionStart).
# 이 컴퓨터(로컬)에서는 아무것도 하지 않습니다.
# 테스트는 node:sqlite 를 쓰므로 Node 22.13 이상이 필요합니다. 없으면 nvm 으로 Node 24를 설치합니다.

[ "$CLAUDE_CODE_REMOTE" = "true" ] || exit 0

has_sqlite() { node -e "import('node:sqlite').then(()=>process.exit(0),()=>process.exit(1))" >/dev/null 2>&1; }

if has_sqlite; then
  echo "소셜팩토리: Node $(node --version) 준비됨"
  exit 0
fi

export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [ -s "$NVM_DIR/nvm.sh" ]; then
  . "$NVM_DIR/nvm.sh"
  if nvm install 24 >/dev/null 2>&1 && nvm use 24 >/dev/null 2>&1; then
    node_bin="$(dirname "$(nvm which 24)")"
    [ -n "$CLAUDE_ENV_FILE" ] && echo "export PATH=\"$node_bin:\$PATH\"" >> "$CLAUDE_ENV_FILE"
  fi
fi

if has_sqlite; then
  echo "소셜팩토리: Node $(node --version) 설치·전환 완료"
else
  echo "소셜팩토리 경고: Node 22.13 이상을 준비하지 못했습니다. 테스트(node --test tests/*.test.mjs)가 실패할 수 있습니다." >&2
fi
exit 0
