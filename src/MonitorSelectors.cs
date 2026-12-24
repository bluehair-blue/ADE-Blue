namespace AdeBlue;

// 위젯의 관제 창이 ADE 화면(ADE/public)에서 찾는 DOM 선택자 계약.
// 이름을 바꾸면 검증/관제 선택자 계약.mjs와 ADE/tests/widget-contract.test.mjs로 맞물림을 확인한다.
static class MonitorSelectors
{
    internal const string ProjectName = "#project-name";
    internal const string SessionReaderOpen = ".session-reader[open]";
    internal const string SessionLoadedKey = "loadedKey";
    internal const string OpenDialog = "dialog[open]";
    internal const string PendingInputScript =
        $"Boolean(document.querySelector('{OpenDialog}') || document.activeElement?.matches('input,textarea,select,[contenteditable=true]'))";
}
