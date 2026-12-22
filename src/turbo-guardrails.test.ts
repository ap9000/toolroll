import { mkdtempSync, realpathSync, rmSync, symlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { classifyStep, scopes, stepDetail } from "./turbo-guardrails.js";
import { resolveTurboPath, isNewTurboFile } from "./agent-thread/turbo-channel.js";

const root = realpathSync(mkdtempSync(join(tmpdir(),"turbo-paths-")));
afterAll(() => rmSync(root,{recursive:true,force:true}));
const clone = join(root,"chat");
mkdirSync(join(clone,"src"),{ recursive:true });
mkdirSync(join(clone,".ssh"));
symlinkSync(root,join(clone,"outside"));
symlinkSync(root,join(clone,"src","escape"));
symlinkSync(join(clone,".ssh"),join(clone,"alias"));
symlinkSync(join(root,"missing"),join(clone,"broken"));
symlinkSync(join(clone,".ssh"),join(clone,"credentialsAlias"));
const ctx = { clone, scopes, paused:false, resolvePath:resolveTurboPath, isNewFile:isNewTurboFile };
const auto = [
  "npm test","npm run test:unit","pnpm run build","yarn run lint","bun run check","npm run typecheck","npm run format:check",
  "vitest run","tsc --noEmit","eslint .","cargo test","cargo build","cargo check","cargo clippy","go test ./...","go build","go vet",
  "pytest","swift build","swift test","make test","make build","make check","git status -sb","git diff --stat","git log --oneline -5",
  "git show HEAD","git branch --list","git add .","git add -A","git add -u","git commit -am 'Fix rounding'","git commit --message 'Test'",
  "ls -la","pwd","cat 'src/app.ts'","sed -n '1,20p' src/a","find . -type f","tail -f app.log","rg -n 'unit test' src",
  "cd src && cat a | sort -u", "pwd ; wc -l b","npm test 2>&1 | head -n 10","npm test >/dev/null",
];
const ask = [
  "","rm -rf .","npm install","npm run test:deploy","npm run lint:release","npm run check:prod","npm run build:push",
  "npm run test:migrate","npm run test:publish","npm test -- --update","eslint --fix .","npm test &","cat f 2>file","ls >out",
  "cat <(pwd)","cat <<EOF","cat $IFS","cat `pwd`","cat $(pwd)","(pwd)","cat \"$HOME\"","cat .e''nv","cat ./.env.local","cat .envrc",
  "cat ../a","cat outside/a","cat broken/new","cat credentialsAlias/file","cat .git/config","cat .claude/settings.json","cat .husky/a",
  "cat .codex/hooks","cat AGENTS.md","cat id_rsa","cat server.pem","cat .npmrc","cat *","cat .e\u200bnv","cat café","cat a\nrm b",
  "cd .. && cat x","cd missing && ls ; cat outside/a","cat alias/key.txt","cd outside && ls","cd src | cat x","ls || rm x","git -c core.pager=evil log","git -C .. status","git push",
  "git commit --amend","git commit -m x --no-verify","git add ../x","git add .env","git diff --ext-diff","git diff --output=x",
  "git log --output=x","git grep -O x","git reset --hard","git stash drop","git restore a","git rebase","git checkout -- .","git clean -fd",
  "git branch -D local","git merge main","gh pr list","rg --pre foo x","find . -exec foo","find . -delete","find . -fprint foo","sort -o x",
  "sed -n w","sed -n '1w out' x","sed -i x","sed -n e","awk '{print}'","tar xf a","xargs ls","sh -c ls","env","env ls","sudo ls",
  "command ls","eval ls","FOO=x npm test","cat 'unfinished","cat x &&","ls;cat .env","curl https://example.test","cat " + "x".repeat(4001),
];
test.each([...auto.map(command => [command,"auto"] as const), ...ask.map(command => [command,"ask"] as const)])("%s → %s",(command,expected) => {
  expect(classifyStep("Bash",{command},ctx).verdict).toBe(expected);
});
test.each([
  ["Read",{file_path:"src/app.ts"},"auto"],["Write",{file_path:"src/new/a",content:"hi"},"auto"],
  ["Edit",{file_path:"src/app.ts",old_string:"a",new_string:"b"},"auto"],["Read",{file_path:"outside/file"},"ask"],
  ["Write",{file_path:"broken/new",content:"hi"},"ask"],["Read",{file_path:".env"},"ask"],["Edit",{file_path:"x"},"ask"],
  ["Glob",{pattern:"**/*.ts"},"auto"],["Glob",{pattern:"**/.env*"},"ask"],["Grep",{pattern:"foo",path:".."},"ask"],
  ["Glob",{path:"src",pattern:"escape/app.ts"},"ask"],["Grep",{pattern:"--pre=cmd"},"ask"],
  ["Write",{file_path:"src",content:"hi"},"ask"],["Grep",{pattern:"foo"},"auto"],["WebFetch",{},"ask"],["mcp__project__tool",{},"ask"],
] as const)("%s %j → %s",(tool,input,expected) => expect(classifyStep(tool,input,ctx).verdict).toBe(expected));
test("checks every scope in a chain and withholds secrets",() => {
  expect(classifyStep("Bash",{command:"cat a && npm test"},{...ctx,scopes:["checks"]}).verdict).toBe("ask");
  expect(classifyStep("TodoWrite",{todos:[]},{...ctx,paused:true}).verdict).toBe("auto");
  expect(stepDetail("Bash",{command:"curl -H Authorization:abc"}).hidden).toBe(true);
});
