#!/bin/sh
# The journeys' `claude` (scripts/companion-e2e-macs.mjs puts it in each world's bin). It answers only a said workflow
# step (src/workflow-try.ts), by what was said last, once the journey lets it: a file named "say-go" in the world.
# Any other call is refused, as without a claude.
world="$(cd "$(/usr/bin/dirname "$0")/.." && pwd)"
case " $* " in *" --json-schema "*) ;; *) echo "claude stand-in: no scripted answer" >&2; exit 127 ;; esac
prompt="$(/bin/cat)"
case "$prompt" in "You turn what a person said into the next step"*) ;; *) echo "claude stand-in: no scripted answer" >&2; exit 127 ;; esac
tries=0
while [ ! -f "$world/say-go" ] && [ "$tries" -lt 1000 ]; do /bin/sleep 0.1; tries=$((tries + 1)); done
said="$(printf '%s' "$prompt" | /usr/bin/sed -n 's/^data = {"said":\(\[.*\]\),"workflow":.*/\1/p')"
id="$(printf '%s' "$prompt" | /usr/bin/sed -n 's/^data = .*"ids":\["\([a-z0-9-]*\)".*/\1/p')"
answer() { # kind, blocks, question, options, app, why
  printf '{"type":"result","subtype":"success","is_error":false,"result":"","total_cost_usd":0,"structured_output":{"answer":"%s","blocks":[%s],"question":"%s","options":[%s],"app":"%s","why":"%s"}}\n' "$@"
}
message='{"kind":"draft","title":"","sample":"%s","settings":[{"path":"instructions","value":"%s"}]},{"kind":"notify","title":"","sample":"","settings":[{"path":"message","value":"{{stage.%s}}"}]}'
case "$said" in
  *'"said":"Shorter"}]') answer blocks "$(printf "$message" "Refund asked for order 42." "Say in five words what {{card.title}} is about." "$id")" "" "" "" "" ;;
  *'"said":"Tell the team what came in"}]') answer blocks "$(printf "$message" "Priya was charged twice for order 42 and asks for one refund." "Say in one line what {{card.title}} is about, and who asks." "$id")" "" "" "" "" ;;
  *'"said":"#support"}]') answer app "" "" "" "Slack" "" ;;
  *'"said":"Tell the team in Slack"}]') answer question "" "Which channel should it go to?" '"#support","#orders"' "" "" ;;
  *) answer cant "" "" "" "" "One block can’t send each person their own email." ;;
esac
