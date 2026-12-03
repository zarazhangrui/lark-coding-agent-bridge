#!/usr/bin/env bash
set -euo pipefail

GIV="${GIV:?set GIV=/path/to/giv}"
REAL_GIT="$(command -v git)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/giv-smoke.XXXXXX")"
DAEMON_PID=""

cleanup() {
  if [[ -n "$DAEMON_PID" ]] && kill -0 "$DAEMON_PID" 2>/dev/null; then
    "$GIV" ctl --control "$TMP/givd.sock" shutdown >/dev/null 2>&1 || true
    kill -TERM "$DAEMON_PID" 2>/dev/null || true
    wait "$DAEMON_PID" 2>/dev/null || true
  fi
  fusermount3 -u -z "$TMP/mnt" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

PASS=0
ok() { PASS=$((PASS + 1)); echo "  [PASS #$PASS] $1"; }
fail() { echo "  [FAIL] $1" >&2; exit 1; }
assert_eq() {
  if [[ "$1" != "$2" ]]; then
    fail "$3: expected '$2', got '$1'"
  fi
}

echo "=== 1. Prepare seed Git repo & bare GitLab mirror ==="
mkdir -p "$TMP/seed" "$TMP/gitlab.git" "$TMP/shim"
"$REAL_GIT" init -q --bare -b main "$TMP/gitlab.git"
"$REAL_GIT" init -q -b main "$TMP/seed"
"$REAL_GIT" -C "$TMP/seed" config user.name "Human Dev"
"$REAL_GIT" -C "$TMP/seed" config user.email "human@example.com"
printf 'build/\n*.o\n' > "$TMP/seed/.gitignore"
printf 'hello world\n' > "$TMP/seed/README.md"
printf 'line1\nline2\nline3\nline4\nline5\n' > "$TMP/seed/shared.txt"
mkdir -p "$TMP/seed/src"
printf 'int main() { return 0; }\n' > "$TMP/seed/src/main.c"
"$REAL_GIT" -C "$TMP/seed" add -A
"$REAL_GIT" -C "$TMP/seed" commit -q -m "initial commit"
"$REAL_GIT" -C "$TMP/seed" push -q "$TMP/gitlab.git" main
SEED_HEAD="$("$REAL_GIT" -C "$TMP/seed" rev-parse HEAD)"

echo "=== 2. Admission checks (compliant vs symlink vs LFS .gitattributes) ==="
"$GIV" check-git "$TMP/seed" >/dev/null && ok "compliant repo passes admission"

cp -a "$TMP/seed" "$TMP/bad-sym"
ln -s README.md "$TMP/bad-sym/link.md"
"$REAL_GIT" -C "$TMP/bad-sym" add link.md && "$REAL_GIT" -C "$TMP/bad-sym" commit -q -m "add symlink"
if "$GIV" check-git "$TMP/bad-sym" >/dev/null 2>&1; then
  fail "tracked symlink should be rejected"
else
  ok "tracked symlink rejected by admission"
fi

cp -a "$TMP/seed" "$TMP/bad-lfs"
printf '*.bin filter=lfs diff=lfs merge=lfs\n' > "$TMP/bad-lfs/.gitattributes"
"$REAL_GIT" -C "$TMP/bad-lfs" add .gitattributes && "$REAL_GIT" -C "$TMP/bad-lfs" commit -q -m "add lfs"
if "$GIV" check-git "$TMP/bad-lfs" >/dev/null 2>&1; then
  fail "LFS .gitattributes should be rejected"
else
  ok "byte-altering .gitattributes rejected by admission"
fi

echo "=== 3. Init giv repo (full copy into pack slab, zero loose objects) & start givd ==="
"$GIV" init --from-git "$TMP/gitlab.git" --ref refs/heads/main --copy "$TMP/repo.giv" >/dev/null
ok "giv init --from-git --copy succeeded"

mkdir -p "$TMP/state" "$TMP/mnt"
"$GIV" daemon --repo "$TMP/repo.giv" --state "$TMP/state" --control "$TMP/givd.sock" --threads 16 "$TMP/mnt" >"$TMP/givd.log" 2>&1 &
DAEMON_PID=$!
for _ in $(seq 1 100); do
  if [[ -S "$TMP/givd.sock" ]] && "$GIV" ctl --control "$TMP/givd.sock" stat >/dev/null 2>&1; then
    break
  fi
  sleep 0.05
done
STAT_JSON="$("$GIV" ctl --control "$TMP/givd.sock" stat)"
assert_eq "$(python3 -c 'import sys,json; print(json.load(sys.stdin)["store"]["loose_objects"])' <<<"$STAT_JSON")" "0" "zero loose objects"
ok "givd mounted & serving with 0 loose objects"

echo "=== 4. Create zero-.git workspace, verify hidden marker & file operations ==="
"$GIV" ctl --control "$TMP/givd.sock" ws_create name=w1 base=main >/dev/null
WS1="$TMP/mnt/w1"
[[ ! -e "$WS1/.git" ]] || fail "workspace must not expose .git"
if ls -a "$WS1" | grep -qx '.giv-ws'; then
  fail ".giv-ws should be omitted from readdir"
fi
[[ -r "$WS1/.giv-ws" ]] || fail ".giv-ws should be readable on direct lookup"
assert_eq "$(cat "$WS1/README.md")" "hello world" "lower file read via FUSE"
ok "zero-.git workspace created with hidden lookup-only .giv-ws"

# Make edits: modify, create nested, delete, ignored build artifact + ignored symlink
printf 'LINE1_W1\nline2\nline3\nline4\nline5\n' > "$WS1/shared.txt"
printf 'w1 feature\n' > "$WS1/w1.txt"
mkdir -p "$WS1/build"
printf 'compiled obj\n' > "$WS1/build/out.o"
ln -s /nonexistent "$WS1/build/venv_sym"

# Non-ignored symlink must be rejected by snap!
ln -s README.md "$WS1/bad_sym"
if (cd "$WS1" && "$GIV" snap >/dev/null 2>&1); then
  fail "non-ignored symlink should be rejected on snap"
else
  ok "non-ignored symlink rejected on snap while ignored build/venv_sym is tolerated"
fi
rm "$WS1/bad_sym"

echo "=== 5. Immutable CitC-style snapshot, readonly mount & materialize ==="
SNAP_JSON="$(cd "$WS1" && "$GIV" snap --label precheck-1)"
SNAP_ID="$(python3 -c 'import sys,json; print(json.load(sys.stdin)["snapshot"]["id"])' <<<"$SNAP_JSON")"
SNAP_TREE="$(python3 -c 'import sys,json; print(json.load(sys.stdin)["snapshot"]["tree_oid"])' <<<"$SNAP_JSON")"
# Edit workspace AFTER snap; snapshot must stay immutable!
printf 'LATER_EDIT\n' > "$WS1/w1.txt"

"$GIV" ctl --control "$TMP/givd.sock" snap_mount snapshot="$SNAP_ID" name=ro-snap1 >/dev/null
assert_eq "$(cat "$TMP/mnt/ro-snap1/w1.txt")" "w1 feature" "readonly snap isolated from later edits"
if (echo hack > "$TMP/mnt/ro-snap1/w1.txt") 2>/dev/null; then
  fail "readonly snap mount should refuse writes (EROFS)"
else
  ok "readonly snapshot mount serves immutable tree and refuses writes"
fi

"$GIV" ctl --control "$TMP/givd.sock" snap_materialize snapshot="$SNAP_ID" dest="$TMP/mat-snap1" >/dev/null
assert_eq "$(cat "$TMP/mat-snap1/w1.txt")" "w1 feature" "materialized snapshot content"
[[ ! -e "$TMP/mat-snap1/build/out.o" ]] || fail "ignored artifact must not enter snapshot"
ok "snapshot materialized cleanly for remote execution"

# Restore w1.txt for clean commit later
printf 'w1 feature\n' > "$WS1/w1.txt"

echo "=== 6. Tier-2 lightweight git shim (read-only parity + write blocking + nested git init passthrough) ==="
ln -sf "$GIV" "$TMP/shim/git"
export PATH="$TMP/shim:$PATH"
export GIV_REAL_GIT="$REAL_GIT"

assert_eq "$(git -C "$WS1" rev-parse HEAD)" "$SEED_HEAD" "git rev-parse HEAD"
assert_eq "$(git -C "$WS1" rev-parse --show-toplevel)" "$WS1" "git rev-parse --show-toplevel"
assert_eq "$(git -C "$WS1" rev-parse --is-inside-work-tree)" "true" "git rev-parse --is-inside-work-tree"
assert_eq "$(git -C "$WS1" rev-parse --is-bare-repository)" "false" "git rev-parse --is-bare-repository"
assert_eq "$(git -C "$WS1" config --get core.bare)" "false" "read-only git config --get"

PORC="$(git -C "$WS1" status --porcelain)"
grep -q '^ M shared.txt$' <<<"$PORC" || fail "git status missing modified shared.txt: $PORC"
grep -q '^?? w1.txt$' <<<"$PORC" || fail "git status missing untracked w1.txt: $PORC"
if grep -q 'build/out.o' <<<"$PORC"; then
  fail "git status leaked ignored build/out.o"
fi
assert_eq "$(git -C "$WS1" diff --name-only)" "shared.txt" "git diff --name-only"
git -C "$WS1" diff | grep -q '^-line1$' || fail "git diff missing -line1"
git -C "$WS1" diff | grep -q '^+LINE1_W1$' || fail "git diff missing +LINE1_W1"
assert_eq "$(git -C "$WS1" show HEAD:README.md)" "hello world" "git show HEAD:README.md"
git -C "$WS1" cat-file -e HEAD:src/main.c || fail "git cat-file -e"
assert_eq "$(git -C "$WS1" ls-files src)" "src/main.c" "git ls-files"
assert_eq "$(git -C "$WS1" rev-list --count HEAD)" "1" "git rev-list --count"
git -C "$WS1" check-ignore -q build/out.o || fail "git check-ignore"
ok "git shim read-only commands match Git semantics"

# Write commands MUST be blocked with exit code 2!
for badcmd in "config core.bare true" "checkout main" "commit -m x" "push origin main" "reset --hard"; do
  set +e
  git -C "$WS1" $badcmd >/dev/null 2>&1
  rc=$?
  set -e
  assert_eq "$rc" "2" "mutating git '$badcmd' must exit 2"
done
ok "mutating git commands blocked cleanly (exit 2)"

# Nested `git init` (both `git init <subdir>` and `git -C <subdir> init`) MUST pass through to real git!
git init -q -b main "$WS1/build/scratch_repo"
git -C "$WS1/build/scratch_repo" config user.name "Test"
git -C "$WS1/build/scratch_repo" config user.email "t@t"
echo hi > "$WS1/build/scratch_repo/f.txt"
git -C "$WS1/build/scratch_repo" add f.txt
git -C "$WS1/build/scratch_repo" commit -q -m "nested test repo"
assert_eq "$(git -C "$WS1/build/scratch_repo" rev-list --count HEAD)" "1" "nested git init passthrough"
mkdir -p "$WS1/build/scratch_repo2"
git -C "$WS1/build/scratch_repo2" init -q -b main
[[ -d "$WS1/build/scratch_repo2/.git" ]] || fail "git -C <subdir> init must pass through"
ok "nested git init test repos pass through to real git transparently"

echo "=== 7. Parallel multi-agent 3-way merge, stable ChangeId, conflict isolation & ws_sync ==="
"$GIV" ctl --control "$TMP/givd.sock" ws_create name=w2 base=main >/dev/null
"$GIV" ctl --control "$TMP/givd.sock" ws_create name=w3 base=main >/dev/null
WS2="$TMP/mnt/w2"
WS3="$TMP/mnt/w3"

printf 'line1\nline2\nline3\nline4\nLINE5_W2\n' > "$WS2/shared.txt"
printf 'w2 feature\n' > "$WS2/w2.txt"

printf 'CONFLICT_W3\nline2\nline3\nline4\nline5\n' > "$WS3/shared.txt"

C1_JSON="$(cd "$WS1" && "$GIV" commit -m "w1 change")"
C2_JSON="$(cd "$WS2" && "$GIV" commit -m "w2 change")"
C3_JSON="$(cd "$WS3" && "$GIV" commit -m "w3 conflicting change")"
CHG1="$(python3 -c 'import sys,json; print(json.load(sys.stdin)["change_id"])' <<<"$C1_JSON")"
CHG2="$(python3 -c 'import sys,json; print(json.load(sys.stdin)["change_id"])' <<<"$C2_JSON")"
CHG3="$(python3 -c 'import sys,json; print(json.load(sys.stdin)["change_id"])' <<<"$C3_JSON")"

LAND_JSON="$("$GIV" land --control "$TMP/givd.sock" "$CHG1" "$CHG2" "$CHG3")"
LANDED_N="$(python3 -c 'import sys,json; print(len(json.load(sys.stdin)["landed"]))' <<<"$LAND_JSON")"
CONF_N="$(python3 -c 'import sys,json; print(len(json.load(sys.stdin)["conflicts"]))' <<<"$LAND_JSON")"
assert_eq "$LANDED_N" "2" "w1+w2 must land cleanly via in-process 3-way merge"
assert_eq "$CONF_N" "1" "w3 must be isolated as conflict"
ok "batch land: w1 + w2 3-way merged atomically, w3 isolated as conflict"

# Sync w1 to main: must see w2.txt AND merged shared.txt while keeping build/out.o!
(cd "$WS1" && "$GIV" sync main --mode reset >/dev/null)
assert_eq "$(cat "$WS1/w2.txt")" "w2 feature" "ws_sync exposes w2.txt"
assert_eq "$(head -n1 "$WS1/shared.txt")" "LINE1_W1" "merged top line"
assert_eq "$(tail -n1 "$WS1/shared.txt")" "LINE5_W2" "merged bottom line"
[[ -f "$WS1/build/out.o" ]] || fail "untracked build/out.o must survive ws_sync reset"
ok "ws_sync updated workspace in O(changed) while preserving build/"

# Stable ChangeId check: chg2 has landed_oid != original commit_oid (was rebased), same ChangeId!
CHG2_SHOW="$("$GIV" ctl --control "$TMP/givd.sock" change_show change="$CHG2")"
python3 -c 'import sys,json; c=json.load(sys.stdin)["change"]; assert c["status"]=="landed" and len(c["revisions"])==2 and c["landed_oid"]==c["revisions"][-1]["commit_oid"]' <<<"$CHG2_SHOW"
ok "stable ChangeId tracks rebased revision cleanly"

echo "=== 8. Content-addressed Observation Cache & Revert/Undo ==="
"$GIV" obs record --control "$TMP/givd.sock" --snapshot "$SNAP_ID" --target unit-tests --status pass --duration-ms 420 >/dev/null
OBS_Q="$("$GIV" obs query --control "$TMP/givd.sock" --tree "$SNAP_TREE" --target unit-tests)"
python3 -c 'import sys,json; obs=json.load(sys.stdin)["observations"]; assert len(obs)==1 and obs[0]["status"]=="pass"' <<<"$OBS_Q"
ok "observation cache hit by content-addressed tree_oid"

MAIN_BEFORE_REV="$("$GIV" ctl --control "$TMP/givd.sock" resolve_rev rev=main | python3 -c 'import sys,json; print(json.load(sys.stdin)["oid"])')"
"$GIV" revert --control "$TMP/givd.sock" "$CHG2" >/dev/null
MAIN_AFTER_REV="$("$GIV" ctl --control "$TMP/givd.sock" resolve_rev rev=main | python3 -c 'import sys,json; print(json.load(sys.stdin)["oid"])')"
[[ "$MAIN_BEFORE_REV" != "$MAIN_AFTER_REV" ]] || fail "revert must advance main"
"$GIV" undo --control "$TMP/givd.sock" >/dev/null
MAIN_AFTER_UNDO="$("$GIV" ctl --control "$TMP/givd.sock" resolve_rev rev=main | python3 -c 'import sys,json; print(json.load(sys.stdin)["oid"])')"
assert_eq "$MAIN_AFTER_UNDO" "$MAIN_BEFORE_REV" "undo restores exact pre-revert main"
ok "in-process revert + op-log undo verified"

echo "=== 9. 100% GitLab bidirectional export/import + git fsck --full + non-FF rebase ==="
LOOSE_BEFORE="$("$REAL_GIT" --git-dir="$TMP/gitlab.git" count-objects | awk '{print $1}')"
EXP1="$("$GIV" ctl --control "$TMP/givd.sock" export_git git_path="$TMP/gitlab.git" src_ref=refs/heads/main dst_ref=refs/heads/main)"
"$REAL_GIT" --git-dir="$TMP/gitlab.git" fsck --full --strict >/dev/null
"$REAL_GIT" clone -q "$TMP/gitlab.git" "$TMP/human-clone"
assert_eq "$(cat "$TMP/human-clone/w1.txt")" "w1 feature" "GitLab clone has w1.txt"
assert_eq "$(cat "$TMP/human-clone/w2.txt")" "w2 feature" "GitLab clone has w2.txt"
assert_eq "$(tail -n1 "$TMP/human-clone/shared.txt")" "LINE5_W2" "GitLab clone has 3-way merged shared.txt"
"$REAL_GIT" -C "$TMP/human-clone" log -n 1 | grep -q "Giv-Change-Id: $CHG2" || fail "missing Giv-Change-Id trailer"
LOOSE_AFTER="$("$REAL_GIT" --git-dir="$TMP/gitlab.git" count-objects | awk '{print $1}')"
assert_eq "$((LOOSE_AFTER - LOOSE_BEFORE))" "0" "exported GitLab packfile created 0 new loose objects"
ok "GitLab export passed git fsck --full with 0 new loose objects and exact trailers"

# Simulate concurrent human push to GitLab + agent land in giv (non-FF!)
"$REAL_GIT" -C "$TMP/human-clone" config user.name "Human"
"$REAL_GIT" -C "$TMP/human-clone" config user.email "h@e"
echo "from human on gitlab" > "$TMP/human-clone/human.txt"
"$REAL_GIT" -C "$TMP/human-clone" add human.txt
"$REAL_GIT" -C "$TMP/human-clone" commit -q -m "human MR merged on GitLab"
"$REAL_GIT" -C "$TMP/human-clone" push -q origin main

echo "from agent in giv" > "$WS1/agent_after.txt"
C4_JSON="$(cd "$WS1" && "$GIV" commit -m "agent concurrent commit" --new)"
CHG4="$(python3 -c 'import sys,json; print(json.load(sys.stdin)["change_id"])' <<<"$C4_JSON")"
"$GIV" land --control "$TMP/givd.sock" "$CHG4" >/dev/null

EXP2="$("$GIV" ctl --control "$TMP/givd.sock" export_git git_path="$TMP/gitlab.git" src_ref=refs/heads/main dst_ref=refs/heads/main)"
python3 -c 'import sys,json; assert json.load(sys.stdin)["export"]["rebased_on_remote"] is True' <<<"$EXP2"
"$REAL_GIT" --git-dir="$TMP/gitlab.git" fsck --full --strict >/dev/null
"$REAL_GIT" -C "$TMP/human-clone" pull -q --ff-only origin main
assert_eq "$(cat "$TMP/human-clone/human.txt")" "from human on gitlab" "human commit preserved"
assert_eq "$(cat "$TMP/human-clone/agent_after.txt")" "from agent in giv" "rebased agent commit exported"
ok "non-FF GitLab export auto-imported human commit, rebased in-memory, and pushed FF cleanly"

echo "=== 10. Crash recovery (kill -9 givd with dirty edits & whiteouts) ==="
echo "dirty before crash" > "$WS1/unsaved.txt"
rm "$WS1/README.md"
kill -9 "$DAEMON_PID"
wait "$DAEMON_PID" 2>/dev/null || true
DAEMON_PID=""

"$GIV" daemon --repo "$TMP/repo.giv" --state "$TMP/state" --control "$TMP/givd.sock" --threads 16 "$TMP/mnt" >>"$TMP/givd.log" 2>&1 &
DAEMON_PID=$!
for _ in $(seq 1 100); do
  if [[ -S "$TMP/givd.sock" ]] && "$GIV" ctl --control "$TMP/givd.sock" stat >/dev/null 2>&1; then
    break
  fi
  sleep 0.05
done
assert_eq "$(cat "$WS1/unsaved.txt")" "dirty before crash" "dirty file survived kill -9"
[[ ! -e "$WS1/README.md" ]] || fail "whiteout deletion must survive kill -9"
ST_AFTER="$("$GIV" ctl --control "$TMP/givd.sock" stat)"
assert_eq "$(python3 -c 'import sys,json; print(json.load(sys.stdin)["store"]["loose_objects"])' <<<"$ST_AFTER")" "0" "still 0 loose objects after crash recovery"
ok "kill -9 crash recovery detached dead mount and preserved all workspace edits & slab objects"

echo ""
echo "ALL $PASS SMOKE CHECKS PASSED!"
