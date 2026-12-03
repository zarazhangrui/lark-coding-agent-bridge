//! Instant O(changed) workspace base pointer moves (`set_base` / `sync`) with kernel cache invalidation.
//!
//! No Git index rewrite, no `index.lock`, no `git reset --hard`. Moving across thousands of commits
//! only touches files in the workspace's own small upper/whiteout overlay and notifies the kernel of
//! paths that changed between `old_root` and `new_root`.

use crate::fs::Shared;
use crate::oid::Oid;
use crate::store::{EntryKind, ObjectStore};
use crate::workspace::{natural, same_blob_content, split, write_whole, Low, Workspace};
use fuser::INodeNo;
use std::collections::{BTreeMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum SyncMode {
    /// Tracked changes are dropped to match target; untracked files (e.g. build/) survive.
    Reset,
    /// Local changes stay unless the new target already has the exact same content;
    /// refused with conflict list if target also modified the same path.
    Keep,
}

impl SyncMode {
    pub fn name(self) -> &'static str {
        match self {
            SyncMode::Reset => "reset",
            SyncMode::Keep => "keep",
        }
    }

    pub fn parse(s: &str) -> Option<SyncMode> {
        match s {
            "reset" => Some(SyncMode::Reset),
            "keep" => Some(SyncMode::Keep),
            _ => None,
        }
    }
}

pub struct SyncReport {
    pub dropped: usize,
    pub kept: usize,
    pub deleted: usize,
    pub told: usize,
    pub held: Duration,
}

pub enum SyncOutcome {
    Done(SyncReport),
    Conflicts(Vec<String>),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Hit {
    None,
    Entry(Low),
    Blocked,
}

fn lookup_hit(store: &ObjectStore, root: &Oid, path: &[u8]) -> io::Result<Hit> {
    let mut tree = store.tree(root)?;
    let mut start = 0;
    loop {
        let end = path[start..]
            .iter()
            .position(|&b| b == b'/')
            .map_or(path.len(), |i| start + i);
        let Some(e) = tree.get(&path[start..end]) else {
            return Ok(Hit::None);
        };
        let low = Low {
            kind: e.kind,
            oid: e.oid,
            size: e.size,
        };
        if end == path.len() {
            return Ok(Hit::Entry(low));
        }
        if low.kind != EntryKind::Dir {
            return Ok(Hit::Blocked);
        }
        tree = store.tree(&low.oid)?;
        start = end + 1;
    }
}

#[derive(Default)]
struct InvalChanges {
    paths: HashSet<Vec<u8>>,
    names: HashSet<Vec<u8>>,
    subtrees: HashSet<Vec<u8>>,
}

impl InvalChanges {
    fn content(&mut self, p: &[u8]) {
        self.paths.insert(p.to_vec());
    }

    fn name(&mut self, p: &[u8], subtree: bool) {
        self.paths.insert(p.to_vec());
        self.names.insert(p.to_vec());
        if subtree {
            self.subtrees.insert(p.to_vec());
        }
    }

    fn below(&self, path: &[u8]) -> bool {
        self.subtrees
            .iter()
            .any(|dir| crate::workspace::within(path, dir))
    }
}

fn diff_trees_inval(
    store: &ObjectStore,
    old_root: &Oid,
    new_root: &Oid,
    prefix: &mut Vec<u8>,
    out: &mut InvalChanges,
    touched_files: &mut Vec<u64>,
) -> io::Result<()> {
    if old_root == new_root {
        return Ok(());
    }
    let old_t = store.tree(old_root)?;
    let new_t = store.tree(new_root)?;
    let (mut i, mut j) = (0, 0);
    while i < old_t.entries.len() || j < new_t.entries.len() {
        let cmp = match (old_t.entries.get(i), new_t.entries.get(j)) {
            (Some(a), Some(b)) => crate::store::git_tree_cmp(
                &a.name,
                a.kind == EntryKind::Dir,
                &b.name,
                b.kind == EntryKind::Dir,
            ),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => break,
        };
        let saved = prefix.len();
        match cmp {
            std::cmp::Ordering::Equal => {
                let a = &old_t.entries[i];
                let b = &new_t.entries[j];
                if a.oid != b.oid || a.kind != b.kind {
                    if !prefix.is_empty() {
                        prefix.push(b'/');
                    }
                    prefix.extend_from_slice(&a.name);
                    if a.kind == EntryKind::Dir && b.kind == EntryKind::Dir {
                        diff_trees_inval(store, &a.oid, &b.oid, prefix, out, touched_files)?;
                    } else if !a.kind.is_dir() && !b.kind.is_dir() {
                        out.content(prefix);
                        touched_files.push(natural(prefix));
                    } else {
                        out.name(prefix, a.kind == EntryKind::Dir);
                        if !b.kind.is_dir() {
                            touched_files.push(natural(prefix));
                        }
                    }
                    prefix.truncate(saved);
                }
                i += 1;
                j += 1;
            }
            std::cmp::Ordering::Less => {
                let a = &old_t.entries[i];
                if !prefix.is_empty() {
                    prefix.push(b'/');
                }
                prefix.extend_from_slice(&a.name);
                out.name(prefix, a.kind == EntryKind::Dir);
                prefix.truncate(saved);
                i += 1;
            }
            std::cmp::Ordering::Greater => {
                let b = &new_t.entries[j];
                if !prefix.is_empty() {
                    prefix.push(b'/');
                }
                prefix.extend_from_slice(&b.name);
                out.name(prefix, false);
                if !b.kind.is_dir() {
                    touched_files.push(natural(prefix));
                } else {
                    collect_subtree_files(store, &b.oid, prefix, touched_files)?;
                }
                prefix.truncate(saved);
                j += 1;
            }
        }
    }
    Ok(())
}

fn collect_subtree_files(
    store: &ObjectStore,
    tree_oid: &Oid,
    prefix: &mut Vec<u8>,
    out: &mut Vec<u64>,
) -> io::Result<()> {
    let t = store.tree(tree_oid)?;
    for e in &t.entries {
        let saved = prefix.len();
        if !prefix.is_empty() {
            prefix.push(b'/');
        }
        prefix.extend_from_slice(&e.name);
        if e.kind == EntryKind::Dir {
            collect_subtree_files(store, &e.oid, prefix, out)?;
        } else {
            out.push(natural(prefix));
        }
        prefix.truncate(saved);
    }
    Ok(())
}

fn tell_kernel(shared: &Shared, ws: &Workspace, changes: &InvalChanges) -> usize {
    let Some(notifier) = shared.notifier.get() else {
        return 0;
    };
    let (nodes, names) = {
        let nodes = ws.nodes.lock().unwrap();
        let names: Vec<(u64, Vec<u8>)> = changes
            .names
            .iter()
            .filter_map(|p| {
                let (dir, name) = split(p);
                Some((nodes.peek(dir)?, name.to_vec()))
            })
            .collect();
        let mut touched: Vec<u64> = changes
            .paths
            .iter()
            .filter_map(|p| nodes.peek(p))
            .chain(names.iter().map(|(parent, _)| *parent))
            .collect();
        if !changes.subtrees.is_empty() {
            touched.extend(nodes.select(|p| changes.below(p)).into_iter().map(|(id, _)| id));
        }
        touched.sort_unstable();
        touched.dedup();
        (touched, names)
    };
    for id in &nodes {
        let _ = notifier.inval_inode(INodeNo(*id), 0, 0);
    }
    for (parent, name) in &names {
        let _ = notifier.inval_entry(INodeNo(*parent), OsStr::from_bytes(name));
    }
    nodes.len() + names.len()
}

pub fn set_base(
    shared: &Shared,
    ws: &Workspace,
    to_commit: Oid,
    new_root: Oid,
    mode: SyncMode,
    redo: bool,
) -> io::Result<SyncOutcome> {
    if ws.readonly {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "workspace is read-only"));
    }
    let store = &shared.store;
    store.load_all_trees(&new_root, shared.threads)?;

    let gate = ws.gate.write().unwrap();
    if ws.gone.load(Ordering::Relaxed) {
        return Err(io::ErrorKind::NotFound.into());
    }
    let started = Instant::now();
    let mut view = ws.view.write().unwrap();
    let old_root = view.root;

    let (mut dropped, mut kept, mut conflicts) = (Vec::new(), 0usize, Vec::new());
    let mut unchanged_times: Vec<(u64, u64)> = Vec::new();

    for (path, is_dir) in view.uppers() {
        if is_dir {
            continue;
        }
        let old_hit = lookup_hit(store, &old_root, &path)?;
        let new_hit = lookup_hit(store, &new_root, &path)?;
        let real = ws.real(&path);
        let drop = match mode {
            SyncMode::Reset => old_hit != Hit::None || new_hit != Hit::None,
            SyncMode::Keep => match new_hit {
                Hit::Entry(low)
                    if !low.kind.is_dir()
                        && fs::symlink_metadata(&real)
                            .ok()
                            .is_some_and(|m| {
                                same_blob_content(store, &real, &m, low.kind, &low.oid, low.size).unwrap_or(false)
                            }) =>
                {
                    true
                }
                _ if redo || new_hit == old_hit => false,
                _ => {
                    conflicts.push(String::from_utf8_lossy(&path).into_owned());
                    false
                }
            },
        };
        if drop {
            if let (Hit::Entry(low), Ok(meta)) = (new_hit, fs::symlink_metadata(&real)) {
                if !low.kind.is_dir()
                    && same_blob_content(store, &real, &meta, low.kind, &low.oid, low.size).unwrap_or(false)
                {
                    let at = (meta.mtime().max(0) as u64) * 1_000_000_000 + meta.mtime_nsec() as u64;
                    unchanged_times.push((natural(&path), at));
                }
            }
            dropped.push((path, matches!(new_hit, Hit::Entry(low) if !low.kind.is_dir())));
        } else {
            kept += 1;
        }
    }

    let gone: HashSet<&[u8]> = dropped.iter().map(|(p, _)| &p[..]).collect();
    let (mut restored, mut deleted) = (Vec::new(), 0usize);
    for path in view.whites() {
        let new_hit = lookup_hit(store, &new_root, &path)?;
        let old_hit = lookup_hit(store, &old_root, &path)?;
        let keep = match mode {
            SyncMode::Reset => false,
            SyncMode::Keep if !matches!(new_hit, Hit::Entry(_)) || gone.contains(&path[..]) => false,
            SyncMode::Keep if redo || new_hit == old_hit => true,
            SyncMode::Keep => {
                conflicts.push(String::from_utf8_lossy(&path).into_owned());
                true
            }
        };
        if keep {
            deleted += 1;
        } else {
            restored.push(path);
        }
    }
    if !conflicts.is_empty() {
        conflicts.sort();
        return Ok(SyncOutcome::Conflicts(conflicts));
    }

    let pending = ws.dir.join("pending.json");
    write_whole(
        &pending,
        serde_json::json!({ "base": to_commit.to_hex(), "root": new_root.to_hex(), "mode": mode.name() })
            .to_string()
            .as_bytes(),
    )?;

    let moved_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos() as u64);

    // Drop upper files that now belong to the commit and prune emptied upper dirs.
    let mut emptied: BTreeMap<usize, HashSet<Vec<u8>>> = BTreeMap::new();
    let depth = |dir: &[u8]| dir.iter().filter(|&&b| b == b'/').count() + 1;
    for (path, _) in &dropped {
        let _ = fs::remove_file(ws.real(path));
        view.remove_upper(path);
        let dir = split(path).0;
        if !dir.is_empty() {
            emptied.entry(depth(dir)).or_default().insert(dir.to_vec());
        }
    }
    let mut pruned = Vec::new();
    while let Some((_, level)) = emptied.pop_last() {
        for dir in level {
            if view.has_dir(&dir) && view.upper_is_empty(&dir) {
                if ws.remove_dir(&dir).is_ok() {
                    view.remove_upper(&dir);
                    let above = split(&dir).0;
                    if !above.is_empty() {
                        emptied.entry(depth(above)).or_default().insert(above.to_vec());
                    }
                    pruned.push(dir);
                }
            }
        }
    }

    if mode == SyncMode::Reset {
        view.clear_whites();
    } else {
        for p in &restored {
            view.remove_white(p);
        }
    }
    ws.rewrite_whites(&view)?;

    let mut changes = InvalChanges::default();
    let mut touched_files = Vec::new();
    diff_trees_inval(store, &old_root, &new_root, &mut Vec::new(), &mut changes, &mut touched_files)?;
    for (p, still) in &dropped {
        touched_files.push(natural(p));
        if *still {
            changes.content(p);
        } else {
            changes.name(p, false);
        }
    }
    for p in &restored {
        touched_files.push(natural(p));
        changes.name(p, false);
    }
    for dir in &pruned {
        match lookup_hit(store, &new_root, dir)? {
            Hit::Entry(low) if low.kind.is_dir() => changes.content(dir),
            _ => changes.name(dir, false),
        }
    }

    let mut time_updates: Vec<(u64, u64)> = touched_files.into_iter().map(|k| (k, moved_at)).collect();
    time_updates.extend(unchanged_times);
    ws.retime(&time_updates)?;

    view.base = to_commit;
    view.root = new_root;
    view.generation += 1;
    ws.save(&view)?;
    let _ = fs::remove_file(&pending);

    shared.files.close_slot(ws.slot);
    let held = started.elapsed();
    drop(view);
    drop(gate);
    let told = tell_kernel(shared, ws, &changes);
    Ok(SyncOutcome::Done(SyncReport {
        dropped: dropped.len(),
        kept,
        deleted,
        told,
        held,
    }))
}
