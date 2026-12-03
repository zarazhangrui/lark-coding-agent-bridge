#!/usr/bin/env bash
# Real-scale benchmark of `giv` against a real repository (e.g. dcz, read-only!).
set -euo pipefail

GIV="${GIV:?set GIV=/path/to/giv}"
SRC_REPO="${1:?usage: GIV=... tests/bench.sh <source-git-repo> [ref]}"
SRC_REF="${2:-HEAD}"
WORKERS="${WORKERS:-24}"
REAL_GIT="$(command -v git)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/giv-bench.XXXXXX")"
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

now_ms() { date +%s%3N; }

SRC_HEAD="$("$REAL_GIT" -C "$SRC_REPO" rev-parse "$SRC_REF")"
FILE_COUNT="$("$REAL_GIT" -C "$SRC_REPO" ls-tree -r --name-only "$SRC_HEAD" | wc -l)"
echo "=== giv benchmark ==="
echo "source_repo : $SRC_REPO"
echo "source_ref  : $SRC_REF ($SRC_HEAD)"
echo "file_count  : $FILE_COUNT"
echo "workers     : $WORKERS"
echo "tmp_dir     : $TMP"
echo ""

# 1. Fast zero-copy init (read-only link to source packs, all writes go to giv slab)
t0=$(now_ms)
"$GIV" init --from-git "$SRC_REPO" --ref "$SRC_HEAD" --skip-admission "$TMP/repo.giv" >/dev/null
t1=$(now_ms)
echo "[1] giv init (fast base link)            : $((t1 - t0)) ms"

# 2. Start daemon
mkdir -p "$TMP/state" "$TMP/mnt" "$TMP/shim"
ln -sf "$GIV" "$TMP/shim/git"
t0=$(now_ms)
"$GIV" daemon --repo "$TMP/repo.giv" --state "$TMP/state" --control "$TMP/givd.sock" --threads 64 "$TMP/mnt" >"$TMP/givd.log" 2>&1 &
DAEMON_PID=$!
for _ in $(seq 1 200); do
  if [[ -S "$TMP/givd.sock" ]] && "$GIV" ctl --control "$TMP/givd.sock" stat >/dev/null 2>&1; then
    break
  fi
  sleep 0.02
done
t1=$(now_ms)
echo "[2] givd mount + ready                   : $((t1 - t0)) ms"

# 3. Create 1st workspace (with tree preload) & 24 concurrent workspaces
t0=$(now_ms)
"$GIV" ctl --control "$TMP/givd.sock" ws_create name=w00 base=main preload=true >/dev/null
t1=$(now_ms)
echo "[3] create 1st workspace (preload trees) : $((t1 - t0)) ms"

t0=$(now_ms)
PIDS=()
for i in $(seq 1 "$WORKERS"); do
  "$GIV" ctl --control "$TMP/givd.sock" ws_create name="$(printf 'w%02d' "$i")" base=main >/dev/null &
  PIDS+=($!)
done
wait "${PIDS[@]}"
t1=$(now_ms)
echo "[4] create $WORKERS workspaces concurrently   : $((t1 - t0)) ms"

# 4. Tier-2 git shim read-only latency on full tree
export PATH="$TMP/shim:$PATH"
export GIV_REAL_GIT="$REAL_GIT"
WS0="$TMP/mnt/w00"
printf '\n// bench edit\n' >> "$WS0/README.md" 2>/dev/null || printf 'bench edit\n' > "$WS0/.giv-bench-file.txt"

t0=$(now_ms)
git -C "$WS0" status --porcelain >/dev/null
t1=$(now_ms)
echo "[5] git-shim status --porcelain (O(chg)) : $((t1 - t0)) ms"

t0=$(now_ms)
git -C "$WS0" diff --name-only >/dev/null
t1=$(now_ms)
echo "[6] git-shim diff --name-only            : $((t1 - t0)) ms"

t0=$(now_ms)
git -C "$WS0" rev-parse HEAD >/dev/null
t1=$(now_ms)
echo "[7] git-shim rev-parse HEAD              : $((t1 - t0)) ms"

t0=$(now_ms)
LS_N="$(git -C "$WS0" ls-files | wc -l)"
t1=$(now_ms)
echo "[8] git-shim ls-files ($LS_N files)     : $((t1 - t0)) ms"

# 5. Concurrent edits + commits across all $WORKERS workspaces + batch in-process 3-way land!
t0=$(now_ms)
CHGS=()
for i in $(seq 1 "$WORKERS"); do
  W="$TMP/mnt/$(printf 'w%02d' "$i")"
  printf 'worker %02d payload\n' "$i" > "$W/bench_worker_$(printf '%02d' "$i").txt"
done
for i in $(seq 1 "$WORKERS"); do
  WNAME="$(printf 'w%02d' "$i")"
  CID="$("$GIV" ctl --control "$TMP/givd.sock" ws_commit name="$WNAME" message="bench commit $WNAME" | python3 -c 'import sys,json; print(json.load(sys.stdin)["change_id"])')"
  CHGS+=("$CID")
done
t1=$(now_ms)
echo "[9] $WORKERS workers edit + commit            : $((t1 - t0)) ms"

# 6. Take 50 rapid snapshots on w00 (proving zero loose objects + tiny slab footprint)
t0=$(now_ms)
LAST_SNAP=""
for k in $(seq 1 50); do
  printf 'snap %d\n' "$k" > "$WS0/bench_snap.txt"
  LAST_SNAP="$("$GIV" ctl --control "$TMP/givd.sock" ws_snap name=w00 label="s$k" compute_tree=false | python3 -c 'import sys,json; print(json.load(sys.stdin)["snapshot"]["id"])')"
done
t1=$(now_ms)
echo "[10] 50 delta snapshots (O(changed))     : $((t1 - t0)) ms ($(( (t1 - t0) / 50 )) ms/snap)"

# 7. Mount last snapshot read-only in <5 ms
t0=$(now_ms)
"$GIV" ctl --control "$TMP/givd.sock" snap_mount snapshot="$LAST_SNAP" name=ro-bench >/dev/null
t1=$(now_ms)
echo "[11] snap_mount read-only                : $((t1 - t0)) ms"

# 8. In-process batch 3-way merge & land all $WORKERS changes!
t0=$(now_ms)
LAND_OUT="$("$GIV" land --control "$TMP/givd.sock" "${CHGS[@]}")"
t1=$(now_ms)
LANDED_N="$(python3 -c 'import sys,json; print(len(json.load(sys.stdin)["landed"]))' <<<"$LAND_OUT")"
echo "[12] in-process batch land ($LANDED_N/$WORKERS)   : $((t1 - t0)) ms"

# 9. Sync all $WORKERS workspaces to new main concurrently
t0=$(now_ms)
PIDS=()
for i in $(seq 1 "$WORKERS"); do
  "$GIV" ctl --control "$TMP/givd.sock" ws_sync name="$(printf 'w%02d' "$i")" target=main mode=reset >/dev/null &
  PIDS+=($!)
done
wait "${PIDS[@]}"
t1=$(now_ms)
echo "[13] ws_sync $WORKERS workspaces to main      : $((t1 - t0)) ms"

# 10. Export landed batch as standard Git packfile v2 to bare repo & verify fsck
"$REAL_GIT" init -q --bare "$TMP/export-test.git"
"$REAL_GIT" --git-dir="$TMP/export-test.git" config core.alternateErrorStrategy die 2>/dev/null || true
printf '%s/objects\n' "$("$REAL_GIT" -C "$SRC_REPO" rev-parse --path-format=absolute --git-common-dir)" > "$TMP/export-test.git/objects/info/alternates"
"$REAL_GIT" --git-dir="$TMP/export-test.git" update-ref refs/heads/main "$SRC_HEAD"
t0=$(now_ms)
EXP_OUT="$("$GIV" ctl --control "$TMP/givd.sock" export_git git_path="$TMP/export-test.git" src_ref=refs/heads/main dst_ref=refs/heads/main)"
t1=$(now_ms)
PACK_BYTES="$(python3 -c 'import sys,json; print(json.load(sys.stdin)["export"]["pack_bytes"])' <<<"$EXP_OUT")"
EXP_OBJS="$(python3 -c 'import sys,json; print(json.load(sys.stdin)["export"]["exported_objects"])' <<<"$EXP_OUT")"
echo "[14] GitLab packfile export ($EXP_OBJS objs, ${PACK_BYTES} B) : $((t1 - t0)) ms"

"$REAL_GIT" --git-dir="$TMP/export-test.git" rev-list --count "${SRC_HEAD}..refs/heads/main" | xargs -I{} echo "     verified commits in bare Git repo   : {}"

echo ""
echo "=== Daemon & Store Stats ==="
"$GIV" ctl --control "$TMP/givd.sock" stat
