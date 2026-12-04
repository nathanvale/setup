#!/usr/bin/env bash
# fallow-gate merge-result audit tests.
#
# Runs the Claude Code PreToolUse hook against disposable repositories with a
# bare origin. FALLOW_GATE_HOOK names another copy of the hook (for example the
# previous version) and FALLOW_GATE_TEST_BIN names the fallow binary; the
# default is this repository's pinned node_modules/.bin/fallow.

set -euo pipefail

# An inherited repository variable would point the fixtures' git commands at
# the caller's repository or index.
unset GIT_INDEX_FILE GIT_DIR GIT_WORK_TREE

SCRIPT_DIR="$(CDPATH='' cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(CDPATH='' cd "$SCRIPT_DIR/../.." && pwd -P)"
HOOK="${FALLOW_GATE_HOOK:-$REPO_ROOT/bin/fallow-gate/fallow-gate.sh}"
FALLOW="${FALLOW_GATE_TEST_BIN:-$REPO_ROOT/node_modules/.bin/fallow}"
TEST_DIR="$(mktemp -d)"
PASSED=0
FAILED=0

cleanup() {
  rm -rf "$TEST_DIR"
}
trap cleanup EXIT

pass() {
  echo "ok - $1"
  PASSED=$((PASSED + 1))
}

fail() {
  echo "not ok - $1"
  echo "  $2"
  FAILED=$((FAILED + 1))
}

if [ ! -x "$FALLOW" ]; then
  echo "fallow-gate-test: $FALLOW is missing. Repair: run bun install --frozen-lockfile, or set FALLOW_GATE_TEST_BIN to a fallow binary." >&2
  exit 1
fi

for tool in jq git node bun; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "fallow-gate-test: $tool is not on PATH. Repair: install $tool, then run this test again." >&2
    exit 1
  fi
done

# The hook finds fallow on PATH first, so a PATH with this fallow first, then
# the folders of jq, git, node and bun (the fallow launcher runs on node;
# repository gates run through bun), makes the binaries under test certain.
mkdir -p "$TEST_DIR/bin" "$TEST_DIR/no-bun-bin" "$TEST_DIR/home"
ln -s "$FALLOW" "$TEST_DIR/bin/fallow"
ln -s "$FALLOW" "$TEST_DIR/no-bun-bin/fallow"
ln -s "$(command -v jq)" "$TEST_DIR/no-bun-bin/jq"
ln -s "$(command -v git)" "$TEST_DIR/no-bun-bin/git"
ln -s "$(command -v node)" "$TEST_DIR/no-bun-bin/node"
HOOK_PATH="$TEST_DIR/bin:$(dirname "$(command -v jq)"):$(dirname "$(command -v git)"):$(dirname "$(command -v node)"):$(dirname "$(command -v bun)"):/usr/bin:/bin"
NO_BUN_PATH="$TEST_DIR/no-bun-bin:/usr/bin:/bin"

fixture_git() {
  local dir="$1"
  shift
  GIT_CONFIG_NOSYSTEM=1 HOME="$TEST_DIR/home" git -C "$dir" -c user.name=fixture -c user.email=fixture@example.invalid \
    -c init.defaultBranch=main -c commit.gpgSign=false "$@"
}

# Builds <dir>/repo on branch feat, pushed with an upstream. After feat was
# pushed, main changed a config line and gained an unused export, so main's
# own lines are findings when compared with the old common ancestor.
make_fixture() {
  local dir="$1" repo="$1/repo"
  mkdir -p "$dir"
  fixture_git "$dir" init -q --bare origin.git
  fixture_git "$dir" init -q repo
  mkdir -p "$repo/src"
  printf '{ "name": "fixture", "private": true, "type": "module", "main": "src/index.ts" }\n' >"$repo/package.json"
  printf '{\n  "audit": { "gate": "all" },\n  "ignoreDependencies": []\n}\n' >"$repo/.fallowrc.json"
  printf 'import { used } from "./lib";\nconsole.log(used());\n' >"$repo/src/index.ts"
  printf 'export function used(): number {\n  return 1;\n}\n' >"$repo/src/lib.ts"
  fixture_git "$repo" add package.json .fallowrc.json src/index.ts src/lib.ts
  fixture_git "$repo" commit -q -m init
  fixture_git "$repo" remote add origin ../origin.git
  fixture_git "$repo" push -q -u origin main
  fixture_git "$repo" remote set-head origin main
  fixture_git "$repo" switch -q -c feat
  printf 'console.log("feature");\n' >>"$repo/src/index.ts"
  fixture_git "$repo" commit -q -a -m feature
  fixture_git "$repo" push -q -u origin feat
  fixture_git "$repo" switch -q main
  printf '{\n  "audit": { "gate": "all" },\n  "ignoreDependencies": ["left-pad"]\n}\n' >"$repo/.fallowrc.json"
  printf 'export function spare(): number {\n  return 3;\n}\n' >>"$repo/src/lib.ts"
  fixture_git "$repo" commit -q -a -m "main moves on"
  fixture_git "$repo" push -q origin main
  fixture_git "$repo" switch -q feat
}

plant_problem() {
  local repo="$1"
  printf 'export const stray = 1;\n' >"$repo/src/stray.ts"
  fixture_git "$repo" add src/stray.ts
}

# Prints the hook's exit status, then its stderr. The hook gets a private
# TMPDIR so the leftover check below sees every temporary file it made.
# Optional arguments: the command, the PATH, and one more NAME=value for the
# hook's environment.
run_hook() {
  local repo="$1" tmp="$2" command="${3:-git commit -m merge}" path="${4:-$HOOK_PATH}" extra="${5:-GIT_CONFIG_NOSYSTEM=1}" status
  mkdir -p "$tmp"
  set +e
  printf '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"%s"},"cwd":"%s"}' "$command" "$repo" |
    env -i HOME="$TEST_DIR/home" PATH="$path" TMPDIR="$tmp" GIT_CONFIG_NOSYSTEM=1 "$extra" bash "$HOOK" >/dev/null 2>"$tmp.err"
  status=$?
  set -e
  printf '%s\n' "$status"
}

assert_status() {
  local expected="$1" actual="$2" name="$3" err="$4"
  if [ "$expected" = "$actual" ]; then
    pass "$name"
  else
    fail "$name" "expected exit $expected, got $actual; stderr: $(head -c 600 "$err")"
  fi
}

assert_clean() {
  local repo="$1" tmp="$2" name="$3" trees leftovers
  trees="$(fixture_git "$repo" worktree list --porcelain | grep -c '^worktree ')"
  # Fallow keeps its own cache stamp in TMPDIR; the hook's files come from
  # mktemp and are named tmp.*.
  leftovers="$(find "$tmp" -mindepth 1 -maxdepth 1 -name 'tmp.*' | head -n 3)"
  if [ "$trees" = 1 ] && [ -z "$leftovers" ]; then
    pass "$name"
  else
    fail "$name" "worktrees: $trees, leftover temporary files: ${leftovers:-none}"
  fi
}

assert_merge_result_audited() {
  local err="$1" name="$2"
  if grep -Fq 'could not build the merge result' "$err"; then
    fail "$name" "stderr: $(head -c 600 "$err")"
  else
    pass "$name"
  fi
}

# (a) A merge of main into the pushed branch, with no change of its own.
make_fixture "$TEST_DIR/a"
fixture_git "$TEST_DIR/a/repo" merge -q --no-ff --no-commit origin/main >/dev/null 2>&1
status="$(run_hook "$TEST_DIR/a/repo" "$TEST_DIR/a/tmp")"
assert_status 0 "$status" "merge of main into a pushed branch passes" "$TEST_DIR/a/tmp.err"
assert_merge_result_audited "$TEST_DIR/a/tmp.err" "merge audit reads the merge result"
assert_clean "$TEST_DIR/a/repo" "$TEST_DIR/a/tmp" "merge audit leaves no temporary worktree or files"

# (b) The same merge with a real new problem staged in the merge commit.
make_fixture "$TEST_DIR/b"
fixture_git "$TEST_DIR/b/repo" merge -q --no-ff --no-commit origin/main >/dev/null 2>&1
plant_problem "$TEST_DIR/b/repo"
status="$(run_hook "$TEST_DIR/b/repo" "$TEST_DIR/b/tmp")"
assert_status 2 "$status" "merge with a new problem of its own is refused" "$TEST_DIR/b/tmp.err"
assert_merge_result_audited "$TEST_DIR/b/tmp.err" "refused merge audit reads the merge result"
if grep -Fq 'stray' "$TEST_DIR/b/tmp.err"; then
  pass "refusal names the staged problem"
else
  fail "refusal names the staged problem" "stderr: $(head -c 600 "$TEST_DIR/b/tmp.err")"
fi
# The merge result differs from origin/main in the branch's own two files
# only; the working-tree audit counts main's files too.
changed="$(sed -n '/^{/p' "$TEST_DIR/b/tmp.err" | jq -r '.changed_files_count' 2>/dev/null || true)"
if [ "$changed" = 2 ]; then
  pass "refused merge audit compares the merge result with origin/main"
else
  fail "refused merge audit compares the merge result with origin/main" "changed_files_count: ${changed:-none}"
fi
assert_clean "$TEST_DIR/b/repo" "$TEST_DIR/b/tmp" "refused merge audit leaves no temporary worktree or files"

# (c) An ordinary commit with a planted problem.
make_fixture "$TEST_DIR/c"
plant_problem "$TEST_DIR/c/repo"
status="$(run_hook "$TEST_DIR/c/repo" "$TEST_DIR/c/tmp")"
assert_status 2 "$status" "ordinary commit with a new problem is refused" "$TEST_DIR/c/tmp.err"
assert_clean "$TEST_DIR/c/repo" "$TEST_DIR/c/tmp" "ordinary audit leaves no temporary worktree or files"

# (d) Without an origin default branch the hook keeps its earlier audit: no
# base, so fallow compares with the upstream and main's lines still count.
make_fixture "$TEST_DIR/d"
fixture_git "$TEST_DIR/d/repo" merge -q --no-ff --no-commit main >/dev/null 2>&1
fixture_git "$TEST_DIR/d/repo" remote set-head origin --delete
fixture_git "$TEST_DIR/d/repo" update-ref -d refs/remotes/origin/main
status="$(run_hook "$TEST_DIR/d/repo" "$TEST_DIR/d/tmp")"
assert_status 2 "$status" "merge without an origin default branch keeps the upstream comparison" "$TEST_DIR/d/tmp.err"
if grep -Fq 'merge-base with origin/feat' "$TEST_DIR/d/tmp.err"; then
  pass "audit without a default branch compares with the upstream"
else
  fail "audit without a default branch compares with the upstream" "stderr: $(head -c 600 "$TEST_DIR/d/tmp.err")"
fi
assert_clean "$TEST_DIR/d/repo" "$TEST_DIR/d/tmp" "upstream audit leaves no temporary worktree or files"

# (e) A runner that cannot run in the temporary tree does not skip the gate:
# the hook audits the working tree as before, which still refuses here.
mkdir -p "$TEST_DIR/broken-bin"
cat >"$TEST_DIR/broken-bin/fallow" <<WRAPPER
#!/usr/bin/env bash
case "\$PWD" in
  */tree | */tree/*)
    if [ "\${1:-}" = audit ]; then
      echo '{"error":true,"message":"runner cannot start here"}'
      exit 2
    fi
    ;;
esac
exec "$FALLOW" "\$@"
WRAPPER
chmod +x "$TEST_DIR/broken-bin/fallow"
make_fixture "$TEST_DIR/e"
fixture_git "$TEST_DIR/e/repo" merge -q --no-ff --no-commit origin/main >/dev/null 2>&1
status="$(run_hook "$TEST_DIR/e/repo" "$TEST_DIR/e/tmp" "git commit -m merge" "$TEST_DIR/broken-bin:$HOOK_PATH")"
assert_status 2 "$status" "merge audit that cannot run falls back to the working-tree audit" "$TEST_DIR/e/tmp.err"
if grep -Fq 'could not run on the merge result' "$TEST_DIR/e/tmp.err"; then
  pass "fallback is announced"
else
  fail "fallback is announced" "stderr: $(head -c 600 "$TEST_DIR/e/tmp.err")"
fi
assert_clean "$TEST_DIR/e/repo" "$TEST_DIR/e/tmp" "fallback leaves no temporary worktree or files"

# (f) A strict push sends HEAD, not the unfinished merge, so it keeps the
# ordinary audit, which reads main's lines as new here.
make_fixture "$TEST_DIR/f"
fixture_git "$TEST_DIR/f/repo" merge -q --no-ff --no-commit origin/main >/dev/null 2>&1
status="$(run_hook "$TEST_DIR/f/repo" "$TEST_DIR/f/tmp" "git push")"
assert_status 2 "$status" "strict push during a merge keeps the ordinary audit" "$TEST_DIR/f/tmp.err"
assert_merge_result_audited "$TEST_DIR/f/tmp.err" "strict push builds no merge result"
assert_clean "$TEST_DIR/f/repo" "$TEST_DIR/f/tmp" "push audit leaves no temporary worktree or files"

# (g) A stale origin/HEAD (its target deleted) is not used as the base: the
# hook falls back to origin/main and still refuses a planted problem, where
# an invalid base would make the audit a runtime error and skip the gate.
make_fixture "$TEST_DIR/g"
fixture_git "$TEST_DIR/g/repo" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/gone
plant_problem "$TEST_DIR/g/repo"
status="$(run_hook "$TEST_DIR/g/repo" "$TEST_DIR/g/tmp")"
assert_status 2 "$status" "stale origin/HEAD falls back to origin/main and still refuses" "$TEST_DIR/g/tmp.err"
assert_clean "$TEST_DIR/g/repo" "$TEST_DIR/g/tmp" "stale origin/HEAD audit leaves no temporary worktree or files"

# (h) FALLOW_AUDIT_BASE pins the base, and fallow reads it inside the merge
# result too: the merge passes, and a problem staged in it is refused.
make_fixture "$TEST_DIR/h"
fixture_git "$TEST_DIR/h/repo" merge -q --no-ff --no-commit origin/main >/dev/null 2>&1
status="$(run_hook "$TEST_DIR/h/repo" "$TEST_DIR/h/tmp" "git commit -m merge" "$HOOK_PATH" FALLOW_AUDIT_BASE=origin/main)"
assert_status 0 "$status" "merge with FALLOW_AUDIT_BASE passes" "$TEST_DIR/h/tmp.err"
plant_problem "$TEST_DIR/h/repo"
status="$(run_hook "$TEST_DIR/h/repo" "$TEST_DIR/h/tmp2" "git commit -m merge" "$HOOK_PATH" FALLOW_AUDIT_BASE=origin/main)"
assert_status 2 "$status" "merge with FALLOW_AUDIT_BASE and a new problem is refused" "$TEST_DIR/h/tmp2.err"
if grep -Fq "\"base_ref\":\"$(fixture_git "$TEST_DIR/h/repo" rev-parse origin/main)\"" "$TEST_DIR/h/tmp2.err"; then
  pass "merge audit uses FALLOW_AUDIT_BASE"
else
  fail "merge audit uses FALLOW_AUDIT_BASE" "stderr: $(head -c 600 "$TEST_DIR/h/tmp2.err")"
fi
assert_merge_result_audited "$TEST_DIR/h/tmp2.err" "merge audit with FALLOW_AUDIT_BASE reads the merge result"
assert_clean "$TEST_DIR/h/repo" "$TEST_DIR/h/tmp2" "FALLOW_AUDIT_BASE audit leaves no temporary worktree or files"

# (i) A HEAD-relative FALLOW_AUDIT_BASE names the branch tip, not the merge
# result: a problem staged in the merge is still refused.
make_fixture "$TEST_DIR/i"
fixture_git "$TEST_DIR/i/repo" merge -q --no-ff --no-commit origin/main >/dev/null 2>&1
plant_problem "$TEST_DIR/i/repo"
status="$(run_hook "$TEST_DIR/i/repo" "$TEST_DIR/i/tmp" "git commit -m merge" "$HOOK_PATH" FALLOW_AUDIT_BASE=HEAD)"
assert_status 2 "$status" "HEAD-relative FALLOW_AUDIT_BASE still refuses a staged problem" "$TEST_DIR/i/tmp.err"
assert_merge_result_audited "$TEST_DIR/i/tmp.err" "HEAD-relative base audit reads the merge result"
assert_clean "$TEST_DIR/i/repo" "$TEST_DIR/i/tmp" "HEAD-relative base audit leaves no temporary worktree or files"

# (j) An untracked file that the same command stages before the commit is in
# the merge result the hook audits.
make_fixture "$TEST_DIR/j"
fixture_git "$TEST_DIR/j/repo" merge -q --no-ff --no-commit origin/main >/dev/null 2>&1
printf 'export const stray = 1;\n' >"$TEST_DIR/j/repo/src/stray.ts"
status="$(run_hook "$TEST_DIR/j/repo" "$TEST_DIR/j/tmp" "git add src/stray.ts && git commit -m merge")"
assert_status 2 "$status" "untracked file staged by the same command is refused" "$TEST_DIR/j/tmp.err"
assert_merge_result_audited "$TEST_DIR/j/tmp.err" "untracked file audit reads the merge result"
if [ -z "$(fixture_git "$TEST_DIR/j/repo" diff --cached --name-only -- src/stray.ts)" ]; then
  pass "merge audit leaves the real index unchanged"
else
  fail "merge audit leaves the real index unchanged" "src/stray.ts was staged by the hook"
fi
assert_clean "$TEST_DIR/j/repo" "$TEST_DIR/j/tmp" "untracked file audit leaves no temporary worktree or files"

# Builds <dir>/repo with a scripts["quality:fallow:gate"] stub that records its
# working directory and arguments to <dir>/stub.log, prints a distinctive
# message, and exits with <exit_code>. Also plants a Fallow problem so the
# unpatched hook (which ignores package.json and runs fallow audit) blocks.
make_repo_gate_fixture() {
  local dir="$1" exit_code="$2" repo="$1/repo" log_file="$1/stub.log"
  make_fixture "$dir"
  cat >"$repo/stub-gate.sh" <<STUB
#!/usr/bin/env bash
printf 'cwd=%s\nargs=%s\n' "\$(pwd -P)" "\$*" >"$log_file"
echo "repo-gate-stub: exit=$exit_code args=\$*" >&2
exit "$exit_code"
STUB
  chmod +x "$repo/stub-gate.sh"
  printf '{ "name": "fixture", "private": true, "type": "module", "main": "src/index.ts", "scripts": { "quality:fallow:gate": "bash ./stub-gate.sh" } }\n' >"$repo/package.json"
  fixture_git "$repo" add package.json stub-gate.sh
  fixture_git "$repo" commit -q -m "add repository fallow gate"
  plant_problem "$repo"
}

assert_one_notice() {
  local err="$1" expected="$2" name="$3" lines actual
  lines="$(wc -l <"$err" | tr -d ' ')"
  actual="$(cat "$err")"
  if [ "$lines" = 1 ] && [ "$actual" = "$expected" ]; then
    pass "$name"
  else
    fail "$name" "expected 1 line '$expected', got $lines lines: $(head -c 600 "$err")"
  fi
}

assert_stub_args() {
  local log_file="$1" expected_args="$2" expected_cwd="$3" name="$4" actual_args actual_cwd
  if [ ! -f "$log_file" ]; then
    fail "$name" "stub was not invoked ($log_file missing)"
    return
  fi
  actual_cwd="$(sed -n 's/^cwd=//p' "$log_file")"
  actual_args="$(sed -n 's/^args=//p' "$log_file")"
  if [ "$actual_args" = "$expected_args" ] && [ "$actual_cwd" = "$expected_cwd" ]; then
    pass "$name"
  else
    fail "$name" "expected cwd=$expected_cwd args='$expected_args', got cwd=$actual_cwd args='$actual_args'"
  fi
}

# (k) Commit in a repository with quality:fallow:gate at exit 0 is allowed,
# and the stub receives no arguments in the audit root.
make_repo_gate_fixture "$TEST_DIR/k" 0
status="$(run_hook "$TEST_DIR/k/repo" "$TEST_DIR/k/tmp" "git commit -m feat")"
assert_status 0 "$status" "repo gate exit 0 on commit allows" "$TEST_DIR/k/tmp.err"
assert_stub_args "$TEST_DIR/k/stub.log" "" "$(CDPATH='' cd "$TEST_DIR/k/repo" && pwd -P)" "repo gate on commit receives no arguments in audit root"
assert_clean "$TEST_DIR/k/repo" "$TEST_DIR/k/tmp" "repo gate commit leaves no temporary worktree or files"

# (l) Push in a repository with quality:fallow:gate at exit 0 is allowed,
# and the stub receives no arguments in the audit root.
make_repo_gate_fixture "$TEST_DIR/l" 0
status="$(run_hook "$TEST_DIR/l/repo" "$TEST_DIR/l/tmp" "git push")"
assert_status 0 "$status" "repo gate exit 0 on push allows" "$TEST_DIR/l/tmp.err"
assert_stub_args "$TEST_DIR/l/stub.log" "" "$(CDPATH='' cd "$TEST_DIR/l/repo" && pwd -P)" "repo gate on push receives no arguments in audit root"
assert_clean "$TEST_DIR/l/repo" "$TEST_DIR/l/tmp" "repo gate push leaves no temporary worktree or files"

# (m) Repository gate at exit 1 blocks with exit 2 and forwards gate output to stderr.
make_repo_gate_fixture "$TEST_DIR/m" 1
status="$(run_hook "$TEST_DIR/m/repo" "$TEST_DIR/m/tmp" "git commit -m feat")"
assert_status 2 "$status" "repo gate exit 1 blocks with exit 2" "$TEST_DIR/m/tmp.err"
assert_stub_args "$TEST_DIR/m/stub.log" "" "$(CDPATH='' cd "$TEST_DIR/m/repo" && pwd -P)" "repo gate exit 1 receives no arguments in audit root"
if grep -Fxq 'repo-gate-stub: exit=1 args=' "$TEST_DIR/m/tmp.err"; then
  pass "repo gate exit 1 passes stub output to stderr"
else
  fail "repo gate exit 1 passes stub output to stderr" "stderr: $(head -c 600 "$TEST_DIR/m/tmp.err")"
fi
assert_clean "$TEST_DIR/m/repo" "$TEST_DIR/m/tmp" "repo gate exit 1 leaves no temporary worktree or files"

# (n) Repository gate at exit 3 fails open with one stderr notice.
make_repo_gate_fixture "$TEST_DIR/n" 3
status="$(run_hook "$TEST_DIR/n/repo" "$TEST_DIR/n/tmp" "git commit -m feat")"
assert_status 0 "$status" "repo gate exit 3 fails open with exit 0" "$TEST_DIR/n/tmp.err"
assert_one_notice "$TEST_DIR/n/tmp.err" "fallow-gate: repository gate exited 3 (repo-gate-stub: exit=3 args=), skipping." "repo gate exit 3 emits exact stderr notice"
assert_clean "$TEST_DIR/n/repo" "$TEST_DIR/n/tmp" "repo gate exit 3 leaves no temporary worktree or files"

# (o) Missing bun fails open with one stderr notice.
make_repo_gate_fixture "$TEST_DIR/o" 1
status="$(run_hook "$TEST_DIR/o/repo" "$TEST_DIR/o/tmp" "git commit -m feat" "$NO_BUN_PATH")"
assert_status 0 "$status" "missing bun fails open with exit 0" "$TEST_DIR/o/tmp.err"
assert_one_notice "$TEST_DIR/o/tmp.err" "fallow-gate: bun not on PATH, skipping repository gate." "missing bun emits exact stderr notice"
assert_clean "$TEST_DIR/o/repo" "$TEST_DIR/o/tmp" "missing bun leaves no temporary worktree or files"

# (p) Unreadable or invalid package.json fails open with one stderr notice.
make_repo_gate_fixture "$TEST_DIR/p-json" 1
printf '{invalid json\n' >"$TEST_DIR/p-json/repo/package.json"
status="$(run_hook "$TEST_DIR/p-json/repo" "$TEST_DIR/p-json/tmp" "git commit -m feat")"
assert_status 0 "$status" "invalid package.json fails open with exit 0" "$TEST_DIR/p-json/tmp.err"
assert_one_notice "$TEST_DIR/p-json/tmp.err" "fallow-gate: could not parse package.json, skipping." "invalid package.json emits exact stderr notice"

make_repo_gate_fixture "$TEST_DIR/p-perm" 1
chmod 000 "$TEST_DIR/p-perm/repo/package.json"
if [ ! -r "$TEST_DIR/p-perm/repo/package.json" ]; then
  status="$(run_hook "$TEST_DIR/p-perm/repo" "$TEST_DIR/p-perm/tmp" "git commit -m feat")"
  chmod 644 "$TEST_DIR/p-perm/repo/package.json"
  assert_status 0 "$status" "unreadable package.json fails open with exit 0" "$TEST_DIR/p-perm/tmp.err"
  assert_one_notice "$TEST_DIR/p-perm/tmp.err" "fallow-gate: package.json is unreadable, skipping." "unreadable package.json emits exact stderr notice"
else
  chmod 644 "$TEST_DIR/p-perm/repo/package.json"
fi

# (q) Class test: routing through the repository gate holds across every
# command form the hook accepts (git commit, git -C <dir> commit,
# git -c k=v commit, cd <dir> && git commit, git push, git commit -am x,
# git commit -m x && git push, and bash -c 'git commit -m x').
make_fixture "$TEST_DIR/class-other"
for form in commit dash_c config_c cd_commit push commit_am commit_and_push bash_c_commit; do
  for stub_exit in 0 1 3; do
    case_dir="$TEST_DIR/class-${form}-${stub_exit}"
    make_repo_gate_fixture "$case_dir" "$stub_exit"
    repo_dir="$(CDPATH='' cd "$case_dir/repo" && pwd -P)"
    expected_args=""
    case "$form" in
      commit)
        cwd_dir="$repo_dir"
        cmd="git commit -m test"
        ;;
      dash_c)
        cwd_dir="$TEST_DIR/class-other/repo"
        cmd="git -C $repo_dir commit -m test"
        ;;
      config_c)
        cwd_dir="$repo_dir"
        cmd="git -c user.name=other commit -m test"
        ;;
      cd_commit)
        cwd_dir="$TEST_DIR/class-other/repo"
        cmd="cd $repo_dir && git commit -m test"
        ;;
      push)
        cwd_dir="$repo_dir"
        cmd="git push"
        ;;
      commit_am)
        cwd_dir="$repo_dir"
        cmd="git commit -am x"
        ;;
      commit_and_push)
        cwd_dir="$repo_dir"
        cmd="git commit -m x && git push"
        ;;
      bash_c_commit)
        cwd_dir="$repo_dir"
        cmd="bash -c 'git commit -m x'"
        ;;
    esac
    case "$stub_exit" in
      0) expected_status=0 ;;
      1) expected_status=2 ;;
      3) expected_status=0 ;;
    esac
    status="$(run_hook "$cwd_dir" "$case_dir/tmp" "$cmd")"
    assert_status "$expected_status" "$status" "class[$form, exit=$stub_exit] exits $expected_status" "$case_dir/tmp.err"
    assert_stub_args "$case_dir/stub.log" "$expected_args" "$repo_dir" "class[$form, exit=$stub_exit] invokes stub with expected args in audit root"
    if [ "$stub_exit" = 1 ]; then
      if grep -Fxq "repo-gate-stub: exit=1 args=$expected_args" "$case_dir/tmp.err"; then
        pass "class[$form, exit=1] forwards stub output to stderr"
      else
        fail "class[$form, exit=1] forwards stub output to stderr" "stderr: $(head -c 600 "$case_dir/tmp.err")"
      fi
    elif [ "$stub_exit" = 3 ]; then
      assert_one_notice "$case_dir/tmp.err" "fallow-gate: repository gate exited 3 (repo-gate-stub: exit=3 args=), skipping." "class[$form, exit=3] emits exact stderr notice"
    fi
  done
done

# (r) Command that stages and commits in one call (git add src/new.ts && git
# commit -m x) must invoke the repository gate with no arguments; a stub that
# exits 1 on any argument proves no --staged flag is passed and the stub's own
# exit code decides.
for stub_exit in 0 1; do
  case_dir="$TEST_DIR/r-${stub_exit}"
  make_fixture "$case_dir"
  cat >"$case_dir/repo/stub-gate.sh" <<STUB
#!/usr/bin/env bash
printf 'cwd=%s\nargs=%s\n' "\$(pwd -P)" "\$*" >"$case_dir/stub.log"
if [ "\$#" -ne 0 ]; then
  echo "repo-gate-stub: unexpected args=\$*" >&2
  exit 1
fi
echo "repo-gate-stub: exit=$stub_exit args=" >&2
exit "$stub_exit"
STUB
  chmod +x "$case_dir/repo/stub-gate.sh"
  printf '{ "name": "fixture", "private": true, "type": "module", "main": "src/index.ts", "scripts": { "quality:fallow:gate": "bash ./stub-gate.sh" } }\n' >"$case_dir/repo/package.json"
  fixture_git "$case_dir/repo" add package.json stub-gate.sh
  fixture_git "$case_dir/repo" commit -q -m "add arg-rejecting repository fallow gate"
  printf 'export const added = 1;\n' >"$case_dir/repo/src/new.ts"
  repo_dir="$(CDPATH='' cd "$case_dir/repo" && pwd -P)"
  status="$(run_hook "$repo_dir" "$case_dir/tmp" "git add src/new.ts && git commit -m x")"
  if [ "$stub_exit" = 0 ]; then
    expected_status=0
  else
    expected_status=2
  fi
  assert_status "$expected_status" "$status" "add-and-commit with arg-rejecting stub (exit=$stub_exit) exits $expected_status" "$case_dir/tmp.err"
  assert_stub_args "$case_dir/stub.log" "" "$repo_dir" "add-and-commit with arg-rejecting stub (exit=$stub_exit) receives no arguments in audit root"
  assert_clean "$repo_dir" "$case_dir/tmp" "add-and-commit (exit=$stub_exit) leaves no temporary worktree or files"
done

echo "passed: $PASSED, failed: $FAILED"
[ "$FAILED" -eq 0 ]
