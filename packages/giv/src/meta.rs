//! Repository metadata: refs, monotonic main revision counter, stable ChangeIds, immutable
//! Delta Snapshots, Operation Log (audit/undo), and content-addressed Observation/Test Cache.
//!
//! All mutations are appended to crash-safe JSONL logs under `<repo>/meta/` and kept indexed in memory.

use crate::oid::{make_id, Oid};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RepoConfig {
    pub format_version: u32,
    pub default_ref: String,
    pub base_git_dir: Option<String>,
    pub git_remote: Option<String>,
    pub last_exported_oid: Option<Oid>,
}

impl Default for RepoConfig {
    fn default() -> Self {
        RepoConfig {
            format_version: 1,
            default_ref: "refs/heads/main".into(),
            base_git_dir: None,
            git_remote: None,
            last_exported_oid: None,
        }
    }
}

/// A single delta entry in an immutable workspace snapshot.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum SnapshotDelta {
    Set {
        path: String,
        executable: bool,
        oid: Oid,
        size: u64,
    },
    Delete {
        path: String,
    },
}

/// CitC-style immutable snapshot: globally readable by any local or remote worker/verifier.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Snapshot {
    pub id: String,
    pub base_commit: Oid,
    pub base_tree: Oid,
    /// Computed full Git tree OID (materialized lazily or eagerly on commit/merge).
    pub tree_oid: Option<Oid>,
    pub changes: Vec<SnapshotDelta>,
    pub workspace: String,
    pub label: Option<String>,
    pub created_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ChangeRevision {
    pub rev: u32,
    pub base_commit: Oid,
    pub commit_oid: Oid,
    pub tree_oid: Oid,
    pub snapshot_id: Option<String>,
    pub changed_paths: Vec<String>,
    pub message: String,
    pub author: String,
    pub created_at: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeStatus {
    Open,
    Landed,
    Abandoned,
}

/// Piper CL / Jujutsu-style stable Change object whose ID survives rebases & landing replays.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Change {
    pub id: String,
    pub status: ChangeStatus,
    pub workspace: Option<String>,
    pub landed_oid: Option<Oid>,
    pub landed_rev: Option<u64>,
    pub revisions: Vec<ChangeRevision>,
}

impl Change {
    pub fn latest(&self) -> Option<&ChangeRevision> {
        self.revisions.last()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OpRecord {
    pub op_id: u64,
    pub ts: i64,
    pub kind: String,
    pub actor: String,
    pub ref_name: Option<String>,
    pub before_oid: Option<Oid>,
    pub after_oid: Option<Oid>,
    pub main_rev: u64,
    pub details: serde_json::Value,
}

/// Content-addressed verification/observation record (TAP / Discovery Loop style).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Observation {
    pub id: String,
    pub tree_oid: Oid,
    pub snapshot_id: Option<String>,
    pub change_id: Option<String>,
    pub target: String,
    pub status: String,
    pub duration_ms: u64,
    pub recorded_at: i64,
    pub meta: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum MetaEvent {
    SetRef { name: String, oid: Oid, main_rev: Option<u64> },
    DeleteRef { name: String },
    PutSnapshot { snapshot: Snapshot },
    SetSnapshotTree { id: String, tree_oid: Oid },
    UpsertChange { change: Change },
    RecordObs { obs: Observation },
    SetExported { oid: Oid },
}

#[derive(Default)]
struct State {
    config: RepoConfig,
    refs: BTreeMap<String, Oid>,
    main_rev: u64,
    rev_to_oid: BTreeMap<u64, Oid>,
    snapshots: HashMap<String, Snapshot>,
    changes: BTreeMap<String, Change>,
    ops: Vec<OpRecord>,
    /// Keyed by `(tree_oid, target)` -> latest observations.
    obs_by_tree: HashMap<Oid, Vec<Observation>>,
}

pub struct MetaStore {
    repo_dir: PathBuf,
    meta_dir: PathBuf,
    state: RwLock<State>,
}

fn append_jsonl<T: Serialize>(path: &Path, value: &T) -> io::Result<()> {
    let mut line = serde_json::to_string(value).map_err(io::Error::other)?;
    line.push('\n');
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    file.write_all(line.as_bytes())?;
    file.sync_data()?;
    Ok(())
}

fn write_atomic_json<T: Serialize>(path: &Path, value: &T) -> io::Result<()> {
    let data = serde_json::to_vec_pretty(value).map_err(io::Error::other)?;
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    {
        let mut f = OpenOptions::new().create(true).write(true).truncate(true).open(&tmp)?;
        f.write_all(&data)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

impl MetaStore {
    pub fn init(repo_dir: &Path, config: RepoConfig) -> io::Result<MetaStore> {
        let meta_dir = repo_dir.join("meta");
        fs::create_dir_all(&meta_dir)?;
        write_atomic_json(&repo_dir.join("config.json"), &config)?;
        MetaStore::open(repo_dir)
    }

    pub fn open(repo_dir: &Path) -> io::Result<MetaStore> {
        let meta_dir = repo_dir.join("meta");
        fs::create_dir_all(&meta_dir)?;
        let cfg_path = repo_dir.join("config.json");
        let config: RepoConfig = if cfg_path.exists() {
            serde_json::from_slice(&fs::read(&cfg_path)?).map_err(io::Error::other)?
        } else {
            RepoConfig::default()
        };

        let mut st = State {
            config,
            ..Default::default()
        };

        let events_path = meta_dir.join("events.jsonl");
        if events_path.exists() {
            let file = fs::File::open(&events_path)?;
            for line in BufReader::new(file).lines() {
                let line = line?;
                if line.trim().is_empty() {
                    continue;
                }
                let Ok(ev) = serde_json::from_str::<MetaEvent>(&line) else {
                    log::warn!("ignoring torn tail line in meta/events.jsonl");
                    break;
                };
                apply_event(&mut st, ev);
            }
        }

        let ops_path = meta_dir.join("ops.jsonl");
        if ops_path.exists() {
            let file = fs::File::open(&ops_path)?;
            for line in BufReader::new(file).lines() {
                let line = line?;
                if line.trim().is_empty() {
                    continue;
                }
                if let Ok(op) = serde_json::from_str::<OpRecord>(&line) {
                    st.ops.push(op);
                }
            }
        }

        Ok(MetaStore {
            repo_dir: repo_dir.to_path_buf(),
            meta_dir,
            state: RwLock::new(st),
        })
    }

    pub fn config(&self) -> RepoConfig {
        self.state.read().unwrap().config.clone()
    }

    pub fn get_ref(&self, name: &str) -> Option<Oid> {
        self.state.read().unwrap().refs.get(name).copied()
    }

    pub fn default_ref(&self) -> String {
        self.state.read().unwrap().config.default_ref.clone()
    }

    pub fn main_oid(&self) -> Option<Oid> {
        let st = self.state.read().unwrap();
        st.refs.get(&st.config.default_ref).copied()
    }

    pub fn main_rev(&self) -> u64 {
        self.state.read().unwrap().main_rev
    }

    pub fn list_refs(&self) -> BTreeMap<String, Oid> {
        self.state.read().unwrap().refs.clone()
    }

    /// Resolves `@<rev>`, ref name, `main`, `change_id`, or `snapshot_id`.
    pub fn resolve_named(&self, spec: &str) -> Option<Oid> {
        let st = self.state.read().unwrap();
        if let Some(num) = spec.strip_prefix('@').and_then(|s| s.parse::<u64>().ok()) {
            return st.rev_to_oid.get(&num).copied();
        }
        if let Some(oid) = st.refs.get(spec) {
            return Some(*oid);
        }
        let full_head = format!("refs/heads/{spec}");
        if let Some(oid) = st.refs.get(&full_head) {
            return Some(*oid);
        }
        if let Some(ch) = st.changes.get(spec) {
            return ch.landed_oid.or_else(|| ch.latest().map(|r| r.commit_oid));
        }
        None
    }

    pub fn set_ref_cas(
        &self,
        name: &str,
        expected: Option<Oid>,
        new_oid: Oid,
        actor: &str,
        kind: &str,
        details: serde_json::Value,
    ) -> io::Result<(u64, u64)> {
        let mut st = self.state.write().unwrap();
        let current = st.refs.get(name).copied();
        if let Some(exp) = expected {
            if current != Some(exp) {
                return Err(io::Error::new(
                    io::ErrorKind::AlreadyExists,
                    format!("ref {name} CAS mismatch: expected {exp}, actual {current:?}"),
                ));
            }
        }
        let is_default = name == st.config.default_ref;
        let next_rev = if is_default {
            st.main_rev + 1
        } else {
            st.main_rev
        };
        let ev = MetaEvent::SetRef {
            name: name.to_string(),
            oid: new_oid,
            main_rev: if is_default { Some(next_rev) } else { None },
        };
        append_jsonl(&self.meta_dir.join("events.jsonl"), &ev)?;
        apply_event(&mut st, ev);

        let op_id = st.ops.last().map_or(1, |o| o.op_id + 1);
        let op = OpRecord {
            op_id,
            ts: now_unix(),
            kind: kind.to_string(),
            actor: actor.to_string(),
            ref_name: Some(name.to_string()),
            before_oid: current,
            after_oid: Some(new_oid),
            main_rev: st.main_rev,
            details,
        };
        append_jsonl(&self.meta_dir.join("ops.jsonl"), &op)?;
        st.ops.push(op);
        Ok((op_id, st.main_rev))
    }

    pub fn record_op(
        &self,
        kind: &str,
        actor: &str,
        ref_name: Option<String>,
        before_oid: Option<Oid>,
        after_oid: Option<Oid>,
        details: serde_json::Value,
    ) -> io::Result<u64> {
        let mut st = self.state.write().unwrap();
        let op_id = st.ops.last().map_or(1, |o| o.op_id + 1);
        let op = OpRecord {
            op_id,
            ts: now_unix(),
            kind: kind.to_string(),
            actor: actor.to_string(),
            ref_name,
            before_oid,
            after_oid,
            main_rev: st.main_rev,
            details,
        };
        append_jsonl(&self.meta_dir.join("ops.jsonl"), &op)?;
        st.ops.push(op);
        Ok(op_id)
    }

    pub fn put_snapshot(&self, mut snap: Snapshot) -> io::Result<Snapshot> {
        if snap.id.is_empty() {
            let mut seeds: Vec<Vec<u8>> = vec![
                snap.base_commit.as_bytes().to_vec(),
                snap.workspace.as_bytes().to_vec(),
                snap.created_at.to_le_bytes().to_vec(),
            ];
            for ch in &snap.changes {
                seeds.push(serde_json::to_vec(ch).unwrap_or_default());
            }
            let refs: Vec<&[u8]> = seeds.iter().map(Vec::as_slice).collect();
            snap.id = make_id("snap", &refs);
        }
        let mut st = self.state.write().unwrap();
        let ev = MetaEvent::PutSnapshot { snapshot: snap.clone() };
        append_jsonl(&self.meta_dir.join("events.jsonl"), &ev)?;
        apply_event(&mut st, ev);
        Ok(snap)
    }

    pub fn set_snapshot_tree(&self, id: &str, tree_oid: Oid) -> io::Result<()> {
        let mut st = self.state.write().unwrap();
        let ev = MetaEvent::SetSnapshotTree {
            id: id.to_string(),
            tree_oid,
        };
        append_jsonl(&self.meta_dir.join("events.jsonl"), &ev)?;
        apply_event(&mut st, ev);
        Ok(())
    }

    pub fn get_snapshot(&self, id: &str) -> Option<Snapshot> {
        self.state.read().unwrap().snapshots.get(id).cloned()
    }

    pub fn list_snapshots(&self) -> Vec<Snapshot> {
        let mut v: Vec<Snapshot> = self.state.read().unwrap().snapshots.values().cloned().collect();
        v.sort_by_key(|s| std::cmp::Reverse(s.created_at));
        v
    }

    pub fn upsert_change(&self, change: Change) -> io::Result<Change> {
        let mut st = self.state.write().unwrap();
        let ev = MetaEvent::UpsertChange {
            change: change.clone(),
        };
        append_jsonl(&self.meta_dir.join("events.jsonl"), &ev)?;
        apply_event(&mut st, ev);
        Ok(change)
    }

    pub fn get_change(&self, id: &str) -> Option<Change> {
        self.state.read().unwrap().changes.get(id).cloned()
    }

    pub fn list_changes(&self, status: Option<ChangeStatus>) -> Vec<Change> {
        self.state
            .read()
            .unwrap()
            .changes
            .values()
            .filter(|c| status.is_none_or(|s| c.status == s))
            .cloned()
            .collect()
    }

    pub fn record_observation(&self, obs: Observation) -> io::Result<Observation> {
        let mut st = self.state.write().unwrap();
        let ev = MetaEvent::RecordObs { obs: obs.clone() };
        append_jsonl(&self.meta_dir.join("events.jsonl"), &ev)?;
        apply_event(&mut st, ev);
        Ok(obs)
    }

    pub fn query_observations(&self, tree_oid: &Oid, target: Option<&str>) -> Vec<Observation> {
        self.state
            .read()
            .unwrap()
            .obs_by_tree
            .get(tree_oid)
            .map(|list| {
                list.iter()
                    .filter(|o| target.is_none_or(|t| o.target == t))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn set_last_exported(&self, oid: Oid) -> io::Result<()> {
        let mut st = self.state.write().unwrap();
        let ev = MetaEvent::SetExported { oid };
        append_jsonl(&self.meta_dir.join("events.jsonl"), &ev)?;
        apply_event(&mut st, ev);
        write_atomic_json(&self.repo_dir.join("config.json"), &st.config)?;
        Ok(())
    }

    pub fn op_log(&self, limit: usize) -> Vec<OpRecord> {
        let st = self.state.read().unwrap();
        st.ops.iter().rev().take(limit).cloned().collect()
    }

    pub fn undo_op(&self, op_id: Option<u64>, actor: &str) -> io::Result<OpRecord> {
        let target = {
            let st = self.state.read().unwrap();
            match op_id {
                Some(id) => st.ops.iter().find(|o| o.op_id == id).cloned(),
                None => st
                    .ops
                    .iter()
                    .rev()
                    .find(|o| o.ref_name.is_some() && o.before_oid.is_some())
                    .cloned(),
            }
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no undoable ref operation found"))?
        };
        let ref_name = target
            .ref_name
            .as_deref()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "operation did not move a ref"))?;
        let before = target
            .before_oid
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "operation had no previous oid"))?;
        self.set_ref_cas(
            ref_name,
            None,
            before,
            actor,
            "undo",
            serde_json::json!({ "undone_op_id": target.op_id }),
        )?;
        Ok(target)
    }

    pub fn counts(&self) -> (usize, usize, usize, usize) {
        let st = self.state.read().unwrap();
        (st.refs.len(), st.changes.len(), st.snapshots.len(), st.ops.len())
    }
}

fn apply_event(st: &mut State, ev: MetaEvent) {
    match ev {
        MetaEvent::SetRef { name, oid, main_rev } => {
            st.refs.insert(name, oid);
            if let Some(rev) = main_rev {
                st.main_rev = st.main_rev.max(rev);
                st.rev_to_oid.insert(rev, oid);
            }
        }
        MetaEvent::DeleteRef { name } => {
            st.refs.remove(&name);
        }
        MetaEvent::PutSnapshot { snapshot } => {
            st.snapshots.insert(snapshot.id.clone(), snapshot);
        }
        MetaEvent::SetSnapshotTree { id, tree_oid } => {
            if let Some(s) = st.snapshots.get_mut(&id) {
                s.tree_oid = Some(tree_oid);
            }
        }
        MetaEvent::UpsertChange { change } => {
            st.changes.insert(change.id.clone(), change);
        }
        MetaEvent::RecordObs { obs } => {
            st.obs_by_tree.entry(obs.tree_oid).or_default().push(obs);
        }
        MetaEvent::SetExported { oid } => {
            st.config.last_exported_oid = Some(oid);
        }
    }
}
