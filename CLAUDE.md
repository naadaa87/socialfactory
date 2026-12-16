# 소셜팩토리 건대 — Claude 작업 안내

공통 지침은 `AGENTS.md`에 있습니다(Claude·Codex 공용). 아래 줄이 그 내용을 불러옵니다.

@AGENTS.md

## Claude 전용
- `.claude/settings.json`
  - 세션이 시작될 때 `scripts/claude-cloud-setup.sh`를 실행합니다. 클라우드에서만 동작하며, Node(`node:sqlite`)가 없으면 nvm으로 Node 24를 설치합니다.
  - 배포(`wrangler deploy`·`pages deploy`), D1 실행, 비밀값 설정, `gh pr merge`, `git push origin main`은 매번 확인을 묻습니다.
  - `dist/`의 비밀값 파일은 읽지 못하게 막아 둡니다.
- 클라우드 세션의 GitHub 연결은 Claude GitHub 앱이 아니라 `/web-setup`(사용자 `gh` 로그인 정보)으로 되어 있습니다. 그래서 PR 자동 수정(Auto-fix)은 쓸 수 없고, PR 점검 결과는 `gh pr checks`로 직접 확인합니다.
- 공통 규칙을 바꿀 때는 이 파일이 아니라 `AGENTS.md`를 고칩니다.
