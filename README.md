# ADE Blue

Windows 바탕화면 오른쪽에 고정되는 작은 위젯과, 프로젝트마다 여러 AI 모델에게 작업을 맡기고 진행 상황을 한눈에 보는 ADE를 하나로 묶은 도구입니다. 위젯의 **작업 시작**을 누르면 지시를 내리는 Pi 콘솔과 진행을 보는 관제 창이 함께 열립니다. 모델은 각자 본인 계정(구독 로그인, API 키, 클라우드, 로컬 모델)으로 연결해 사용합니다.
## 준비물

`Install.ps1`이 먼저 환경을 점검하며, 빠진 항목이 있으면 설치 명령을 안내하고 중단합니다(자동으로 설치하지 않습니다).

| 준비물 | 설치 |
|---|---|
| Windows 10 이상 (Windows 11에서 검증) | |
| Node.js 22.19 이상 | `winget install OpenJS.NodeJS.LTS` |
| Git | `winget install Git.Git` |
| Windows Terminal | `winget install Microsoft.WindowsTerminal` |
| .NET 10 SDK | 첫 설치에서 화면 조작 도우미(`AdeDesktop.exe`)를 빌드합니다. Desktop Runtime 10도 함께 설치됩니다. `winget install Microsoft.DotNet.SDK.10` |
| GitHub CLI와 로그인 | 저장소 복제와 위젯 Release 내려받기에 사용합니다. `winget install GitHub.cli` 후 `gh auth login` |
| WebView2 런타임 | 보통 기본 설치되어 있습니다. 없으면 `winget install Microsoft.EdgeWebView2Runtime` |
| PowerShell 7.5 이상 | Claude·AGY 사용량 막대를 켤 때만 필요합니다. `winget install Microsoft.PowerShell` |

## 설치

1. 저장소를 복제하고 해당 폴더로 이동합니다. 공개 저장소이며 위젯 Release 내려받기에 `gh` CLI를 사용하므로 `gh auth login`을 먼저 완료해 두세요. 나중에 옮기지 않을 폴더에 받는 것이 좋습니다(경로를 옮기면 자동 시작 예약 작업을 다시 등록해야 합니다).

   ```powershell
   gh repo clone <소유자>/ADE-Blue
   ```

   ```powershell
   cd ADE-Blue
   ```

2. 설치 스크립트를 실행합니다. 다시 실행해도 이미 완료된 단계는 건너뛰며, 기존 설정과 데이터는 덮어쓰지 않습니다.

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File Install.ps1
   ```

   설치 스크립트는 아래 순서로 동작합니다.
   - 준비물 확인
   - `settings/`가 없으면 `settings.example/`의 `settings.json`, `mcp-config.toml`, `.env.example`(→ `.env`) 복사
   - `ADE`에서 `npm ci` 실행 및 화면 조작 도우미 빌드(Playwright 브라우저는 설치 여부를 물은 뒤 진행)
   - 위젯 실행 파일(`app/AdeBlue.exe`)이 없으면 Release에서 `AdeBlue-widget.zip` 내려받기
   - 로그인 자동 시작(Windows 예약 작업 `ADE Blue Widget`) 등록 후 위젯 실행

   주요 옵션:
   - `-Build`: Release에서 내려받지 않고 .NET 10 SDK로 위젯을 직접 빌드합니다.
   - `-NoStartup`, `-NoStart`: 자동 시작 등록 또는 위젯 자동 실행을 건너뜁니다.
   - `-InstallBrowser`, `-SkipBrowser`: 브라우저 설치 여부를 묻지 않고 설치하거나 건너뜁니다.

3. ADE가 관리할 프로젝트 폴더를 지정합니다. `settings/settings.json`의 `projects.roots`에 상위 폴더를 적으면 그 바로 아래 하위 폴더들이 프로젝트로 등록됩니다(아래 '설정' 참고).
4. 모델 연결을 하나 이상 구성합니다: [연결 만들기](안내/연결/연결%20만들기.md). 설정을 마친 뒤 `ADE` 폴더에서 `npm run doctor`를 실행해 연결 상태를 확인합니다.
5. 위젯의 **작업 시작**을 눌러 Pi 콘솔을 열고 지시를 입력합니다. Pi 콘솔과 관제 화면 사용법은 [ADE README](ADE/README.md)에, AGY·Claude CLI·Copilot 구독 우선 라우팅이나 Worker 경유 같은 선택 기능은 [선택 기능](안내/연결/선택%20기능.md)에 정리되어 있습니다.

처음 설치하셨다면 [첫 설치 확인표](안내/첫%20설치%20확인표.md)를 채워 공유해 주세요.

## 설정

사용자 설정 파일은 모두 저장소 안의 `settings/` 폴더에 두며, Git 추적 대상에서 제외되어 `git pull`과 충돌하지 않습니다.

| 파일 | 내용 |
|---|---|
| `settings/settings.json` | 포트, 기록 폴더, 프로젝트 폴더, 모델 연결, 라우팅, 위젯 설정. 각 키의 설명과 기본값은 [설정 예시](settings.example/INDEX.md) |
| `settings/.env` | API 키와 클라우드 자격 증명 |
| `settings/models.json` | 로컬·호환 엔드포인트 및 내장 목록에 없는 모델 추가(선택) |
| `settings/mcp-config.toml` | ADE에 연결할 MCP 서버 목록(선택) |

가장 먼저 설정할 항목은 `projects.roots`(프로젝트 상위 폴더)입니다. 지정한 폴더 바로 아래의 하위 폴더들이 프로젝트로 등록되며, 모델은 등록된 프로젝트 안의 파일만 다룹니다. 설정을 바꾼 뒤에는 ADE 서버(`ADE\restart-ade.cmd`)와 위젯을 다시 실행하세요.

## 위젯

위젯은 지정한 모니터(`widget.monitor`, 기본값은 주 모니터) 작업 영역의 오른쪽 위에 고정되며, 모니터 배율에 맞춰 크기가 조절됩니다(100% 기준 폭 432px). 초기 상태에서는 제목 "ADE Blue"와 **작업 시작** 버튼만 표시됩니다.

- **오늘의 할 일:** `widget.todo.source`에 JSON 파일 경로를 지정하면 '내가 할 일'과 '에이전트가 이어갈 일'을 표시하고, 파일이 바뀔 때마다 자동으로 다시 그립니다. 위젯은 파일을 읽기만 하므로 직접 편집하거나 다른 도구로 갱신할 수 있습니다.
- **사용량:** `widget.usage`에 등록한 항목마다 `data/usage-<id>.json`을 읽어 남은 한도를 막대로 표시합니다. Claude Code 구독 사용량은 [Refresh-ClaudeUsage.ps1](Refresh-ClaudeUsage.ps1), AGY 구독 사용량은 [Refresh-AgyUsage.ps1](Refresh-AgyUsage.ps1)로 조회할 수 있습니다. 읽은 지 2시간이 넘었거나 한도의 초기화 시각이 지난 값은 위젯이 이 스크립트를 스스로 돌려 새로 읽습니다(모델 호출 없음).
- **작업 표시줄 막대:** 사용량을 등록하면 작업 표시줄에도 막대가 나타납니다. 마우스를 올려 두면 사용량 상세가 열리고, 벗어나면 닫힙니다. 상세 안을 누르면 고정되어 `Esc`를 누르거나 다른 앱을 누를 때까지 남습니다. 막대를 왼쪽 클릭하면 바탕화면의 위젯이 맨 위로 올라오고, 위·아래 화살표로 할 일을 골라 `Enter`로 열 수 있습니다. 다른 앱을 누르거나 막대를 다시 클릭하거나 `Esc`를 누르면 제자리로 돌아갑니다. 할 일 출처를 설정하지 않았으면 클릭이 사용량 상세를 고정해서 엽니다.
- 두 파일의 형식, 예시, Claude·AGY 사용량 설정 방법은 [할 일 형식](안내/할%20일%20형식.md)을 참고하세요.
- 위젯이나 알림 영역 아이콘을 오른쪽 클릭하면 관제 열기, 최근 세션, 작업 시작, 할 일 갱신 일시정지(할 일 출처가 설정된 경우), 보이기·숨기기, 사용량 상세·새로고침(막대가 있을 때), 폴더 열기, 종료 메뉴가 열립니다. `Ctrl+Shift+M`으로 관제 화면을 바로 열 수 있습니다.
- 수동 켜기·끄기: 저장소 루트에서 `powershell -NoProfile -ExecutionPolicy Bypass -File Start-Widget.ps1`(종료는 `Stop-Widget.ps1`). 로그인 자동 시작을 다시 등록하려면 `Enable-Startup.ps1`을 실행합니다.
- 색상은 [theme.json](theme.json)의 3-Tier OKLCH 토큰(라이트·다크 모드)으로 정의되어 있습니다. 기본값(`widget.theme: "system"`)은 Windows 앱 테마를 실시간으로 따르며, 위젯 헤더의 테마 토글 버튼이나 오른쪽 클릭 메뉴(**테마**)로 라이트·다크를 즉시 전환할 수 있습니다(수동 선택은 `data/theme-preference.txt`에 저장되며, 이 파일을 지우면 다시 `settings.json`의 `widget.theme`을 따릅니다).

## 문제가 생기면

1. `ADE` 폴더에서 `npm run doctor`를 실행하면 준비물, 설정, 포트, 연결별 상태와 해결 방법을 한 줄씩 확인할 수 있습니다.
2. 위젯이 실제로 읽은 설정은 `app\AdeBlue.exe --print-settings`로 확인합니다.
3. 문제를 제보할 때는 GitHub Issue에 아래 명령의 출력을 붙여 넣어 주세요. 사용자 이름과 비밀 값은 자동으로 가려집니다. API 키, 토큰, `settings/.env`, 런타임 폴더의 `pi-auth.json`은 절대 공유하지 마세요.

   ```powershell
   npm run doctor -- --report
   ```

## 갱신

1. 진행 중인 작업을 마무리하고 열린 Pi 콘솔을 모두 닫습니다. 파일 잠금으로 의존성 설치가 실패하지 않도록 위젯도 종료합니다.

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File Stop-Widget.ps1
   ```

2. 최신 변경을 가져옵니다.

   ```powershell
   git pull
   ```

3. 새 위젯 실행 파일을 받으려면 `app` 폴더를 삭제합니다(`Install.ps1`은 `app` 폴더에 실행 파일이 남아 있으면 다시 내려받지 않습니다). 화면 조작 도우미가 변경된 경우에는 `ADE` 폴더에서 `npm run desktop:build`도 함께 실행합니다.
4. 설치 스크립트를 다시 실행해 의존성을 맞추고 위젯을 켭니다.

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File Install.ps1
   ```

5. ADE 서버가 실행 중이었다면 `ADE\restart-ade.cmd`로 다시 시작합니다.

### `v0.2.x`(ADE Next)에서 올라올 때

이름이 ADE Next에서 ADE Blue로 바뀌었습니다. 실행 파일은 `AdeNext.exe`에서 `AdeBlue.exe`로, 자동 시작 예약 작업은 `ADE Next Widget`에서 `ADE Blue Widget`으로 바뀝니다. 설정(`settings/`)과 데이터(`data/`)는 그대로 씁니다.

- 위 1~5단계를 그대로 따르면 됩니다. 설치 스크립트가 켜져 있는 예전 위젯을 멈추고, 새 이름으로 등록한 뒤 예전 이름의 예약 작업과 실행 파일을 지웁니다.
- 할 일·사용량 갱신을 예약해 두었다면 설치 뒤에 바로 다시 등록합니다. `app` 폴더를 지우면 예전 작업이 쓰던 실행기도 없어져, 다시 등록할 때까지 갱신이 멈춥니다. 예전 이름의 작업은 새 작업이 등록되면 함께 지워집니다. 쓰지 않는 줄은 `-Provider claude`나 `-Provider agy`로 골라 등록합니다. 주기를 바꿔 쓰고 있었다면 이때 다시 적습니다.

  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File Register-TodoTask.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File Register-UsageTasks.ps1
  ```

- 할 일을 동기화 폴더로 내보내고 있었다면 파일 이름이 `ADE Blue 할 일.json`, `ADE Blue 할 일.md`로 바뀝니다. 예전 이름의 두 파일은 더 고쳐지지 않으니 직접 지웁니다. Claude가 쓰는 요청함은 예전 이름(`ADE Next 요청함.json`)도 계속 읽습니다.
- 저장소 이름이 `ADE-Blue`로 바뀌어도 예전에 받은 폴더에서 `git pull`은 그대로 됩니다. 폴더 이름은 바꾸지 않아도 됩니다.

### `v0.1.0`(Codex Next)에서 올라올 때

`v0.2.0`에서 위젯 실행 파일과 예약 작업의 이름이 `CodexNext.exe`, `Codex Next Widget`에서 `AdeNext.exe`, `ADE Next Widget`으로 바뀌었습니다. `v0.2.x`를 거치지 않고 바로 올려도 설치 스크립트가 예전 이름의 예약 작업과 실행 파일을 지우고 `ADE Blue`로 등록합니다. 설정 폴더 위치를 환경변수로 바꿔 쓰고 있었다면 `CODEXNEXT_SETTINGS_DIR`을 `ADE_SETTINGS_DIR`로 고칩니다.

## 제거

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File Uninstall.ps1
```

위젯을 종료하고 로그인 자동 시작 예약 작업을 삭제합니다. `settings/`, `data/`, 기록 폴더는 그대로 남습니다. 완전히 제거하려면 그 뒤에 저장소 폴더를 삭제하세요.

## 한계

- 예약 작업 이름 `ADE Blue Widget`은 PC 전체에서 하나만 등록할 수 있습니다. 같은 PC의 다른 Windows 계정이나 다른 폴더에 중복 설치하면 `Enable-Startup.ps1`이 중단됩니다. 한 PC에는 한 계정, 한 폴더에만 설치하세요.
- 위젯은 Windows 탐색기(Explorer) 바탕화면 창에 붙어 동작합니다. 바탕화면 구조가 바뀌면 일반 창으로 뜰 수 있으며, Explorer를 재시작한 뒤 위젯이 사라졌다면 `Start-Widget.ps1`으로 다시 실행하면 됩니다.
- 화면 배율은 100·125·150·200% 렌더 검사로 확인했고, 듀얼 모니터와 원격 데스크톱 전환은 실제 장비에서 검증하지 않았습니다.
- 할 일 영역이 비어 있을 때 위젯 높이를 내용에 맞게 더 줄이는 부분은 추후 개선 예정입니다.
- 응답 내용과 위임 여부는 모델이 판단하므로, 중요한 변경은 결과물을 직접 확인하세요.

## 구성

| 폴더·파일 | 내용 |
|---|---|
| [ADE](ADE/README.md) | 서버, Pi 콘솔, 관제 화면 (Node.js) |
| [src](src/) | 위젯 (.NET Windows Forms) |
| [안내](안내/) | 연결 만들기, 선택 기능, 할 일 형식, 첫 설치 확인표 |
| [settings.example](settings.example/INDEX.md) | 설정 예시 |
| [검증](검증/) | 전체 검사(`검증\전체 검사.ps1`), 설정 읽기 비교, 빈 환경 검사 |
| `Install.ps1`, `Uninstall.ps1`, `Start-Widget.ps1`, `Stop-Widget.ps1` | 설치 및 위젯 제어 스크립트 |
