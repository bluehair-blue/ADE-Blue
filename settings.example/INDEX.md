# 설정 예시

사용자 설정 파일의 예시 모음입니다. 저장소 루트에 `settings/` 폴더로 복사한 뒤 필요한 값을 채워 사용합니다. `settings/`는 Git 추적에서 제외되므로 `git pull`과 충돌하지 않습니다. 폴더나 파일이 없으면 내장 기본값으로 시작합니다.

```powershell
Copy-Item settings.example settings -Recurse
Rename-Item settings\.env.example .env
```

## 파일 목록

| 파일 | 설명 |
|---|---|
| [settings.json](settings.json) | 경로, 포트, 프로젝트, 연결, 라우팅, 위젯 설정. 예시 파일의 값이 곧 기본값입니다 |
| [.env.example](.env.example) | API 키와 클라우드 자격 증명. `settings/.env`로 이름을 바꿔 사용합니다 |
| [priorities.example.json](priorities.example.json) | 할 일 파일 예시. 로컬 경로가 없어 어느 PC에서나 `widget.todo.source`에 그대로 지정해 테스트할 수 있습니다(`Install.ps1`은 `settings/`로 복사하지 않습니다) |
| [mcp-config.toml](mcp-config.toml) | ADE에 연결할 MCP 서버 목록. `settings/`에 두면 런타임 폴더의 파일보다 우선해 읽습니다. 없으면 MCP 서버 0개로 시작합니다 |
| `models.json`(예시 없음) | 로컬·호환 엔드포인트 및 Pi 내장 목록에 없는 모델 정의(예: Pi 1.11.0의 `google-vertex`에 없는 `gemini-helium`). 형식과 예시는 [로컬 모델](../안내/연결/로컬%20모델.md)을 참고하세요. 폴더째 복사했을 때 존재하지 않는 서버가 연결로 잡히지 않도록 예시 파일은 두지 않습니다 |
| `todo-connector.json`(예시 없음) | 할 일 커넥터 Worker의 주소와 쓰기 키. [Deploy-TodoConnector.ps1](../todo-connector/Deploy-TodoConnector.ps1)이 만듭니다 |
| `egress-hub.json`, `vertex-routes.json`, `vertex-endpoint.json`(예시 없음) | 선택 기능용 설정 파일. `settings/`에 있으면 런타임 폴더의 파일보다 우선합니다([선택 기능](../안내/연결/선택%20기능.md)) |

## `settings.json` 일반 설정

| 키 | 설명 | 기본값 |
|---|---|---|
| `runtimeDir` | 실행 기록과 세션이 저장되는 폴더 | `runtime` (저장소 안) |
| `port` | ADE 서버 포트 | `47950` |
| `policyFile` | 워커 프롬프트 맨 앞에 넣는 개인 지침 파일. `<!-- BEGIN HUMAN FOLDER ORGANIZATION -->`과 `<!-- END HUMAN FOLDER ORGANIZATION -->` 사이만 읽어 넣습니다. 지정한 파일을 읽지 못하거나 표식이 깨져 있으면 지시를 보내지 않고 멈춥니다 | 비움 (지침 없음) |
| `skillsDir` | Pi 메인이 불러오는 공용 스킬 폴더. 하위 폴더마다 `SKILL.md` 파일 하나를 둡니다 | 비움 (스킬 없음) |
| `projects.roots` | 하위 폴더를 프로젝트로 자동 등록할 상위 폴더 목록. 경로 문자열이나 `{ "path": …, "category": …, "nested": […] }` 형식을 받습니다. `category`는 프로젝트 분류명(기본값은 폴더 이름)이며, `nested`에 적은 하위 폴더는 한 단계 더 들어가 그 아래 폴더를 프로젝트로 등록합니다. `_`나 `.`으로 시작하는 폴더는 건너뜁니다 | 비움 (프로젝트 0개) |
| `projects.paths` | 개별적으로 추가할 프로젝트 폴더 목록 | 비움 |
| `projects.workspaceRoot` | 상대 경로 기준이자 전체 접근을 허용하는 작업 공간 루트. 지정하면 프롬프트에 `Workspace root:`로 포함됩니다 | 비움 |
| `projects.newProjectDir` | 관제 화면이나 첫 지시로 새 프로젝트를 만들 때의 기본 위치 | 첫 번째 `roots` |
| `projects.notes` | 시스템 프롬프트에 포함할 작업 공간 설명 한 단락 | 비움 |
| `projects.indexSkip` | 프롬프트의 프로젝트 폴더 목록에서 제외할 폴더 이름(`node_modules`, `.git`, `.env` 등은 항상 제외) | 비움 |
| `widget.font` | 위젯 글꼴 이름. 설치되어 있지 않으면 맑은 고딕을 사용합니다 | 비움 (Noto Sans KR, 없으면 맑은 고딕) |
| `widget.monitor` | 위젯을 표시할 모니터. `"primary"`(주 모니터), 번호(`2`는 `\\.\DISPLAY2`), 또는 장치 이름을 받습니다. 없는 모니터를 적으면 주 모니터에 표시합니다. 장치 이름은 `app\AdeBlue.exe --print-settings`의 `screens`에서 확인할 수 있으며, 변경 후 위젯을 다시 시작해야 적용됩니다 | `primary` |
| `widget.todo.source` | '오늘의 할 일' JSON 파일 경로. 비우면 할 일 영역을 표시하지 않습니다([할 일 형식](../안내/할%20일%20형식.md)) | 비움 |
| `widget.todo.model` | 선택. 자동 할 일 갱신(`Refresh-Todo.ps1`)이 사용할 모델 ID | `gemini-helium` |
| `widget.todo.thinkingLevel` | 선택. 자동 할 일 갱신의 추론 수준(`low`·`medium`·`high`·`xhigh`) | `high` |
| `widget.todo.maxAgeDays` | 선택. 자동 할 일 갱신이 훑을 최근 세션 일수 | `14` |
| `widget.todo.cloudFolder` | 선택. Claude(Duet 등)가 읽도록 할 일 사본(`ADE Blue 할 일.json`, `.md`)을 내보낼 동기화 폴더(예: Google Drive for desktop의 `G:/내 드라이브/ADE Blue`). 폴더의 상위가 없으면(동기화 앱이 꺼짐) 쓰지 않습니다([Claude에서 읽기](../안내/할%20일%20형식.md#claude에서-읽기)) | 비움 (내보내지 않음) |
| `widget.usage` | 사용량 막대 목록. 항목마다 `id`(`data/usage-<id>.json`), `label`(표시 이름), 선택 `link`(클릭 시 열 URL)를 적습니다. 비우면 사용량 영역을 표시하지 않습니다 | 비움 |
| `widget.taskbar` | 작업 표시줄 상시 사용량 위젯 설정(`enabled`, `position`: `"left"` 또는 `"right"`, `offset`: 0~2000 논리 픽셀). 다른 작업 표시줄 위젯·앱 아이콘·시스템 트레이와 겹치지 않는 빈 구간에 자동 배치됩니다 | 켜짐, `"left"`, `0` |

워커와 Pi는 `workspaceRoot`, `roots`, `paths`에 등록된 폴더 내부만 다룹니다. 그 밖을 가리키는 경로와 심볼릭 링크·정션은 거부합니다.

예시 — 문서 폴더의 `Projects` 아래 폴더들과 `D:\tools` 아래 폴더들을 프로젝트로 등록하는 설정:

```json
"projects": {
  "roots": [
    { "path": "~/Documents/Projects", "category": "projects" },
    { "path": "D:/tools", "category": "tools" }
  ]
}
```

- 상대 경로는 저장소 루트를 기준으로 해석하며, `~`와 `%USERPROFILE%` 같은 환경변수를 사용할 수 있습니다.
- 환경변수 `ADE_RUNTIME_DIR`, `ADE_PORT`, `ADE_LIBRARY_ROOT`, `ADE_MCP_CONFIG`가 설정되어 있으면 `settings.json`보다 우선합니다.
- `settings/` 폴더 위치 자체는 `ADE_SETTINGS_DIR` 환경변수로 바꿀 수 있습니다.
- 알 수 없는 키는 무시됩니다.

## 연결과 라우팅

| 키 | 설명 | 기본값 |
|---|---|---|
| `connections` | 모델 연결 목록. 항목마다 `id`(영문·숫자·`-`·`_`, 최대 40자), `label`(표시 이름), `provider`(Pi 공급자 ID 또는 `models.json` 공급자 이름), `model`(기본 모델), `transport`(`pi` 또는 Claude Code 전용 `claude-cli`)를 적습니다 | 비움 |
| `defaults.main` | Pi 메인을 처음 열 때 사용할 기본 연결. 연결 `id` 문자열 또는 `{ "connection", "model", "thinkingLevel" }` 객체 | 첫 번째 활성 연결 |
| `defaults.worker` | 위임 시 모델을 지정하지 않았을 때 사용할 기본 연결·모델·추론 수준 | 첫 번째 활성 연결, `medium` |
| `defaults.consult` | `/triad` 협의 자리 우선순위. 디렉터와 다른 앞의 두 연결을 기본으로 선택합니다 | `connections` 순서 |
| `routing.copilotFirst` | GitHub Copilot에 로그인되어 있으면 다른 연결의 모델 요청도 Copilot으로 먼저 보내고, 한도 소진·오류 시 원래 연결로 넘깁니다 | `false` |
| `routing.agyFirst` | Gemini 요청(Pi 메인 `agy acp`, 위임 워커, 협의 의견)을 이 PC의 AGY CLI 구독으로 먼저 보내고, 주간 잔여량이 기준 미만으로 떨어지거나 오류가 나면 기존 연결(Copilot → Vertex)로 자동 인계합니다 | `false` |
| `routing.claudeCliFirst` | Anthropic 위임 워커·협의 요청을 이 PC의 Claude Code CLI 구독으로 먼저 보내고, 주간 잔여량이 기준 미만으로 떨어지거나 오류가 나면 같은 워커의 Pi 세션(Copilot → Anthropic API)으로 자동 인계합니다 | `false` |
| `routing.quotaReserveRatio` | AGY·Claude CLI 구독의 주간 한도 잔여 비율 기준(0 이상 1 미만). 주간 잔여량이 이 값 미만으로 내려가면 주간 리셋 시각까지 기존 연결로 자동 인계합니다 | `0.2` (20%) |
| `claudeExe` | `claude-cli` 또는 `routing.claudeCliFirst`가 실행할 Claude Code 경로. 비우면 `~/.local/bin`과 PATH에서 찾습니다 | 비움 |
| `agyExe` | `routing.agyFirst`가 실행할 AGY CLI 경로. 비우면 `%LOCALAPPDATA%\agy\bin`과 PATH에서 찾습니다 | 비움 |

`connections`에 적은 순서가 관제 화면, Pi `/model` 목록, 위임 도구의 선택지 순서로 쓰입니다. 연결별 인증 방법과 예시는 [연결 만들기](../안내/연결/연결%20만들기.md)를 참고하세요.
