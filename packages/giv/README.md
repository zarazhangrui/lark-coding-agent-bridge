# giv

Scalable, snapshot-first version control daemon, CitC-style FUSE thin workspaces, in-process 3-way merge/landing engine, 100% GitLab-compatible packfile bridge, and Tier-2 `git` CLI shim for multi-agent workflows.

Developed as a standalone Rust module (`packages/giv`) matching the packaging conventions of `packages/workspace-fs`, with zero runtime dependency on Node or the bridge.

## Architecture (Tier 2)

1. **Pack-Only Object Store (`src/store.rs`)**:
   - Uses exact Git SHA-1 canonical serialization (`blob`/`tree`/`commit`), so every commit and tree OID is 100% GitLab-compatible.
   - All writes append sequentially into framed, zlib-compressed, CRC32-checked pack segments (`objects/seg-*.gseg` + `.gidx`) — **zero loose object files**.
   - Reads use `pread()` (never `mmap()`), avoiding stale-mmap corruption on 3FS/Weka.
   - Supports zero-copy onboarding over an immutable base Git repository (`--from-git`) or full self-contained copy (`--copy`).

2. **Stable `ChangeId`, Immutable `Snapshot`, Op Log & Observation Cache (`src/meta.rs`)**:
   - Every logical change has a stable `chg_<hex>` ID that survives rebases and landing replays, linking revisions cleanly even when Git commit SHAs change (`Giv-Change-Id` trailer emitted in exported commits).
   - `ws_snap` freezes O(changed) workspace edits into a content-addressed `snap_<hex>` that can be mounted read-only in milliseconds (`snap_mount`) or materialized to remote execution nodes (`snap_materialize`).
   - `obs_record` / `obs_query` attach build/test results directly to `(tree_oid, target)`.
   - `op_log` + `undo` record and reverse ref movements safely.

3. **CitC-Style FUSE3 Thin Workspaces (`src/fs.rs`, `src/workspace.rs`, `src/setbase.rs`)**:
   - **No `.git` directory, no Git index, no `index.lock`** inside worker workspaces.
   - Hidden lookup-only `.giv-ws` marker (omitted from `readdir`) lets `giv` and the `git` shim discover the daemon socket automatically.
   - 128 KiB `blksize`, 2048 open-file LRU, 64 default FUSE threads, crash-safe `pending.json` syncs, and O(changed) `ws_sync` with surgical kernel cache invalidation.

4. **In-Process 3-Way Merge, Batch Landing & GitLab Bridge (`src/merge.rs`, `src/git_bridge.rs`)**:
   - Subtree-sharing O(changed) 3-way tree + Myers line-level blob merge purely in memory (zero worktrees, zero `git` subprocess forks).
   - `land` stacks N changes atomically onto `main`, isolates conflicts per change, and advances `main` via CAS.
   - `export_git` emits a canonical Git Packfile v2 (`git index-pack --stdin`, 0 loose objects) and automatically imports/rebases if GitLab `main` advanced concurrently.

5. **Tier-2 Lightweight `git` Compatibility Shim (`src/git_shim.rs`)**:
   - Multi-call binary: symlinking `git -> giv` ahead of `/usr/bin/git` on worker `PATH` intercepts read-only commands (`rev-parse`, `status`, `diff`, `ls-files`, `log`, `show`, `cat-file`, `ls-tree`, `merge-base`, `rev-list`, `check-ignore`, `symbolic-ref`, `branch`, `show-ref`, read-only `config`) and answers them via `givd` in milliseconds.
   - Blocks mutating `git` commands (`config <k> <v>`, `checkout`, `reset`, `rebase`, `commit`, `push`, `worktree`, etc.) with exit code 2 and actionable `giv` guidance.
   - Transparently `execvp`s real `/usr/bin/git` outside giv workspaces or inside nested test repos created with `git init`.

## Build & Verify

```bash
export PATH="$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR="/tmp/giv-build-$(id -u)"
cargo test --release --offline
cargo build --release --offline
GIV="$CARGO_TARGET_DIR/release/giv" bash tests/smoke.sh
GIV="$CARGO_TARGET_DIR/release/giv" bash tests/bench.sh /path/to/git-repo HEAD
```
