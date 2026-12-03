//! CitC-style thin workspace state: base commit/tree + local upper overlay + whiteout log.
//!
//! No `.git` directory, no Git index, no `index.lock`. Every workspace exposes a virtual
//! hidden `.giv-ws` marker (served on direct lookup, omitted from readdir) so `giv` and the
//! `git` shim automatically discover the daemon socket and workspace name.

use crate::admission;
use crate::ignore::IgnoreRules;
use crate::meta::{now_unix, MetaStore, Snapshot, SnapshotDelta};
use crate::oid::Oid;
use crate::store::{EntryKind, ObjectStore, Tree, TreePatch};
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::{CString, OsStr};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

/// Fixed timestamp for unchanged committed files (2020-01-01 00:00:00 UTC).
pub const FILE_TIME: u64 = 1_577_836_800;
pub const FILE_NANOS: u64 = FILE_TIME * 1_000_000_000;

/// Node number layout: workspace slot in high 20 bits, path hash key in low 44 bits.
pub const HASH_BITS: u32 = 44;
const HASH_MASK: u64 = (1 << HASH_BITS) - 1;

/// Hidden temporary prefix inside `upper/` (same-dir atomic renames avoid cross-dir kernel locks).
pub const HIDDEN: &[u8] = b".giv-tmp-";
/// Virtual read-only workspace discovery marker (lookup-only, omitted from readdir).
pub const MARKER_NAME: &[u8] = b".giv-ws";

pub fn natural(path: &[u8]) -> u64 {
    if path.is_empty() {
        return 0;
    }
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for &byte in path {
        hash = (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3);
    }
    ((hash ^ (hash >> HASH_BITS)) & HASH_MASK).max(1)
}

pub fn join(dir: &[u8], name: &[u8]) -> Vec<u8> {
    let mut path = Vec::with_capacity(dir.len() + 1 + name.len());
    if !dir.is_empty() {
        path.extend_from_slice(dir);
        path.push(b'/');
    }
    path.extend_from_slice(name);
    path
}

pub fn split(path: &[u8]) -> (&[u8], &[u8]) {
    match path.iter().rposition(|&b| b == b'/') {
        Some(at) => (&path[..at], &path[at + 1..]),
        None => (&[], path),
    }
}

pub fn within(path: &[u8], dir: &[u8]) -> bool {
    path.len() >= dir.len()
        && path.starts_with(dir)
        && (path.len() == dir.len() || dir.is_empty() || path[dir.len()] == b'/')
}

pub fn orphan_beside(real: &Path, id: u64) -> PathBuf {
    real.with_file_name(format!(".giv-tmp-orphan-{id:x}"))
}

pub fn make_dir(path: &Path, all: bool) -> io::Result<()> {
    let r = if all {
        fs::create_dir_all(path)
    } else {
        fs::create_dir(path)
    };
    match r {
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        other => other,
    }
}

pub fn write_whole(path: &Path, data: &[u8]) -> io::Result<()> {
    let tmp = path.with_file_name(format!(
        ".giv-tmp-w-{}-{}",
        std::process::id(),
        TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    {
        let mut f = OpenOptions::new().create(true).write(true).truncate(true).open(&tmp)?;
        f.write_all(data)?;
        f.sync_data()?;
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Low {
    pub kind: EntryKind,
    pub oid: Oid,
    pub size: u64,
}

#[derive(Clone, Copy, Debug)]
pub enum Found {
    GivMarker,
    Lower(Low),
    Upper { dir: bool, under: Option<Low> },
}

impl Found {
    pub fn is_dir(&self) -> bool {
        match self {
            Found::GivMarker => false,
            Found::Lower(low) => low.kind.is_dir(),
            Found::Upper { dir, .. } => *dir,
        }
    }
}

pub enum Listing {
    Tree(Arc<Tree>, HashSet<Box<[u8]>>),
    Merged(Vec<(Box<[u8]>, Found)>),
}

impl Listing {
    #[allow(dead_code)]
    pub fn len(&self) -> usize {
        match self {
            Listing::Tree(t, _) => t.entries.len(),
            Listing::Merged(v) => v.len(),
        }
    }

    pub fn get(&self, index: usize) -> Option<(&[u8], Found)> {
        match self {
            Listing::Tree(tree, hidden) => {
                let entry = tree.entries.get(index)?;
                if hidden.contains(&entry.name) {
                    return None;
                }
                Some((
                    &entry.name,
                    Found::Lower(Low {
                        kind: entry.kind,
                        oid: entry.oid,
                        size: entry.size,
                    }),
                ))
            }
            Listing::Merged(items) => items.get(index).map(|(n, f)| (&n[..], *f)),
        }
    }

    pub fn is_empty(&self) -> bool {
        (0..self.len()).all(|i| self.get(i).is_none())
    }
}

type Names = BTreeMap<Box<[u8]>, bool>;

pub struct View {
    pub base: Oid,
    pub root: Oid,
    pub generation: u64,
    upper: HashMap<Box<[u8]>, Names>,
    white: HashMap<Box<[u8]>, HashSet<Box<[u8]>>>,
}

impl View {
    pub fn new(base: Oid, root: Oid, generation: u64) -> View {
        let mut upper = HashMap::new();
        upper.insert(Box::default(), BTreeMap::new());
        View {
            base,
            root,
            generation,
            upper,
            white: HashMap::new(),
        }
    }

    pub fn find(&self, store: &ObjectStore, path: &[u8]) -> io::Result<Option<Found>> {
        if path.is_empty() {
            return Ok(Some(Found::Upper {
                dir: true,
                under: Some(Low {
                    kind: EntryKind::Dir,
                    oid: self.root,
                    size: 0,
                }),
            }));
        }
        if path == MARKER_NAME {
            return Ok(Some(Found::GivMarker));
        }
        let (mut low, mut up, mut start) = (Some(store.tree(&self.root)?), true, 0);
        loop {
            let end = path[start..]
                .iter()
                .position(|&b| b == b'/')
                .map_or(path.len(), |i| start + i);
            let (dir, name) = (&path[..start.saturating_sub(1)], &path[start..end]);
            let deleted = self.white.get(dir).is_some_and(|names| names.contains(name));
            let under = match (&low, deleted) {
                (Some(tree), false) => tree.get(name).map(|e| Low {
                    kind: e.kind,
                    oid: e.oid,
                    size: e.size,
                }),
                _ => None,
            };
            let above = if up {
                self.upper.get(dir).and_then(|names| names.get(name)).copied()
            } else {
                None
            };
            let last = end == path.len();
            match (above, under) {
                (Some(is_dir), _) => {
                    if last {
                        return Ok(Some(Found::Upper { dir: is_dir, under }));
                    }
                    if !is_dir {
                        return Ok(None);
                    }
                    low = match under {
                        Some(Low {
                            kind: EntryKind::Dir,
                            oid,
                            ..
                        }) => Some(store.tree(&oid)?),
                        _ => None,
                    };
                }
                (None, Some(entry)) => {
                    if last {
                        return Ok(Some(Found::Lower(entry)));
                    }
                    if entry.kind != EntryKind::Dir {
                        return Ok(None);
                    }
                    low = Some(store.tree(&entry.oid)?);
                    up = false;
                }
                (None, None) => return Ok(None),
            }
            start = end + 1;
        }
    }

    pub fn list(&self, store: &ObjectStore, path: &[u8], found: &Found) -> io::Result<Option<Listing>> {
        let deleted = self.white.get(path);
        match found {
            Found::Lower(Low {
                kind: EntryKind::Dir,
                oid,
                ..
            }) => Ok(Some(Listing::Tree(
                store.tree(oid)?,
                deleted.cloned().unwrap_or_default(),
            ))),
            Found::Lower(Low {
                kind: EntryKind::Module,
                ..
            }) => Ok(Some(Listing::Merged(Vec::new()))),
            Found::Upper { dir: true, under } => {
                let above = self.upper.get(path);
                let mut items = Vec::new();
                if let Some(Low {
                    kind: EntryKind::Dir,
                    oid,
                    ..
                }) = under
                {
                    let tree = store.tree(oid)?;
                    for entry in &tree.entries {
                        if deleted.is_some_and(|names| names.contains(&entry.name))
                            || above.is_some_and(|names| names.contains_key(&entry.name))
                        {
                            continue;
                        }
                        items.push((
                            entry.name.clone(),
                            Found::Lower(Low {
                                kind: entry.kind,
                                oid: entry.oid,
                                size: entry.size,
                            }),
                        ));
                    }
                }
                for (name, &dir) in above.into_iter().flatten() {
                    items.push((name.clone(), Found::Upper { dir, under: None }));
                }
                Ok(Some(Listing::Merged(items)))
            }
            _ => Ok(None),
        }
    }

    pub fn has_dir(&self, path: &[u8]) -> bool {
        self.upper.contains_key(path)
    }

    pub fn add_upper(&mut self, path: &[u8], dir: bool) {
        let (parent, name) = split(path);
        self.upper.entry(parent.into()).or_default().insert(name.into(), dir);
        if dir {
            self.upper.entry(path.into()).or_default();
        }
    }

    pub fn remove_upper(&mut self, path: &[u8]) {
        let (parent, name) = split(path);
        if let Some(names) = self.upper.get_mut(parent) {
            names.remove(name);
        }
        self.upper.remove(path);
    }

    pub fn add_white(&mut self, path: &[u8]) -> bool {
        let (parent, name) = split(path);
        self.white.entry(parent.into()).or_default().insert(name.into())
    }

    pub fn remove_white(&mut self, path: &[u8]) {
        let (parent, name) = split(path);
        if let Some(names) = self.white.get_mut(parent) {
            names.remove(name);
            if names.is_empty() {
                self.white.remove(parent);
            }
        }
    }

    pub fn clear_whites(&mut self) {
        self.white.clear();
    }

    pub fn rename_tree(&mut self, from: &[u8], to: &[u8]) {
        let (parent, name) = split(from);
        if let Some(names) = self.upper.get_mut(parent) {
            names.remove(name);
        }
        let moved: Vec<Box<[u8]>> = self.upper.keys().filter(|dir| within(dir, from)).cloned().collect();
        for dir in moved {
            let names = self.upper.remove(&dir).unwrap_or_default();
            let mut path = to.to_vec();
            path.extend_from_slice(&dir[from.len()..]);
            self.upper.insert(path.into(), names);
        }
        self.add_upper(to, true);
        self.white.retain(|dir, _| !within(dir, from));
    }

    pub fn uppers(&self) -> Vec<(Vec<u8>, bool)> {
        let mut paths = Vec::new();
        for (dir, names) in &self.upper {
            for (name, &is_dir) in names {
                paths.push((join(dir, name), is_dir));
            }
        }
        paths
    }

    pub fn upper_is_empty(&self, dir: &[u8]) -> bool {
        self.upper.get(dir).is_none_or(BTreeMap::is_empty)
    }

    pub fn whites(&self) -> Vec<Vec<u8>> {
        let mut paths = Vec::new();
        for (dir, names) in &self.white {
            for name in names {
                paths.push(join(dir, name));
            }
        }
        paths
    }

    pub fn counts(&self) -> (usize, usize, usize) {
        let entries: usize = self.upper.values().map(BTreeMap::len).sum();
        let dirs = self.upper.len().saturating_sub(1);
        (
            entries.saturating_sub(dirs),
            dirs,
            self.white.values().map(HashSet::len).sum(),
        )
    }
}

#[derive(Clone, Debug)]
pub enum Orphan {
    Blob(Low),
    File(Arc<PathBuf>),
    Gone,
}

const SHARDS: u64 = 64;
type Shard = HashMap<u64, (Box<[u8]>, u32)>;

/// Global deduplicated path-key table shared across all mounted workspaces.
pub struct Paths {
    shards: Vec<Mutex<Shard>>,
}

impl Default for Paths {
    fn default() -> Paths {
        Paths {
            shards: (0..SHARDS).map(|_| Mutex::new(HashMap::new())).collect(),
        }
    }
}

impl Paths {
    fn shard(&self, key: u64) -> std::sync::MutexGuard<'_, Shard> {
        self.shards[(key % SHARDS) as usize].lock().unwrap()
    }

    fn key(&self, path: &[u8], taken: impl Fn(u64) -> bool, hold: Option<&dyn Fn(u64) -> bool>) -> Option<u64> {
        let mut key = natural(path);
        let mut shard = self.shard(key);
        loop {
            match shard.get_mut(&key) {
                Some((kept, holders)) if **kept == *path && !taken(key) => {
                    if hold.is_some_and(|held| !held(key)) {
                        *holders += 1;
                    }
                    return Some(key);
                }
                Some(_) => {
                    key = if key + SHARDS > HASH_MASK {
                        key % SHARDS + SHARDS
                    } else {
                        key + SHARDS
                    };
                }
                None => {
                    hold?;
                    shard.insert(key, (path.into(), 1));
                    return Some(key);
                }
            }
        }
    }

    fn release(&self, key: u64) {
        let mut shard = self.shard(key);
        if let Some((_, holders)) = shard.get_mut(&key) {
            *holders = holders.saturating_sub(1);
            if *holders == 0 {
                shard.remove(&key);
            }
        }
    }

    fn path(&self, key: u64) -> Option<Vec<u8>> {
        self.shard(key).get(&key).map(|(p, _)| p.to_vec())
    }

    #[allow(dead_code)]
    pub fn len(&self) -> usize {
        self.shards.iter().map(|s| s.lock().unwrap().len()).sum()
    }
}

struct Node {
    refs: u64,
    orphan: Option<Orphan>,
}

pub struct Nodes {
    slot: u64,
    paths: Arc<Paths>,
    nodes: HashMap<u64, Node>,
    renamed: HashMap<u64, Vec<u8>>,
    by_path: HashMap<Vec<u8>, u64>,
}

impl Nodes {
    pub fn new(slot: u64, paths: Arc<Paths>) -> Nodes {
        let mut nodes = HashMap::new();
        nodes.insert(
            slot << HASH_BITS,
            Node {
                refs: 1,
                orphan: None,
            },
        );
        Nodes {
            slot,
            paths,
            nodes,
            renamed: HashMap::new(),
            by_path: HashMap::new(),
        }
    }

    pub fn root_id(&self) -> u64 {
        self.slot << HASH_BITS
    }

    pub fn enter(&mut self, path: &[u8]) -> u64 {
        if path.is_empty() {
            let root = self.root_id();
            if let Some(n) = self.nodes.get_mut(&root) {
                n.refs += 1;
            }
            return root;
        }
        if let Some(&id) = self.by_path.get(path) {
            if let Some(n) = self.nodes.get_mut(&id) {
                n.refs += 1;
                return id;
            }
        }
        let slot_prefix = self.slot << HASH_BITS;
        let nodes = &self.nodes;
        let renamed = &self.renamed;
        let taken = |key: u64| {
            let id = slot_prefix | key;
            nodes.get(&id).is_some_and(|n| n.orphan.is_some()) || renamed.contains_key(&id)
        };
        let held = |key: u64| nodes.contains_key(&(slot_prefix | key));
        let key = self.paths.key(path, taken, Some(&held)).unwrap();
        let id = slot_prefix | key;
        self.nodes
            .entry(id)
            .and_modify(|n| n.refs += 1)
            .or_insert(Node { refs: 1, orphan: None });
        id
    }

    pub fn peek(&self, path: &[u8]) -> Option<u64> {
        if path.is_empty() {
            return Some(self.root_id());
        }
        if let Some(&id) = self.by_path.get(path) {
            return Some(id);
        }
        let slot_prefix = self.slot << HASH_BITS;
        let key = self.paths.key(
            path,
            |k| {
                let id = slot_prefix | k;
                self.nodes.get(&id).is_some_and(|n| n.orphan.is_some()) || self.renamed.contains_key(&id)
            },
            None,
        )?;
        let id = slot_prefix | key;
        self.nodes.get(&id).filter(|n| n.orphan.is_none()).map(|_| id)
    }

    pub fn at(&self, id: u64) -> Option<(Vec<u8>, Option<Orphan>)> {
        let node = self.nodes.get(&id)?;
        if id == self.root_id() {
            return Some((Vec::new(), node.orphan.clone()));
        }
        if let Some(p) = self.renamed.get(&id) {
            return Some((p.clone(), node.orphan.clone()));
        }
        let p = self.paths.path(id & HASH_MASK)?;
        Some((p, node.orphan.clone()))
    }

    pub fn set_orphan(&mut self, id: u64, orphan: Orphan) {
        if let Some(n) = self.nodes.get_mut(&id) {
            n.orphan = Some(orphan);
        }
    }

    pub fn orphan(&mut self, path: &[u8], orphan: Orphan) {
        if let Some(id) = self.peek(path) {
            if let Some(n) = self.nodes.get_mut(&id) {
                n.orphan = Some(orphan);
            }
            if self.renamed.remove(&id).is_some() {
                self.by_path.remove(path);
            }
        }
    }

    pub fn rename(&mut self, from: &[u8], to: &[u8]) {
        if let Some(id) = self.peek(from) {
            self.by_path.remove(from);
            self.renamed.insert(id, to.to_vec());
            self.by_path.insert(to.to_vec(), id);
        }
    }

    pub fn rename_tree(&mut self, from: &[u8], to: &[u8]) {
        let ids: Vec<(u64, Vec<u8>)> = self
            .nodes
            .keys()
            .filter_map(|&id| {
                let (p, orph) = self.at(id)?;
                if orph.is_none() && within(&p, from) {
                    Some((id, p))
                } else {
                    None
                }
            })
            .collect();
        for (id, old_path) in ids {
            let mut new_path = to.to_vec();
            new_path.extend_from_slice(&old_path[from.len()..]);
            self.by_path.remove(&old_path);
            self.renamed.insert(id, new_path.clone());
            self.by_path.insert(new_path, id);
        }
    }

    pub fn select(&self, pred: impl Fn(&[u8]) -> bool) -> Vec<(u64, Vec<u8>)> {
        self.nodes
            .keys()
            .filter_map(|&id| {
                let (p, orph) = self.at(id)?;
                if orph.is_none() && pred(&p) {
                    Some((id, p))
                } else {
                    None
                }
            })
            .collect()
    }

    pub fn forget(&mut self, id: u64, count: u64) -> Option<Option<Orphan>> {
        if id == self.root_id() {
            return None;
        }
        let remove = match self.nodes.get_mut(&id) {
            Some(node) => {
                node.refs = node.refs.saturating_sub(count);
                node.refs == 0
            }
            None => return None,
        };
        if !remove {
            return None;
        }
        let node = self.nodes.remove(&id)?;
        if let Some(old) = self.renamed.remove(&id) {
            self.by_path.remove(&old);
        }
        self.paths.release(id & HASH_MASK);
        Some(node.orphan)
    }

    #[allow(dead_code)]
    pub fn len(&self) -> usize {
        self.nodes.len()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WorkspaceMeta {
    pub name: String,
    pub base: Oid,
    pub root: Oid,
    pub generation: u64,
    pub readonly: bool,
    pub change_id: Option<String>,
    pub snapshot_id: Option<String>,
    pub target_ref: Option<String>,
}

pub struct Workspace {
    pub name: String,
    pub slot: u64,
    pub dir: PathBuf,
    pub upper_dir: PathBuf,
    pub readonly: bool,
    pub marker_bytes: Vec<u8>,
    pub view: RwLock<View>,
    pub nodes: Mutex<Nodes>,
    pub times: RwLock<HashMap<u64, u64>>,
    pub change_id: RwLock<Option<String>>,
    pub snapshot_id: RwLock<Option<String>>,
    pub target_ref: RwLock<Option<String>>,
    pub gate: RwLock<()>,
    pub copy: Mutex<()>,
    pub gone: AtomicBool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum StatusKind {
    Modified,
    Added,
    Deleted,
    Untracked,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StatusEntry {
    pub path: String,
    pub kind: StatusKind,
    pub executable: bool,
}

impl Workspace {
    pub fn create(
        name: String,
        slot: u64,
        dir: PathBuf,
        base: Oid,
        root: Oid,
        readonly: bool,
        change_id: Option<String>,
        snapshot_id: Option<String>,
        target_ref: Option<String>,
        marker_bytes: Vec<u8>,
        paths: Arc<Paths>,
    ) -> io::Result<Workspace> {
        let upper_dir = dir.join("upper");
        if !readonly {
            make_dir(&upper_dir, true)?;
        }
        let ws = Workspace {
            name,
            slot,
            dir,
            upper_dir,
            readonly,
            marker_bytes,
            view: RwLock::new(View::new(base, root, 1)),
            nodes: Mutex::new(Nodes::new(slot, paths)),
            times: RwLock::new(HashMap::new()),
            change_id: RwLock::new(change_id),
            snapshot_id: RwLock::new(snapshot_id),
            target_ref: RwLock::new(target_ref),
            gate: RwLock::new(()),
            copy: Mutex::new(()),
            gone: AtomicBool::new(false),
        };
        if !readonly {
            ws.save(&ws.view.read().unwrap())?;
        }
        Ok(ws)
    }

    pub fn open(
        dir: PathBuf,
        slot: u64,
        marker_fn: impl Fn(&str, bool) -> Vec<u8>,
        paths: Arc<Paths>,
    ) -> io::Result<(Workspace, Option<serde_json::Value>)> {
        let meta: WorkspaceMeta = serde_json::from_slice(&fs::read(dir.join("meta.json"))?).map_err(io::Error::other)?;
        let upper_dir = dir.join("upper");
        make_dir(&upper_dir, true)?;
        let mut view = View::new(meta.base, meta.root, meta.generation);

        // Scan upper tree on disk to rebuild in-memory upper index (cleanup leftover temp files).
        fn scan_upper(base: &Path, rel: &[u8], view: &mut View) -> io::Result<()> {
            let cur = if rel.is_empty() {
                base.to_path_buf()
            } else {
                base.join(OsStr::from_bytes(rel))
            };
            for entry in fs::read_dir(&cur)? {
                let entry = entry?;
                let name = entry.file_name();
                let nb = name.as_bytes();
                if nb.starts_with(HIDDEN) {
                    let _ = fs::remove_file(entry.path());
                    continue;
                }
                let child = join(rel, nb);
                let is_dir = entry.file_type()?.is_dir();
                view.add_upper(&child, is_dir);
                if is_dir {
                    scan_upper(base, &child, view)?;
                }
            }
            Ok(())
        }
        scan_upper(&upper_dir, b"", &mut view)?;

        // Load whiteout log.
        let white_path = dir.join("white.log");
        if white_path.exists() {
            let raw = fs::read(&white_path)?;
            for line in raw.split(|&b| b == b'\n') {
                if !line.is_empty() {
                    view.add_white(line);
                }
            }
        }

        // Load times log.
        let mut times = HashMap::new();
        let times_path = dir.join("times.log");
        if times_path.exists() {
            if let Ok(text) = fs::read_to_string(&times_path) {
                for line in text.lines() {
                    if let Some((k, v)) = line.split_once(' ') {
                        if let (Ok(key), Ok(ts)) = (u64::from_str_radix(k, 16), v.parse::<u64>()) {
                            times.insert(key, ts);
                        }
                    }
                }
            }
        }

        let pending = dir
            .join("pending.json")
            .exists()
            .then(|| fs::read(dir.join("pending.json")).ok())
            .flatten()
            .and_then(|b| serde_json::from_slice(&b).ok());

        let marker_bytes = marker_fn(&meta.name, meta.readonly);
        let ws = Workspace {
            name: meta.name,
            slot,
            dir,
            upper_dir,
            readonly: meta.readonly,
            marker_bytes,
            view: RwLock::new(view),
            nodes: Mutex::new(Nodes::new(slot, paths)),
            times: RwLock::new(times),
            change_id: RwLock::new(meta.change_id),
            snapshot_id: RwLock::new(meta.snapshot_id),
            target_ref: RwLock::new(meta.target_ref),
            gate: RwLock::new(()),
            copy: Mutex::new(()),
            gone: AtomicBool::new(false),
        };
        Ok((ws, pending))
    }

    pub fn root_id(&self) -> u64 {
        self.slot << HASH_BITS
    }

    pub fn real(&self, path: &[u8]) -> PathBuf {
        if path.is_empty() {
            self.upper_dir.clone()
        } else {
            self.upper_dir.join(OsStr::from_bytes(path))
        }
    }

    pub fn orphan_path(&self, id: u64) -> PathBuf {
        self.upper_dir.join(format!(".giv-tmp-orphan-{id:x}"))
    }

    pub fn modified(&self, path: &[u8]) -> u64 {
        self.times
            .read()
            .unwrap()
            .get(&natural(path))
            .copied()
            .unwrap_or(FILE_NANOS)
    }

    pub fn retime(&self, updates: &[(u64, u64)]) -> io::Result<()> {
        if updates.is_empty() || self.readonly {
            return Ok(());
        }
        {
            let mut times = self.times.write().unwrap();
            for &(k, v) in updates {
                times.insert(k, v);
            }
        }
        let mut buf = String::new();
        for &(k, v) in updates {
            buf.push_str(&format!("{k:x} {v}\n"));
        }
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.dir.join("times.log"))?;
        f.write_all(buf.as_bytes())?;
        Ok(())
    }

    pub fn save(&self, view: &View) -> io::Result<()> {
        if self.readonly {
            return Ok(());
        }
        let meta = WorkspaceMeta {
            name: self.name.clone(),
            base: view.base,
            root: view.root,
            generation: view.generation,
            readonly: self.readonly,
            change_id: self.change_id.read().unwrap().clone(),
            snapshot_id: self.snapshot_id.read().unwrap().clone(),
            target_ref: self.target_ref.read().unwrap().clone(),
        };
        let bytes = serde_json::to_vec(&meta).map_err(io::Error::other)?;
        write_whole(&self.dir.join("meta.json"), &bytes)
    }

    pub fn ensure_dirs(&self, dir: &[u8]) -> io::Result<()> {
        if dir.is_empty() {
            return Ok(());
        }
        let mut cur = Vec::new();
        let mut view = self.view.write().unwrap();
        for part in dir.split(|&b| b == b'/') {
            if !cur.is_empty() {
                cur.push(b'/');
            }
            cur.extend_from_slice(part);
            if !view.has_dir(&cur) {
                make_dir(&self.real(&cur), false)?;
                view.add_upper(&cur, true);
            }
        }
        Ok(())
    }

    pub fn delete(&self, view: &mut View, path: &[u8]) -> io::Result<()> {
        if view.add_white(path) && !self.readonly {
            let mut f = OpenOptions::new()
                .create(true)
                .append(true)
                .open(self.dir.join("white.log"))?;
            f.write_all(path)?;
            f.write_all(b"\n")?;
        }
        Ok(())
    }

    pub fn rewrite_whites(&self, view: &View) -> io::Result<()> {
        if self.readonly {
            return Ok(());
        }
        let mut buf = Vec::new();
        for p in view.whites() {
            buf.extend_from_slice(&p);
            buf.push(b'\n');
        }
        write_whole(&self.dir.join("white.log"), &buf)
    }

    pub fn remove_dir(&self, path: &[u8]) -> io::Result<()> {
        let real = self.real(path);
        // Clean any leftover hidden temp files before rmdir.
        if let Ok(rd) = fs::read_dir(&real) {
            for e in rd.flatten() {
                if e.file_name().as_bytes().starts_with(HIDDEN) {
                    let _ = fs::remove_file(e.path());
                }
            }
        }
        fs::remove_dir(&real)
    }

    pub fn materialize(
        &self,
        store: &ObjectStore,
        low: &Low,
        dest: &Path,
        writable: bool,
        mtime_nanos: u64,
    ) -> io::Result<()> {
        let blob = store.blob(&low.oid)?;
        let tmp = dest.with_file_name(format!(
            ".giv-tmp-m-{}-{}",
            std::process::id(),
            TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        if low.kind == EntryKind::Link {
            std::os::unix::fs::symlink(OsStr::from_bytes(&blob), &tmp)?;
            fs::rename(&tmp, dest)?;
            return Ok(());
        }
        let mode = match low.kind {
            EntryKind::Exec => 0o755,
            _ => {
                if writable {
                    0o644
                } else {
                    0o644
                }
            }
        };
        {
            let mut f = OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .mode(mode)
                .open(&tmp)?;
            f.write_all(&blob)?;
        }
        // Set mtime to match lower file timestamp.
        if let Ok(cpath) = CString::new(tmp.as_os_str().as_bytes()) {
            let ts = libc::timespec {
                tv_sec: (mtime_nanos / 1_000_000_000) as libc::time_t,
                tv_nsec: (mtime_nanos % 1_000_000_000) as _,
            };
            let times = [ts, ts];
            unsafe {
                libc::utimensat(libc::AT_FDCWD, cpath.as_ptr(), times.as_ptr(), libc::AT_SYMLINK_NOFOLLOW);
            }
        }
        fs::rename(&tmp, dest)?;
        Ok(())
    }

    /// Computes O(changed) workspace status directly from the in-memory overlay (`upper` + `white`).
    pub fn status(&self, store: &ObjectStore, include_ignored: bool) -> io::Result<Vec<StatusEntry>> {
        let _gate = self.gate.read().unwrap();
        let view = self.view.read().unwrap();
        if self.readonly {
            return Ok(Vec::new());
        }
        let ig = IgnoreRules::load(store, &view.root, Some(&self.upper_dir))?;
        let mut entries: BTreeMap<String, StatusEntry> = BTreeMap::new();

        // 1. Deleted paths from whiteouts (if they existed in base tree).
        for wp in view.whites() {
            let Some(base_entry) = store.lookup_path(&view.root, &wp)? else {
                continue;
            };
            if base_entry.kind == EntryKind::Dir {
                let mut sub = Vec::new();
                store.list_files(&base_entry.oid, &wp, &mut sub)?;
                for (fp, _) in sub {
                    let s = String::from_utf8_lossy(&fp).into_owned();
                    entries.insert(
                        s.clone(),
                        StatusEntry {
                            path: s,
                            kind: StatusKind::Deleted,
                            executable: false,
                        },
                    );
                }
            } else {
                let s = String::from_utf8_lossy(&wp).into_owned();
                entries.insert(
                    s.clone(),
                    StatusEntry {
                        path: s,
                        kind: StatusKind::Deleted,
                        executable: false,
                    },
                );
            }
        }

        // 2. Modified/added/untracked files in upper overlay.
        for (up_path, is_dir) in view.uppers() {
            if is_dir {
                continue;
            }
            let rel = String::from_utf8_lossy(&up_path).into_owned();
            let real = self.real(&up_path);
            let Ok(meta) = fs::symlink_metadata(&real) else {
                continue;
            };
            let base_entry = store.lookup_path(&view.root, &up_path)?;
            let tracked = base_entry.is_some();
            if !tracked && !include_ignored && ig.is_ignored(&rel, false) {
                continue;
            }
            if meta.file_type().is_symlink() {
                if !tracked && ig.is_ignored(&rel, false) {
                    continue;
                }
                entries.insert(
                    rel.clone(),
                    StatusEntry {
                        path: rel,
                        kind: if tracked {
                            StatusKind::Modified
                        } else {
                            StatusKind::Untracked
                        },
                        executable: false,
                    },
                );
                continue;
            }
            if !meta.is_file() {
                continue;
            }
            let executable = (meta.mode() & 0o100) != 0;
            if let Some(base_e) = base_entry {
                if same_blob_content(store, &real, &meta, base_e.kind, &base_e.oid, base_e.size)? {
                    // Content reverted to base -> clean.
                    entries.remove(&rel);
                    continue;
                }
                entries.insert(
                    rel.clone(),
                    StatusEntry {
                        path: rel,
                        kind: StatusKind::Modified,
                        executable,
                    },
                );
            } else {
                entries.insert(
                    rel.clone(),
                    StatusEntry {
                        path: rel,
                        kind: StatusKind::Untracked,
                        executable,
                    },
                );
            }
        }

        Ok(entries.into_values().collect())
    }

    /// Creates an immutable CitC-style `Snapshot` from the workspace's O(changed) overlay.
    /// Writes ONLY new blobs to the pack-only slab (zero loose objects) and enforces admission rules.
    pub fn snapshot(
        &self,
        store: &ObjectStore,
        meta_store: &MetaStore,
        label: Option<String>,
        compute_tree: bool,
    ) -> io::Result<Snapshot> {
        let _gate = self.gate.read().unwrap();
        let view = self.view.read().unwrap();
        let base_commit = view.base;
        let base_tree = view.root;

        if self.readonly {
            return meta_store.put_snapshot(Snapshot {
                id: String::new(),
                base_commit,
                base_tree,
                tree_oid: Some(base_tree),
                changes: Vec::new(),
                workspace: self.name.clone(),
                label,
                created_at: now_unix(),
            });
        }

        let ig = IgnoreRules::load(store, &base_tree, Some(&self.upper_dir))?;
        let mut delta_map: BTreeMap<String, SnapshotDelta> = BTreeMap::new();
        let mut patches: Vec<TreePatch> = Vec::new();

        // Collect deletions.
        for wp in view.whites() {
            let Some(base_e) = store.lookup_path(&base_tree, &wp)? else {
                continue;
            };
            if base_e.kind == EntryKind::Dir {
                let mut sub = Vec::new();
                store.list_files(&base_e.oid, &wp, &mut sub)?;
                for (fp, _) in sub {
                    let s = String::from_utf8_lossy(&fp).into_owned();
                    delta_map.insert(s.clone(), SnapshotDelta::Delete { path: s });
                }
            } else {
                let s = String::from_utf8_lossy(&wp).into_owned();
                delta_map.insert(s.clone(), SnapshotDelta::Delete { path: s });
            }
        }

        // Collect modified/added files from upper.
        for (up_path, is_dir) in view.uppers() {
            if is_dir {
                continue;
            }
            let rel = String::from_utf8_lossy(&up_path).into_owned();
            let real = self.real(&up_path);
            let Ok(meta) = fs::symlink_metadata(&real) else {
                continue;
            };
            let base_entry = store.lookup_path(&base_tree, &up_path)?;
            let tracked = base_entry.is_some();
            if !tracked && ig.is_ignored(&rel, false) {
                continue;
            }
            // Admission rule: untracked/ignored symlinks were skipped above; tracked/non-ignored symlinks are rejected!
            if meta.file_type().is_symlink() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("admission rejected: tracked symlink `{rel}` is not allowed in giv (add it to .gitignore if local-only)"),
                ));
            }
            if !meta.is_file() {
                continue;
            }
            let executable = (meta.mode() & 0o100) != 0;
            if let Some(base_e) = &base_entry {
                if same_blob_content(store, &real, &meta, base_e.kind, &base_e.oid, base_e.size)? {
                    delta_map.remove(&rel);
                    continue;
                }
            }
            let bytes = fs::read(&real)?;
            if up_path.ends_with(b"/.gitattributes") || up_path == b".gitattributes" {
                let violations = admission::check_attributes_bytes(&rel, &bytes);
                if !violations.is_empty() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        format!("admission rejected: {}: {}", violations[0].path, violations[0].reason),
                    ));
                }
            }
            let blob_oid = store.write_blob(&bytes)?;
            let size = bytes.len() as u64;
            delta_map.insert(
                rel.clone(),
                SnapshotDelta::Set {
                    path: rel,
                    executable,
                    oid: blob_oid,
                    size,
                },
            );
        }

        let changes: Vec<SnapshotDelta> = delta_map.into_values().collect();
        let tree_oid = if compute_tree {
            for d in &changes {
                match d {
                    SnapshotDelta::Set {
                        path,
                        executable,
                        oid,
                        size,
                    } => patches.push(TreePatch::Set {
                        path: path.as_bytes().to_vec(),
                        kind: if *executable { EntryKind::Exec } else { EntryKind::File },
                        oid: *oid,
                        size: *size,
                    }),
                    SnapshotDelta::Delete { path } => patches.push(TreePatch::Delete {
                        path: path.as_bytes().to_vec(),
                    }),
                }
            }
            Some(store.patch_tree(base_tree, &patches)?)
        } else {
            None
        };

        store.sync_slab()?;
        meta_store.put_snapshot(Snapshot {
            id: String::new(),
            base_commit,
            base_tree,
            tree_oid,
            changes,
            workspace: self.name.clone(),
            label,
            created_at: now_unix(),
        })
    }
}

pub fn same_blob_content(
    _store: &ObjectStore,
    real: &Path,
    meta: &fs::Metadata,
    kind: EntryKind,
    oid: &Oid,
    size: u64,
) -> io::Result<bool> {
    if !meta.is_file() || meta.len() != size {
        return Ok(false);
    }
    let exec = (meta.mode() & 0o100) != 0;
    if exec != (kind == EntryKind::Exec) {
        return Ok(false);
    }
    let mut hash = Sha1::new();
    hash.update(format!("blob {}\0", meta.len()).as_bytes());
    let mut f = File::open(real)?;
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(hash.finalize()[..] == oid.as_bytes()[..])
}

/// Materializes an immutable tree into `dest` in parallel (for remote HFAI / hermetic builds).
pub fn materialize_tree(store: &ObjectStore, root_tree: &Oid, dest: &Path, threads: usize) -> io::Result<usize> {
    fs::create_dir_all(dest)?;
    let mut files = Vec::new();
    store.list_files(root_tree, b"", &mut files)?;

    // Create all parent directories upfront to avoid parallel mkdir races.
    let mut dirs: HashSet<Vec<u8>> = HashSet::new();
    for (path, _) in &files {
        let parent = split(path).0;
        if !parent.is_empty() {
            dirs.insert(parent.to_vec());
        }
    }
    for d in &dirs {
        fs::create_dir_all(dest.join(OsStr::from_bytes(d)))?;
    }

    let workers = threads.clamp(1, 32).min(files.len().max(1));
    let chunk = files.len().div_ceil(workers).max(1);
    let results: Vec<io::Result<()>> = std::thread::scope(|scope| {
        let handles: Vec<_> = files
            .chunks(chunk)
            .map(|part| {
                scope.spawn(move || {
                    for (path, entry) in part {
                        let out = dest.join(OsStr::from_bytes(path));
                        let data = store.blob(&entry.oid)?;
                        if entry.kind == EntryKind::Link {
                            std::os::unix::fs::symlink(OsStr::from_bytes(&data), &out)?;
                        } else {
                            let mode = if entry.kind == EntryKind::Exec { 0o755 } else { 0o644 };
                            let mut f = OpenOptions::new()
                                .create(true)
                                .write(true)
                                .truncate(true)
                                .mode(mode)
                                .open(&out)?;
                            f.write_all(&data)?;
                        }
                    }
                    Ok(())
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().unwrap_or_else(|_| Err(io::Error::other("materialize worker panicked"))))
            .collect()
    });
    for r in results {
        r?;
    }
    Ok(files.len())
}
