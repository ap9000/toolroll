#!/bin/sh
# The journeys' `claude` (scripts/companion-e2e-macs.mjs puts it in each world's bin). It answers only a said workflow
# step (src/workflow-try.ts), by what was said last, once the journey lets it: a file named "say-go" in the world. And it
# writes that step's text for the example, the second turn, by what it is told to write. It also answers a change asked
# for in words (src/workflow-adjust.ts), at once.
# Any other call is refused, as without a claude.
world="$(cd "$(/usr/bin/dirname "$0")/.." && pwd)"
prompt="$(/bin/cat)"
case "$prompt" in "You write drafts that a person reads"*)
  case "$prompt" in
    *"Say in five words what "*) text="Refund asked for order 42." ;;
    *"Say in one line what "*) text="Priya was charged twice for order 42 and asks for one refund." ;;
    *) echo "claude stand-in: no scripted answer" >&2; exit 127 ;;
  esac
  printf '{"type":"result","subtype":"success","is_error":false,"result":"%s","total_cost_usd":0}\n' "$text"
  exit 0 ;;
esac
case " $* " in *" --json-schema "*) ;; *) echo "claude stand-in: no scripted answer" >&2; exit 127 ;; esac
case "$prompt" in "You turn what a person said into a change to a workflow"*)
  changes() { printf '{"type":"result","subtype":"success","is_error":false,"result":"","total_cost_usd":0,"structured_output":{"answer":"changes","changes":[%s],"question":"","options":[],"why":""}}\n' "$1"; }
  case "$prompt" in
    *'"said":"Let me choose if it updates the docs too"}]'*) changes '{"act":"option","step":"","option":"","label":"Update docs","kind":"toggle","steps":["update"],"values":[{"label":"","says":"Also bring the docs up to date with what changed."}],"text":"On"}' ;;
    *'"said":"Let it use the night token"}]'*) changes '{"act":"secret","step":"tell","option":"","label":"","kind":"","steps":[],"values":[],"text":"NIGHT_TOKEN"}' ;;
    *) echo "claude stand-in: no scripted answer" >&2; exit 127 ;;
  esac
  exit 0 ;;
esac
case "$prompt" in "You turn what a person said into the next step"*) ;; *) echo "claude stand-in: no scripted answer" >&2; exit 127 ;; esac
tries=0
while [ ! -f "$world/say-go" ] && [ "$tries" -lt 1000 ]; do /bin/sleep 0.1; tries=$((tries + 1)); done
said="$(printf '%s' "$prompt" | /usr/bin/sed -n 's/^data = {"said":\(\[.*\]\),"workflow":.*/\1/p')"
id="$(printf '%s' "$prompt" | /usr/bin/sed -n 's/^data = .*"ids":\["\([a-z0-9-]*\)".*/\1/p')"
answer() { # kind, blocks, question, options, app, why
  printf '{"type":"result","subtype":"success","is_error":false,"result":"","total_cost_usd":0,"structured_output":{"answer":"%s","blocks":[%s],"question":"%s","options":[%s],"app":"%s","why":"%s"}}\n' "$@"
}
message='{"kind":"draft","title":"","settings":[{"path":"instructions","value":"%s"}]},{"kind":"notify","title":"","settings":[{"path":"message","value":"{{stage.%s}}"}]}'
case "$said" in
  *'"said":"Shorter"}]') answer blocks "$(printf "$message" "Say in five words what {{card.title}} is about." "$id")" "" "" "" "" ;;
  *'"said":"Tell the team what came in"}]') answer blocks "$(printf "$message" "Say in one line what {{card.title}} is about, and who asks." "$id")" "" "" "" "" ;;
  *'"said":"#support"}]') answer app "" "" "" "Slack" "" ;;
  *'"said":"Tell the team in Slack"}]') answer question "" "Which channel should it go to?" '"#support","#orders"' "" "" ;;
  *) answer cant "" "" "" "" "One block can’t send each person their own email." ;;
esac
