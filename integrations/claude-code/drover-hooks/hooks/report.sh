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
# within half a second, no curl, a daemon that goes quiet (it sends a few bytes every 2 s while it holds the dialog),
# an error or no answer prints nothing, and the dialog is the owner's as it always was. The daemon is asked only
# through its socket in the state dir, owned by this account (never a port, which anyone can take while the daemon is
# down), a subagent's dialog is never waited on, and what is printed for an approval is written here from the answer's
# behavior alone (allow, or deny with its message): only a question's answers are passed on as the daemon wrote them.

[ "${DROVER_HOOKS:-1}" = "0" ] && exit 0
event=${1:-}
[ -n "$event" ] || exit 0

input=$(cat 2>/dev/null || true)

# JSON with awk alone. `jkeys <max> <names>` lists the keys of the JSON text on stdin down to depth max (1: the top
# level), a line each: path TAB kind TAB value. path: the keys from the top, joined with "." ("[]" for an array's
# items); kind: s a string, x a string over 4 KB, o an object, a an array, l true, false, null or a number; value: for
# the paths named in names only, a string as written (its escapes kept) or the literal. It fails (status 1) unless the
# text is one whole JSON object or array, so a key is never taken from inside a string or from deeper down: Claude
# Code writes objects (effort, context_window) before tool_name, and a tool's input could hold a key of that name.
# Linear in the text with BWK awk, gawk and mawk alike, for a payload can carry a whole file: the first pass streams
# the escapes out of the way at each backslash (an escaped quote becomes \002, an escaped backslash \001; a raw \001 to
# \003, never in JSON, leaves \003, which is refused), so every quote left ends a string; the second streams the
# strings and splits the text between them at each comma, colon and bracket in turn (no character-by-character loop:
# BWK's substr measures the whole string each call, and its gsub slows with every match). Newlines, which JSON has only
# between tokens, become spaces first (BWK's split also breaks at a newline), and a space ends the text, so a stray
# backslash at its end is never read as the end of the input.
JSON_ESC='BEGIN { RS = "\\" }
index($0, "\001") || index($0, "\002") || index($0, "\003") { printf "\003"; next }
NR == 1 || !s { printf "%s", $0; s = 1; next }
$0 == "" { printf "\001"; s = 0; next }
substr($0, 1, 1) == "\"" { printf "\002%s", substr($0, 2); next }
{ printf "\\%s", $0 }'
JSON_KEYS='BEGIN {
  RS = "\""; nx = "value"; for (i = split(want, w, " "); i > 0; i--) wanted[w[i]] = 1
  SEP[1] = ","; SEP[2] = ":"; SEP[3] = "{"; SEP[4] = "}"; SEP[5] = "["; SEP[6] = "]"
}
at == "in" {
  if (index($0, "\003")) bad = 1
  else if (nx == "key" || nx == "key|close") { kd = depth; kpath = depth > max ? "" : prefix[depth] (length($0) > 4096 ? "?" : $0); nx = "colon" }
  else if ((nx == "value" || nx == "value|close") && depth) { if (iskey) put("s", $0); iskey = 0; nx = "sep" }
  else bad = 1
  at = "out"; next
}
{ if (index($0, "\003")) bad = 1; else part($0, 1); at = "in" }
END { if (bad || at != "in" || depth || !ended) exit 1 }
function put(kind, value,    n, p, i, out) {
  if (kd > max) return
  if (!(kpath in wanted)) value = ""
  else if (kind == "s") {
    if (length(value) > 4096) { kind = "x"; value = "" }
    else if (index(value, "\t") || index(value, "\n") || index(value, "\r")) { bad = 1; value = "" }
    else {
      n = split(value, p, "\001"); out = p[1]; for (i = 2; i <= n; i++) out = out "\\\\" p[i]
      n = split(out, p, "\002"); out = p[1]; for (i = 2; i <= n; i++) out = out "\\\"" p[i]
      value = out
    }
  }
  printf "%s\t%s\t%s\n", kpath, kind, value
}
function part(s, k,    P, n, j) {
  if (bad) return
  if (k > 6) { lit(s); return }
  if (!index(s, SEP[k])) { part(s, k + 1); return }
  n = split(s, P, SEP[k])
  for (j = 1; j <= n; j++) { part(P[j], k + 1); if (j < n) tok(SEP[k]) }
}
function tok(t) {
  if (bad) return
  if (ended) { bad = 1; return }
  if (t == ":") { if (nx != "colon") bad = 1; else { nx = "value"; iskey = 1 } return }
  if (t == ",") { if (nx != "sep" || !depth) bad = 1; else nx = type[depth] == "o" ? "key" : "value"; return }
  if (t == "{" || t == "[") {
    if (nx != "value" && nx != "value|close") { bad = 1; return }
    if (iskey) { put(t == "{" ? "o" : "a", ""); np = kpath "."; iskey = 0 } else np = depth ? prefix[depth] "[]." : ""
    if (depth >= max) np = ""
    prefix[++depth] = np; type[depth] = t == "{" ? "o" : "a"; nx = t == "{" ? "key|close" : "value|close"
    return
  }
  if (!depth || type[depth] != (t == "}" ? "o" : "a") || (nx != "sep" && nx != (t == "}" ? "key|close" : "value|close"))) { bad = 1; return }
  if (!--depth) ended = 1
  nx = "sep"
}
function lit(t) {
  if (bad || t !~ /[^ \t\r\n]/) return
  sub(/^[ \t\r\n]+/, "", t); sub(/[ \t\r\n]+$/, "", t)
  if (ended || (nx != "value" && nx != "value|close") || !depth || t !~ /^(true|false|null|-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?)$/) { bad = 1; return }
  if (iskey) { put("l", t); iskey = 0 }
  nx = "sep"
}'
jkeys() { { cat; printf ' '; } | tr '\n' ' ' | LC_ALL=C awk "$JSON_ESC" 2>/dev/null | LC_ALL=C awk -v max="$1" -v want="$2" "$JSON_KEYS" 2>/dev/null; }

# A top-level "key":"value" of the hook's JSON. Values with an escape in them are not taken (none of these has one).
top=$(printf '%s' "$input" | jkeys 1 'session_id notification_type tool_name agent_id') || top=''
field() { printf '%s\n' "$top" | awk -v k="$1" 'BEGIN { FS = "\t" } $1 == k && $2 == "s" { if ($3 !~ /\\/) printf "%s", $3; exit }' 2>/dev/null; }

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

# tmux can show it too: the window option follows the agent's state (cleared when the session ends). A permission
# dialog waits on this hook (it runs in step, answers on or off): there the call goes on in the background, so a tmux
# that is slow to answer never holds the dialog.
if [ -n "$pane" ] && [ "${DROVER_HOOKS_TMUX:-1}" != "0" ] && command -v tmux >/dev/null 2>&1; then
  if [ "$state" = "end" ]; then tmux set-option -w -u -t "$pane" @drover_state >/dev/null 2>&1
  elif [ "$1" = permission ]; then tmux set-option -w -t "$pane" @drover_state "$state" </dev/null >/dev/null 2>&1 &
  else tmux set-option -w -t "$pane" @drover_state "$state" >/dev/null 2>&1; fi
fi

# The daemon is asked only through its socket, from inside the state dir, and only when that folder and the socket in
# it are this account's and no one else can write the folder: then no other account could have put the socket there.
# curl is given the socket by its name in the folder the shell is in (the one checked), not by a path through the
# folders above it, so whatever is done to those after the check (the folder moved away, another put in its place)
# cannot hand it another socket. A link in DROVER_STATE is followed: the folder it leads to is the one checked. Mode
# bits only: an access list that lets another account write there is not read. The daemon makes its socket only in
# such a folder.
ask() {
  cd -P -- "$base" 2>/dev/null && [ -S hook.sock ] && [ -O hook.sock ] || return 1
  ls -ldn . 2>/dev/null | awk -v u="$(id -u)" 'NR == 1 && $3 == u && substr($1, 6, 1) != "w" && substr($1, 9, 1) != "w" { ok = 1 } END { exit !ok }' || return 1
  printf '%s' "$input" | curl -sf --unix-socket hook.sock --connect-timeout 0.5 -m "$max" \
    --speed-limit 1 --speed-time "${DROVER_HOOKS_STALL_S:-15}" -X POST -H 'content-type: application/json' \
    --data-binary @- "http://localhost/api/hook/claude$wait" 2>/dev/null
}

# What is printed for the daemon's reply, from its keys down to the decision's own (jkeys 4): an approval's allow or
# deny is written here from its behavior alone (a deny keeps the daemon's message, or says "Denied from Drover" for one
# over 4 KB, and its interrupt), and only a question's answer is passed on as the daemon wrote it ("pass"): an allow
# whose decision holds the question's input with its answers and nothing else. Any other reply, in any spelling (a key
# written with an escape too), prints nothing: no decision may grant more than this prompt, set a mode, add rules, or
# rewrite the input of anything but a question.
REPLY='BEGIN { FS = "\t"; H = "hookSpecificOutput"; D = H ".decision" }
{ if ($1 in k) dup = 1; k[$1] = $2; v[$1] = $3; n++ }
END {
  if (dup || kind(H) != "o" || kind(H ".hookEventName") != "s" || v[H ".hookEventName"] != "PermissionRequest" || kind(D) != "o" || kind(D ".behavior") != "s") exit
  b = v[D ".behavior"]; head = "{\"hookSpecificOutput\":{\"hookEventName\":\"PermissionRequest\",\"decision\":{\"behavior\":\"" b "\""
  if (b == "allow" && q) {
    if (kind(D ".updatedInput") != "o" || kind(D ".updatedInput.answers") != "o") exit
    for (p in k) if (p != H && p != H ".hookEventName" && p != D && p != D ".behavior" && p != D ".updatedInput" && index(p, D ".updatedInput.") != 1) exit
    print "pass"; exit
  }
  if (b == "allow") { if (n == 4) print head "}}}"; exit }
  if (b != "deny") exit
  m = kind(D ".message"); i = kind(D ".interrupt"); t = v[D ".interrupt"]
  if (n != 4 + (m != "") + (i != "") || (m != "" && m != "s" && m != "x") || (i != "" && (i != "l" || (t != "true" && t != "false")))) exit
  print head ",\"message\":\"" (m == "s" ? v[D ".message"] : "Denied from Drover") "\"" (t == "true" ? ",\"interrupt\":true" : "") "}}}"
}
function kind(p) { return (p in k) ? k[p] : "" }'

if [ "$1" = permission ] && [ -f "$base/hook-answers" ] && command -v curl >/dev/null 2>&1; then
  # A subagent's dialog (its payload names agent_id) is drawn only once this hook returns: it is posted for the record
  # and never waited on, whatever the daemon is doing.
  if [ -n "$(field agent_id)" ]; then wait=''; max=2; else wait='?wait=1'; max=${DROVER_HOOKS_WAIT_S:-3560}; fi
  out=$(ask) || out=''
  out=$(printf '%s\n' "$out" | sed -n '/[^[:space:]]/{p;q;}')   # the beats are blank lines; the answer follows them
  if [ -n "$out" ]; then
    q=0; [ "$(field tool_name)" = AskUserQuestion ] && q=1
    D=hookSpecificOutput.decision
    shape=$(printf '%s' "$out" | jkeys 4 "hookSpecificOutput.hookEventName $D.behavior $D.message $D.interrupt") || shape=''
    said=$(printf '%s\n' "$shape" | awk -v q="$q" "$REPLY" 2>/dev/null)
    case $said in '') ;; pass) printf '%s\n' "$out" ;; *) printf '%s\n' "$said" ;; esac
  fi
fi
exit 0
