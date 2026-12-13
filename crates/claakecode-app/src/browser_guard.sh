# Claake Code sources this file before every agent shell command (the chat `bash` tool and
# Prime's REPL `bash()`). Google Chrome started with --headless and no --user-data-dir runs on
# the user's real profile; Chrome then reports its settings as corrupted and keeps asking to
# reset them. The check reads the command text, so nothing has to start for it to decide.
case $BASH_EXECUTION_STRING in
*--headless*)
  case $BASH_EXECUTION_STRING in
  *--user-data-dir*) ;;
  *"Google Chrome"* | *google-chrome*)
    printf '%s\n' "Blocked by Claake Code: headless Google Chrome without --user-data-dir runs on the user's real Chrome profile and corrupts it. Add --user-data-dir=\"\$(mktemp -d)\", or use Playwright (npx playwright screenshot <url> <file.png>), which runs its own browser with a temporary profile." >&2
    exit 126
    ;;
  esac
  ;;
esac
