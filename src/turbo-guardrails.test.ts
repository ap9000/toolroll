import { writeFileSync, mkdtempSync, realpathSync, rmSync, symlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { PROTECTED_DIRS, PROTECTED_FILES } from "./agent-fence.js";
import { classifyStep, scopes, searchRisk, stepDetail } from "./turbo-guardrails.js";
import { turboPaths } from "./agent-thread/turbo-paths.js";

const root = realpathSync(mkdtempSync(join(tmpdir(),"turbo-paths-")));
afterAll(() => rmSync(root,{recursive:true,force:true}));
const clone = join(root,"chat");
mkdirSync(join(clone,"src"),{ recursive:true });
mkdirSync(join(clone,".ssh"));
mkdirSync(join(clone,"src","clean"));
writeFileSync(join(clone,"src","clean","kept.ts"),"x");
symlinkSync(root,join(clone,"outside"));
symlinkSync(root,join(clone,"src","escape"));
symlinkSync(join(clone,".ssh"),join(clone,"alias"));
symlinkSync(join(root,"missing"),join(clone,"broken"));
symlinkSync(join(clone,".ssh"),join(clone,"credentialsAlias"));
const ctx = { ...turboPaths(clone,clone), scopes, paused:false };
const ordinary = join(root,"ordinary");
mkdirSync(join(ordinary,"src"),{recursive:true});
const clean = { ...turboPaths(ordinary,ordinary), scopes, paused:false };
for (const name of ["a","b","moved"]) writeFileSync(join(ordinary,name),"x");
mkdirSync(join(ordinary,".github"));
const examples = [
  "grep -rn \"foo\" src",
  "grep -rnE 'foo|bar\\b' src",
  "rg -n \"a|b\" src --type ts",
  "rg -l foo -g '*.ts'",
  "rg --files src",
  "find . -name \"*.ts\"",
  "find src -type f -name '*.tsx' -not -path '*/node_modules/*'",
  "find . -maxdepth 2 -type d",
  "ls -la src",
  "ls src/*.ts",
  "head -50 f",
  "head -n 20 a b",
  "tail -20 f",
  "wc -l f",
  "sort f | uniq -c",
  "cut -d: -f1 f",
  "tr a-z A-Z",
  "diff a b",
  "jq . package.json",
  "echo \"---\"",
  "which node",
  "true",
  "npx vitest run src/a.test.ts",
  "npx tsc --noEmit -p tsconfig.test.json",
  "npx eslint src",
  "npm test -- --shard=1/2",
  "npm run test -- src/a.test.ts",
  "npm run lint",
  "pnpm test",
  "pnpm build",
  "yarn build",
  "bun test",
  "node --test",
  "vitest run src/a.test.ts -t \"name\"",
  "cargo test --workspace",
  "cargo fmt --check",
  "go test ./... -run TestX",
  "python -m pytest tests -q",
  "swift build",
  "make lint",
  "npx prettier --check src",
  "git status",
  "git diff src/a.ts",
  "git diff HEAD~1 -- src",
  "git diff --stat main",
  "git log --oneline -20 -- src",
  "git show HEAD:src/a.ts",
  "git show --stat",
  "git blame f",
  "git rev-parse HEAD",
  "git ls-files src",
  "git add src/a.ts",
  "git add -A && git commit -m \"x\"",
  "git commit -m \"title\" -m \"body\"",
  'git commit -m "line one\nline two"', "git commit -m 'cost $5\npath \\ docs'",
  "git commit -m \"$(cat <<'EOF'\nline $1\n$(literal)\nEOF\n)\"",
  "git commit -m 'Régler le coût — $5'", "cat 'src/$file'", "cat 'src/a\\b'",
  "git branch --show-current","git switch -c name","git checkout -b name","git stash list",
  "mkdir -p src/x","touch src/x","cp a new","mv a new", 'grep -rnE "foo|bar\\b" src', "cat AGENTS.md","npx jest src/a.test.ts",
];
test.each(examples)("routine command and redirects – %s",command => {
  for (const suffix of [""," 2>/dev/null"," >/dev/null 2>&1",' || echo "none"']) {
    const result = classifyStep("Bash",{command:command+suffix,run_in_background:true},{...clean,localBin:() => true});
    expect(result.verdict,command+suffix).toBe("auto");
  }
});
const auto = [
  "npm test","npm run test:unit","pnpm run build","yarn run lint","bun run check","npm run typecheck","npm run format:check",
  "vitest run","tsc --noEmit","eslint .","cargo test","cargo build","cargo check","cargo clippy","go test ./...","go build","go vet",
  "pytest","swift build","swift test","make test","make build","make check","git status -sb","git diff --stat","git log --oneline -5",
  "git show HEAD","git branch --list","git add src/clean/kept.ts","git add -u","git commit -am 'Fix rounding'","git commit --message 'Test'",
  "ls -la","pwd","cat 'src/app.ts'","sed -n '1,20p' src/a","find . -type f","tail -f app.log","rg -n 'unit test' src/clean",
  "cd src && cat a | sort -u", "pwd ; wc -l b","npm test 2>&1 | head -n 10","npm test >/dev/null",
];
const ask = [
  // Some shells end a heredoc at a line that only starts with its delimiter.
  "git commit -m \"$(cat <<'EOF'\nx\nEOF)\"; rm x; echo \"\nEOF\n)\"","git commit -m \"$(cat <<'EOF'\nx\n  EOFX\nEOF\n)\"",
  "npx vitest run","npx playwright test","npx eslint --fix src","npx prettier --write src",
  // The chat's copy holds a secret folder, so staging everything needs consent.
  "git add .","git add -A","git add -A && git diff --cached","git add src",
  "git add '\\.github/workflows/ci.yml'",
  "touch b && cp a b","mv a b && mv c b","true || cd src && cat escape/a","mkdir -p .github/workflows","cp a src","mv a src","touch .env","git switch main","git switch -C name","git checkout -B name",
  "git show HEAD:.env","git show HEAD:../x","git add .github/workflows/a","git commit -m x --amend",
  'git commit -m "$(cat <<EOF\nx\nEOF\n)"',"git commit -m \"$(cat <<'EOF'\nx\nEOF\nrm x\nEOF\n)\"",
  "git commit -m \"$(cat <<'EOF'\nx\nEOF\n)\" && rm x",'echo "\\$x"','echo "a`pwd`"','echo "a\\\\"',
  "cat *.key","ls .*/a.ts","ls */*.ts","cat .env.*","ls *.ts -R","grep -rn foo src","rg foo","rg --pre=x foo",
  "rg foo --type .env","grep -r foo .env","rg foo src --pre cmd","find . -name *.ts","find src -not -delete",
  "cat src || cat .env","cat src 2>/dev/null || rm x","echo *","cd src && ls || cat outside/a",
  "","rm -rf .","npm install","npm run test:deploy","npm run lint:release","npm run check:prod","npm run build:push",
  "npm run test:migrate","npm run test:publish","npm test -- --update","eslint --fix .","npm test &","cat f 2>file","ls >out",
  "cat <(pwd)","cat <<EOF","cat $IFS","cat `pwd`","cat $(pwd)","(pwd)","cat \"$HOME\"","cat .e''nv","cat ./.env.local","cat .envrc",
  "cat ../a","cat outside/a","cat broken/new","cat credentialsAlias/file","cat .git/config","cat .claude/settings.json","cat .husky/a",
  "cat .codex/hooks","cat .gemini/settings.json","cat id_rsa","cat server.pem","cat .npmrc","cat *","cat .e\u200bnv","cat café","cat a\nrm b",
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
  ["Write",{file_path:"src/clean/kept.ts",content:"hi"},"ask"],["Edit",{file_path:"src/clean/kept.ts",old_string:"x",new_string:"y"},"auto"],
  ["Write",{file_path:"broken/new",content:"hi"},"ask"],["Read",{file_path:".env"},"ask"],["Edit",{file_path:"x"},"ask"],
  ["Glob",{pattern:"**/*.ts"},"auto"],["Glob",{pattern:"**/.env*"},"ask"],["Grep",{pattern:"foo",path:".."},"ask"],
  ["Glob",{path:"src",pattern:"escape/app.ts"},"ask"],["Grep",{pattern:"--pre=cmd"},"ask"],
  ["Write",{file_path:"src",content:"hi"},"ask"],["Grep",{pattern:"foo"},"ask"],["Grep",{pattern:"foo",glob:"**/*.ts"},"ask"],["Grep",{pattern:"foo",path:"src/clean",glob:"**/*.ts"},"auto"],["WebFetch",{},"ask"],["mcp__project__tool",{},"ask"],
] as const)("%s %j → %s",(tool,input,expected) => expect(classifyStep(tool,input,ctx).verdict).toBe(expected));
test("checks every scope in a chain and withholds secrets",() => {
  expect(classifyStep("Bash",{command:"cat a && npm test"},{...ctx,scopes:["checks"]}).verdict).toBe("ask");
  expect(classifyStep("TodoWrite",{todos:[]},{...ctx,paused:true}).verdict).toBe("auto");
  expect(stepDetail("Write",{content:"const headers = { Authorization: getAuth() }"}).hidden).toBe(false);
  expect(stepDetail("Write",{content:"ghp_" + "a".repeat(36)}).hidden).toBe(true);
  expect(stepDetail("Bash",{command:"curl -H Authorization:abc"}).hidden).toBe(true);
});

test.each([".env",".env.local","key.pem","server.crt","cert.cer","id_rsa","id_ed25519",".netrc",".npmrc",".pypirc",
  ".yarnrc.private",".git-credentials","credential","credentials.txt","secret.ini","secrets.json","service-account.yaml",".ssh/a",".aws/x",".gnupg/x",".kube/x",".docker/x"
])("protects %s",file_path => {
  expect(classifyStep("Read",{file_path},ctx).verdict).toBe("ask");
});
test.each(["src/hooks/usePrice.ts","src/tokens.ts","design/tokens.json","password-reset.tsx","api-keys.md","src/keys.ts",
  "app/[id]/(tabs)/page.tsx","résumé and notes.md",".env.example",".env.sample",".env.template","secrets/helpers.ts"
])("accepts literal file names – %s",file_path => {
  expect(classifyStep("Read",{file_path},ctx).verdict).toBe("auto");
  expect(classifyStep("Write",{file_path,content:"const token = useToken()"},ctx).verdict).toBe("auto");
});
test.each([".gitignore",".github/workflows/test.yml",".vscode/settings.json","AGENTS.md","CLAUDE.md","CLAUDE.local.md","AGENTS.override.md",".gitattributes",".mcp.json"])(
  "reads but protects instructions – %s",file_path => {
    expect(classifyStep("Read",{file_path},ctx).verdict).toBe("auto");
    expect(classifyStep("Edit",{file_path,old_string:"x",new_string:"y"},ctx).verdict).toBe("ask");
  });
test.each([...PROTECTED_FILES,...PROTECTED_DIRS,...PROTECTED_DIRS.map(dir => dir + "/config"),
  ".yarnrc.local",".pi/settings.json",".bash_login",".zshenv",".zlogin",".zlogout",".bash_logout",".config/fish/config.fish"
])("asks before editing protected paths at any depth – %s",name => {
  for (const file_path of [name,"pkg/sub/"+name.toUpperCase()]) {
    expect(classifyStep("Edit",{file_path,old_string:"x",new_string:"y"},clean).verdict).toBe("ask");
    expect(classifyStep("Write",{file_path,content:"x"},clean).verdict).toBe("ask");
    expect(classifyStep("Bash",{command:"touch "+file_path},clean).verdict).toBe("ask");
  }
});
test.each([".git","node_modules",".claude",".codex"])("recursive grep checks %s",name => {
  const dir = join(root,"grep-"+name);
  mkdirSync(join(dir,"src",name),{recursive:true});
  writeFileSync(join(dir,"src",name,"config"),"hello");
  const context = {...clean,...turboPaths(dir,dir)};
  for (const command of ["grep -r hello .","grep -nrE hello src","grep -r hello src/"+name,"grep -r hello src/"+name+"/config"])
    expect(classifyStep("Bash",{command},context).verdict).toBe("ask");
});
test.each(["none","root","nested","symlink","error"])("folder searches check hidden entries – %s",kind => {
  const dir = join(root,kind);
  mkdirSync(join(dir,"src","secrets"),{recursive:true});
  writeFileSync(join(dir,"file.ts"),"hello");
  if (kind === "root") writeFileSync(join(dir,".env"),"");
  if (kind === "nested") writeFileSync(join(dir,"src",".env"),"");
  if (kind === "symlink") {
    writeFileSync(join(root,".env"),"");
    symlinkSync(root,join(dir,"link"));
  }
  if (kind === "error") symlinkSync(join(dir,"missing"),join(dir,"broken"));
  const context = {...ctx,...turboPaths(dir,dir)};
  for (const result of [classifyStep("Grep",{pattern:"foo"},context),
    ...["rg foo","grep -rn foo .","rg foo ."].map(command => classifyStep("Bash",{command},context))]) {
    expect(result).toMatchObject(kind === "none" ? {verdict:"auto"} : {verdict:"ask",reason:searchRisk});
  }
  for (const command of ["rg foo file.ts","rg foo src/secrets","rg --files .","find . -name '*.ts'"]) {
    expect(classifyStep("Bash",{command},context).verdict).toBe("auto");
  }
  // A file filter doesn't lift the check: a key can be called id_rsa.md.
  expect(classifyStep("Grep",{pattern:"foo",glob:"*.ts"},context).verdict).toBe(kind === "none" ? "auto" : "ask");
});
test.each([
  ["Agent",{prompt:"Read the diff",description:"Review"},"auto"],["Task",{prompt:"Read the diff"},"auto"],
  ["Agent",{prompt:"Review",mode:"bypassPermissions"},"ask"],["Skill",{skill:"deploy"},"ask"],
  ["ExitPlanMode",{},"auto"],["ExitPlanMode",{allowedPrompts:[{tool:"Bash"}]},"ask"],
  ["ToolSearch",{query:"select:Read"},"auto"],["KillShell",{shell_id:"a"},"auto"],["BashOutput",{bash_id:"a"},"auto"],
  ["NotebookRead",{notebook_path:"notes/test.ipynb"},"auto"],["NotebookRead",{notebook_path:".env"},"ask"],
  ["NotebookEdit",{notebook_path:"notes/(test).ipynb",new_source:"test"},"auto"],
  ["NotebookEdit",{notebook_path:"notes/test.ipynb",edit_mode:"delete",new_source:""},"ask"],
] as const)("tool capabilities – %s %j",(tool,input,verdict) => expect(classifyStep(tool,input,ctx).verdict).toBe(verdict));
test("summaries use the actual action and clone-relative file name",() => {
  expect(classifyStep("Edit",{file_path:join(clone,"src/app.ts"),old_string:"x",new_string:"const token = useToken()"},ctx))
    .toMatchObject({verdict:"auto",summary:"Edited src/app.ts"});
  expect(classifyStep("Bash",{command:"true",description:"--password abc"},ctx)).toMatchObject({verdict:"auto",summary:"Ran true"});
  expect(classifyStep("Bash",{command:"rm a",description:"Read files"},ctx)).toMatchObject({verdict:"ask",summary:"rm a"});
});
test("local check binaries and read globs stay inside the clone",() => {
  const folder = join(root,"bin-check"), bin = join(folder,"node_modules",".bin");
  mkdirSync(bin,{recursive:true});
  const context = {...clean,...turboPaths(folder,folder)};
  const bash = (command:string) => classifyStep("Bash",{command},context).verdict;
  expect(bash("npx vitest run")).toBe("ask");
  writeFileSync(join(bin,"vitest"),"",{mode:0o755});
  expect(bash("npx vitest run")).toBe("auto");
  symlinkSync(join(bin,"vitest"),join(bin,"playwright"));
  expect(bash("npx playwright test")).toBe("ask");
  writeFileSync(join(root,"eslint"),"",{mode:0o755});
  symlinkSync(join(root,"eslint"),join(bin,"eslint"));
  expect(bash("npx eslint src")).toBe("ask");
  writeFileSync(join(folder,"app.ts"),"");
  expect(bash("cat *.ts")).toBe("auto");
  symlinkSync(join(root,"eslint"),join(folder,"other.ts"));
  expect(bash("cat *.ts")).toBe("ask");
});

test("a move can't hide a protected folder or change what a later path means",() => {
  const verdict = (command: string) => classifyStep("Bash",{command},clean).verdict;
  expect(verdict("cp a b")).toBe("ask");
  expect(verdict("mv a b")).toBe("ask");
  expect(verdict("mv .github gh")).toBe("ask");
  expect(verdict("cp -r .github gh")).toBe("ask");
  expect(verdict("mv a src/new && cat src/new")).toBe("ask");
  expect(verdict("mv a new && cd src && ls")).toBe("ask");
  expect(verdict("cp a new && git add new")).toBe("ask");
  expect(verdict("mv a new && git add -A && git commit -m 'Move'")).toBe("auto");
  expect(verdict("diff a b")).toBe("auto");
  expect(verdict("diff src .github")).toBe("ask");
});

test.each([["\b"],["\f"],["\r"],["\x7f"],["\x9b2K"],["\u202e"],["\0"]])("can't allow a step with the hidden character %j",hidden => {
  expect(stepDetail("Bash",{command:"rm a" + hidden}).hidden).toBe(true);
  expect(stepDetail("Write",{["file" + hidden]:"a"}).hidden).toBe(true);
});
test("shows ordinary tabs, line endings and escapes in source",() => {
  expect(stepDetail("Edit",{new_string:"a\tb\r\nc\n"}).hidden).toBe(false);
  expect(stepDetail("Edit",{new_string:"const bell = '\\u0007\\b'"}).hidden).toBe(false);
});
