#!/bin/sh
# drover-hooks: an agent tells Drover what it is doing, from its own hooks.
#
#   report.sh <event>          the hook's JSON arrives on stdin
#
# Each call replaces one small file, <state dir>/reports/<session id>.json:
#
#   {"v":1,"session":"<id>","state":"blocked","event":"permission","at":1766200000,"message":"Bash","pane":"%40","agent":"claude"}
#
# The Drover daemon reads it (core/agent-reports.js) and no longer has to read the agent's terminal to learn that a
# turn started, ended, failed, or stopped on a question. Nothing else is written: no prompt, no command, no path.
# With tmux, the window also gets the option @drover_state, for a status line: #{@drover_state}.
#
# It never blocks a turn and never fails one: every path ends in exit 0, and it writes nothing to stdout but an answer.
# POSIX sh and awk only. DROVER_HOOKS=0 turns it off; DROVER_HOOKS_TMUX=0 leaves the window option alone.
#
# Answers by request id, on a machine that opted in (`drover integration answers on` makes <state dir>/hook-answers):
# a permission dialog (the PermissionRequest hook, `report.sh permission`) is also handed to this machine's Drover
# daemon, which holds it until any client answers it by its id, and that answer is printed for Claude Code to read: the
# dialog closes. It stays usable in the pane meanwhile, and an answer there wins. It fails open: no daemon listening
# within half a second, no curl, no auth file, an error or no answer prints nothing, and the dialog is the owner's as
# it always was. Only this machine's loopback is ever asked, and only a decision is printed.

[ "${DROVER_HOOKS:-1}" = "0" ] && exit 0
event=${1:-}
[ -n "$event" ] || exit 0

input=$(cat 2>/dev/null || true)

# The first "key":"value" in the hook's JSON. The fields read here (session_id, notification_type, tool_name) are
# top-level and come before any nested object, and a quote inside a JSON string is escaped, so the first exact match
# is the field itself. Values with an escape in them are not taken (none of these has one).
field() {
  printf '%s' "$input" | awk -v k="$1" 'BEGIN { RS = "\001" } {
    p = "\"" k "\""; i = index($0, p); if (!i) exit
    rest = substr($0, i + length(p))
    if (match(rest, /^[ \t\r\n]*:[ \t\r\n]*"/) == 0) exit
    rest = substr(rest, RLENGTH + 1)
    j = index(rest, "\""); if (!j) exit
    v = substr(rest, 1, j - 1)
    if (v ~ /\\/) exit
    printf "%s", v
  }' 2>/dev/null
}

session=$(field session_id)
state=''
message=''
case "$event" in
  start)       state=idle ;;
  prompt)      state=working ;;
  ask)         state=blocked; message=$(field tool_name) ;;       # AskUserQuestion, ExitPlanMode: a question is up
  answered)    state=working ;;
  permission)  state=blocked; message=$(field tool_name) ;;
  elicitation) state=blocked ;;
  elicited)    state=working ;;
  notify)
    case "$(field notification_type)" in
      permission_prompt)  state=blocked; event=permission ;;
      elicitation_dialog) state=blocked; event=elicitation ;;
      idle_prompt)        state=idle; event=idle ;;                # waiting for a prompt is idle, not a question
      *) exit 0 ;;
    esac ;;
  stop)        state=idle ;;
  interrupt)   state=idle ;;
  failed)      state=error ;;
  end)         state=end ;;
  *) exit 0 ;;
esac

# A report is filed under the session id; without one (an agent whose hook passes none), under its tmux pane.
pane=${TMUX_PANE:-}
case "$pane" in %[0-9]*) ;; *) pane='' ;; esac
case "$session" in
  ''|*[!A-Za-z0-9_-]*) session=''; [ -n "$pane" ] || exit 0; name="pane-${pane#%}" ;;
  *) name=$session ;;
esac
case "$message" in *[!A-Za-z0-9_.:-]*) message='' ;; esac          # a tool name only; anything else is dropped

base=${DROVER_STATE:-${APXW_STATE:-$HOME/.local/state/drover}}
dir=$base/reports
if [ "$state" = "end" ]; then
  rm -f "$dir/$name.json" 2>/dev/null
else
  umask 077
  mkdir -p "$dir" 2>/dev/null || exit 0
  tmp="$dir/.$name.$$"
  {
    printf '{"v":1,"session":"%s","state":"%s","event":"%s","at":%s' "$session" "$state" "$event" "$(date +%s)"
    [ -n "$message" ] && printf ',"message":"%s"' "$message"
    [ -n "$pane" ] && printf ',"pane":"%s"' "$pane"
    printf ',"agent":"%s"}\n' "${DROVER_HOOKS_AGENT:-claude}"
  } > "$tmp" 2>/dev/null && mv -f "$tmp" "$dir/$name.json" 2>/dev/null
fi

# tmux can show it too: the window option follows the agent's state (cleared when the session ends).
if [ -n "$pane" ] && [ "${DROVER_HOOKS_TMUX:-1}" != "0" ] && command -v tmux >/dev/null 2>&1; then
  if [ "$state" = "end" ]; then tmux set-option -w -u -t "$pane" @drover_state >/dev/null 2>&1
  else tmux set-option -w -t "$pane" @drover_state "$state" >/dev/null 2>&1; fi
fi

if [ "$1" = permission ] && [ -f "$base/hook-answers" ] && [ -r "$base/hook-auth" ] && [ -r "$base/daemon.json" ] && command -v curl >/dev/null 2>&1; then
  port=$(sed -n 's/.*"url"[[:space:]]*:[[:space:]]*"https\{0,1\}:\/\/[^"]*:\([0-9][0-9]*\)\/.*/\1/p' "$base/daemon.json" 2>/dev/null | head -n 1)
  if [ -n "$port" ]; then
    out=$(printf '%s' "$input" | curl -sf --connect-timeout 0.5 -m "${DROVER_HOOKS_WAIT_S:-3560}" -X POST -H @"$base/hook-auth" \
      -H 'content-type: application/json' --data-binary @- "http://127.0.0.1:${port}/api/hook/claude?wait=1" 2>/dev/null) || out=''
    case $out in '{"hookSpecificOutput"'*) printf '%s\n' "$out" ;; esac
  fi
fi
exit 0
