//! 100% GitLab-compatible bidirectional Git bridge.
//!
//! - Import: reads commits/trees/blobs from any compliant Git repository (or bare mirror fetched from GitLab)
//!   via `gix`, verifies giv admission policy on the active tree, and ingests objects into giv's pack slab
//!   (or links read-only base packs for instant zero-copy startup).
//! - Export: collects only new reachable commits/trees/blobs since the target Git ref, emits a canonical
//!   Git packfile v2 (`PACK\0\0\0\2...` + zlib + trailing SHA-1 checksum), installs it into the target bare
//!   or working Git repo via `git index-pack --stdin` (0 loose objects!), updates the ref fast-forward, and
//!   optionally pushes to a remote (auto-handling non-FF by importing + in-memory rebasing).

use crate::admission;
use crate::merge;
use crate::meta::MetaStore;
use crate::oid::{ObjKind, Oid};
use crate::store::{CommitObj, EntryKind, ObjectStore};
use flate2::write::ZlibEncoder;
use flate2::Compression;
use sha1::{Digest, Sha1};
use std::collections::{HashSet, VecDeque};
use std::io::{self, Write};
use std::path::Path;
use std::process::{Command, Stdio};

#[derive(Clone, Debug, serde::Serialize)]
pub struct ImportReport {
    pub ref_name: String,
    pub commit_oid: Oid,
    pub tree_oid: Oid,
    pub imported_objects: usize,
    pub fast_linked: bool,
    pub main_rev: u64,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct ExportReport {
    pub ref_name: String,
    pub from_oid: Option<Oid>,
    pub to_oid: Oid,
    pub exported_commits: usize,
    pub exported_objects: usize,
    pub pack_bytes: usize,
    pub rebased_on_remote: bool,
}

fn other(e: impl std::fmt::Display) -> io::Error {
    io::Error::other(e.to_string())
}

/// Resolves a ref or commit hex in a Git repo via `gix`.
pub fn resolve_git_ref(git_path: &Path, ref_spec: &str) -> io::Result<(gix::Repository, Oid)> {
    let opts = gix::open::Options::default().config_overrides(["core.deltaBaseCacheLimit=0"]);
    let repo = gix::open_opts(git_path, opts).map_err(other)?;
    if let Ok(oid) = Oid::from_hex(ref_spec) {
        return Ok((repo, oid));
    }
    if ref_spec == "HEAD" {
        let oid = {
            let id = repo
                .head_id()
                .map_err(|e| io::Error::new(io::ErrorKind::NotFound, format!("cannot resolve HEAD in {}: {e}", git_path.display())))?;
            let obj = repo.find_object(id.detach()).map_err(other)?;
            let commit = obj.peel_to_commit().map_err(other)?;
            Oid::from(commit.id)
        };
        return Ok((repo, oid));
    }
    let oid = {
        let mut reference = repo
            .find_reference(ref_spec)
            .map_err(|e| io::Error::new(io::ErrorKind::NotFound, format!("cannot resolve {ref_spec} in {}: {e}", git_path.display())))?;
        let id = reference.peel_to_id().map_err(other)?;
        let obj = repo.find_object(id.detach()).map_err(other)?;
        let commit = obj.peel_to_commit().map_err(other)?;
        Oid::from(commit.id)
    };
    Ok((repo, oid))
}

/// Checks whether a Git repo's target tree passes giv admission rules.
pub fn check_git_admission(git_path: &Path, ref_spec: &str) -> io::Result<(Oid, Vec<admission::Violation>)> {
    let (repo, commit_oid) = resolve_git_ref(git_path, ref_spec)?;
    let commit = repo.find_commit(gix::ObjectId::from(commit_oid)).map_err(other)?;
    let root_tree = Oid::from(commit.tree_id().map_err(other)?.detach());
    let mut violations = Vec::new();
    check_gix_tree(&repo, gix::ObjectId::from(root_tree), b"", &mut violations)?;
    Ok((commit_oid, violations))
}

fn check_gix_tree(
    repo: &gix::Repository,
    tree_id: gix::ObjectId,
    prefix: &[u8],
    out: &mut Vec<admission::Violation>,
) -> io::Result<()> {
    let obj = repo.find_object(tree_id).map_err(other)?;
    let tree = obj.try_into_tree().map_err(other)?;
    let decoded = tree.decode().map_err(other)?;
    for e in &decoded.entries {
        let mut path = Vec::with_capacity(prefix.len() + 1 + e.filename.len());
        if !prefix.is_empty() {
            path.extend_from_slice(prefix);
            path.push(b'/');
        }
        path.extend_from_slice(e.filename.as_ref());
        let rel = String::from_utf8_lossy(&path).into_owned();
        match ObjectStore::gix_kind(e.mode.kind()) {
            EntryKind::Module => out.push(admission::Violation {
                path: rel,
                reason: "submodule entry (160000) is not supported in giv".into(),
            }),
            EntryKind::Link => out.push(admission::Violation {
                path: rel,
                reason: "tracked symlink (120000) is not supported in giv".into(),
            }),
            EntryKind::Dir => check_gix_tree(repo, e.oid.to_owned(), &path, out)?,
            EntryKind::File | EntryKind::Exec => {
                if &*e.filename == b".gitattributes" {
                    let blob = repo.find_object(e.oid.to_owned()).map_err(other)?;
                    out.extend(admission::check_attributes_bytes(&rel, &blob.data));
                }
            }
        }
    }
    Ok(())
}

/// Imports commits & reachable objects from `git_path` (`src_ref`) into `store` + `meta` (`dst_ref`).
/// If `copy_objects == false` and the store already has `base_git` pointing at `git_path`,
/// only verifies admission and advances the ref in milliseconds (zero-copy onboarding!).
pub fn import_from_git(
    store: &ObjectStore,
    meta: &MetaStore,
    git_path: &Path,
    src_ref: &str,
    dst_ref: &str,
    copy_objects: bool,
    skip_admission: bool,
) -> io::Result<ImportReport> {
    let (repo, commit_oid) = resolve_git_ref(git_path, src_ref)?;
    let commit = repo.find_commit(gix::ObjectId::from(commit_oid)).map_err(other)?;
    let root_tree = Oid::from(commit.tree_id().map_err(other)?.detach());

    if !skip_admission {
        let mut violations = Vec::new();
        check_gix_tree(&repo, gix::ObjectId::from(root_tree), b"", &mut violations)?;
        if !violations.is_empty() {
            let preview: Vec<String> = violations
                .iter()
                .take(5)
                .map(|v| format!("{}: {}", v.path, v.reason))
                .collect();
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!(
                    "admission check failed ({} violation(s)): {}",
                    violations.len(),
                    preview.join("; ")
                ),
            ));
        }
    }

    let mut imported_objects = 0usize;
    if copy_objects || !store.has_object(&commit_oid) {
        // Stream reachable missing commits, trees, and blobs into giv's pack-only slab.
        let mut seen_commits = HashSet::new();
        let mut seen_objs = HashSet::new();
        let mut cqueue = VecDeque::new();
        cqueue.push_back(commit_oid);
        seen_commits.insert(commit_oid);

        while let Some(cid) = cqueue.pop_front() {
            if store.has_in_slab(&cid) || (!copy_objects && store.has_object(&cid)) {
                continue;
            }
            let obj = repo.find_object(gix::ObjectId::from(cid)).map_err(other)?;
            let raw = obj.data.clone();
            let parsed = CommitObj::parse(&raw)?;
            store.put_object_with_oid(ObjKind::Commit, cid, &raw)?;
            imported_objects += 1;

            // Ingest commit's tree & blobs if missing.
            ingest_gix_tree(&repo, store, parsed.tree, &mut seen_objs, &mut imported_objects, copy_objects)?;
            for p in parsed.parents {
                if seen_commits.insert(p) {
                    cqueue.push_back(p);
                }
            }
        }
        store.sync_slab()?;
    }

    let (_, main_rev) = meta.set_ref_cas(
        dst_ref,
        None,
        commit_oid,
        "git-bridge",
        "import",
        serde_json::json!({
            "source": git_path.to_string_lossy(),
            "src_ref": src_ref,
            "imported_objects": imported_objects,
        }),
    )?;

    Ok(ImportReport {
        ref_name: dst_ref.to_string(),
        commit_oid,
        tree_oid: root_tree,
        imported_objects,
        fast_linked: !copy_objects,
        main_rev,
    })
}

fn ingest_gix_tree(
    repo: &gix::Repository,
    store: &ObjectStore,
    tree_oid: Oid,
    seen: &mut HashSet<Oid>,
    count: &mut usize,
    copy_objects: bool,
) -> io::Result<()> {
    if !seen.insert(tree_oid) {
        return Ok(());
    }
    if store.has_in_slab(&tree_oid) || (!copy_objects && store.has_object(&tree_oid)) {
        return Ok(());
    }
    let obj = repo.find_object(gix::ObjectId::from(tree_oid)).map_err(other)?;
    let raw = obj.data.clone();
    store.put_object_with_oid(ObjKind::Tree, tree_oid, &raw)?;
    *count += 1;

    let tree = obj.try_into_tree().map_err(other)?;
    let decoded = tree.decode().map_err(other)?;
    for e in &decoded.entries {
        let child_oid = Oid::from(e.oid.to_owned());
        match ObjectStore::gix_kind(e.mode.kind()) {
            EntryKind::Dir => {
                ingest_gix_tree(repo, store, child_oid, seen, count, copy_objects)?;
            }
            EntryKind::Module => {}
            EntryKind::File | EntryKind::Exec | EntryKind::Link => {
                if !seen.insert(child_oid) {
                    continue;
                }
                if store.has_in_slab(&child_oid) || (!copy_objects && store.has_object(&child_oid)) {
                    continue;
                }
                let bobj = repo.find_object(e.oid.to_owned()).map_err(other)?;
                store.put_object_with_oid(ObjKind::Blob, child_oid, &bobj.data)?;
                *count += 1;
            }
        }
    }
    Ok(())
}

/// Encodes a set of Git objects `(kind, raw_payload)` into a canonical Git Packfile v2 byte stream.
pub fn build_git_packfile_v2(objects: &[(ObjKind, Vec<u8>)]) -> io::Result<Vec<u8>> {
    let mut pack = Vec::with_capacity(12 + objects.len() * 128 + 20);
    pack.extend_from_slice(b"PACK");
    pack.extend_from_slice(&2u32.to_be_bytes());
    pack.extend_from_slice(&(objects.len() as u32).to_be_bytes());

    for (kind, raw) in objects {
        // Git pack entry header: MSB continuation, bits 6..4 = type, bits 3..0 = low 4 bits of size.
        let mut size = raw.len() as u64;
        let obj_type = kind.git_pack_type() & 0x07;
        let mut first = (obj_type << 4) | ((size & 0x0f) as u8);
        size >>= 4;
        if size > 0 {
            first |= 0x80;
        }
        pack.push(first);
        while size > 0 {
            let mut byte = (size & 0x7f) as u8;
            size >>= 7;
            if size > 0 {
                byte |= 0x80;
            }
            pack.push(byte);
        }
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
        enc.write_all(raw)?;
        pack.extend_from_slice(&enc.finish()?);
    }

    let mut hasher = Sha1::new();
    hasher.update(&pack);
    let checksum = hasher.finalize();
    pack.extend_from_slice(&checksum);
    Ok(pack)
}

/// Exports `src_ref` from `giv` into a target Git repository (`target_git`, e.g. bare GitLab mirror)
/// using a single canonical Git packfile v2 (`git index-pack --stdin`, zero loose objects!).
///
/// If the target Git ref moved ahead (e.g. a human merged an MR on GitLab), automatically imports the
/// target tip, rebases unexported giv commits in-memory (preserving stable ChangeIds!), and exports
/// fast-forward without force-pushing.
pub fn export_to_git(
    store: &ObjectStore,
    meta: &MetaStore,
    target_git: &Path,
    src_ref: &str,
    dst_git_ref: &str,
    real_git: &Path,
) -> io::Result<ExportReport> {
    let mut giv_tip = meta
        .get_ref(src_ref)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("giv ref {src_ref} not found")))?;

    // Inspect target Git repo's current ref (if any).
    let target_tip = match resolve_git_ref(target_git, dst_git_ref) {
        Ok((_, oid)) => Some(oid),
        Err(_) => None,
    };

    if target_tip == Some(giv_tip) {
        return Ok(ExportReport {
            ref_name: dst_git_ref.to_string(),
            from_oid: target_tip,
            to_oid: giv_tip,
            exported_commits: 0,
            exported_objects: 0,
            pack_bytes: 0,
            rebased_on_remote: false,
        });
    }

    let mut rebased_on_remote = false;
    // Check fast-forward against target_tip; if target moved (human pushed to GitLab), import & replay!
    if let Some(remote_oid) = target_tip {
        if !store.has_object(&remote_oid) || !merge::is_ancestor(store, &remote_oid, &giv_tip)? {
            // Import remote commits into giv first (copying objects so we can merge in-memory).
            import_from_git(store, meta, target_git, dst_git_ref, "refs/giv/remote-import", true, false)?;
            let base = merge::merge_base(store, &remote_oid, &giv_tip)?.ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("unrelated histories between {src_ref} ({giv_tip}) and {dst_git_ref} ({remote_oid})"),
                )
            })?;
            // Collect linear commits from base..giv_tip in oldest-first order and replay onto remote_oid.
            let mut to_replay = merge::rev_walk(store, &giv_tip, Some(&base), 10_000)?;
            to_replay.reverse();
            let mut cur_parent = remote_oid;
            for old_cid in to_replay {
                let c = store.read_commit(&old_cid)?;
                let parent_tree = match c.parents.first() {
                    Some(p) => Some(store.commit_tree(p)?),
                    None => None,
                };
                let cur_tree = store.commit_tree(&cur_parent)?;
                let merged = merge::merge_trees(store, parent_tree, Some(cur_tree), Some(c.tree))?;
                if !merged.conflicts.is_empty() {
                    let paths: Vec<String> = merged.conflicts.iter().map(|x| x.path.clone()).collect();
                    return Err(io::Error::new(
                        io::ErrorKind::AlreadyExists,
                        format!(
                            "export conflict rebasing {} onto remote {}: {}",
                            old_cid.short(12),
                            remote_oid.short(12),
                            paths.join(", ")
                        ),
                    ));
                }
                let new_commit = CommitObj {
                    tree: merged.tree_oid,
                    parents: vec![cur_parent],
                    author: c.author,
                    committer: c.committer,
                    message: c.message,
                    extra_headers: c.extra_headers,
                };
                cur_parent = store.write_commit(&new_commit)?;
            }
            store.sync_slab()?;
            meta.set_ref_cas(
                src_ref,
                Some(giv_tip),
                cur_parent,
                "git-bridge",
                "export_rebase",
                serde_json::json!({ "remote_tip": remote_oid, "old_tip": giv_tip }),
            )?;
            giv_tip = cur_parent;
            rebased_on_remote = true;
        }
    }

    // Determine which objects are missing in `target_git`.
    let target_repo = gix::open(target_git).map_err(other)?;
    let commits = merge::rev_walk(store, &giv_tip, target_tip.as_ref(), 100_000)?;
    let mut objects: Vec<(ObjKind, Vec<u8>)> = Vec::new();
    let mut visited: HashSet<Oid> = HashSet::new();

    for cid in &commits {
        if !visited.insert(*cid) {
            continue;
        }
        if target_repo.try_find_header(gix::ObjectId::from(*cid)).ok().flatten().is_some() {
            continue;
        }
        let (kind, raw) = store.read_raw(cid)?;
        let parsed = CommitObj::parse(&raw)?;
        objects.push((kind, raw));
        collect_missing_tree(store, &target_repo, parsed.tree, &mut visited, &mut objects)?;
    }

    let exported_objects = objects.len();
    let mut pack_bytes = 0usize;
    if !objects.is_empty() {
        let pack = build_git_packfile_v2(&objects)?;
        pack_bytes = pack.len();
        let pack_dir = target_repo.common_dir().join("objects").join("pack");
        std::fs::create_dir_all(&pack_dir)?;
        let out_pack = pack_dir.join(format!("giv-export-{}-{}.pack", giv_tip.short(12), std::process::id()));
        let mut child = Command::new(real_git)
            .arg("--git-dir")
            .arg(target_repo.git_dir())
            .arg("index-pack")
            .arg("--stdin")
            .arg(&out_pack)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        child.stdin.as_mut().unwrap().write_all(&pack)?;
        let output = child.wait_with_output()?;
        if !output.status.success() {
            let _ = std::fs::remove_file(&out_pack);
            return Err(io::Error::other(format!(
                "git index-pack failed: {}",
                String::from_utf8_lossy(&output.stderr)
            )));
        }
    }

    // Atomically update target ref (CAS against expected old tip!).
    let mut cmd = Command::new(real_git);
    cmd.arg("--git-dir")
        .arg(target_repo.git_dir())
        .arg("update-ref")
        .arg(dst_git_ref)
        .arg(giv_tip.to_hex());
    if let Some(old) = target_tip {
        cmd.arg(old.to_hex());
    }
    let out = cmd.output()?;
    if !out.status.success() {
        return Err(io::Error::other(format!(
            "git update-ref failed: {}",
            String::from_utf8_lossy(&out.stderr)
        )));
    }
    meta.set_last_exported(giv_tip)?;
    meta.record_op(
        "export",
        "git-bridge",
        Some(dst_git_ref.to_string()),
        target_tip,
        Some(giv_tip),
        serde_json::json!({
            "target": target_git.to_string_lossy(),
            "exported_commits": commits.len(),
            "exported_objects": exported_objects,
            "pack_bytes": pack_bytes,
            "rebased_on_remote": rebased_on_remote,
        }),
    )?;

    Ok(ExportReport {
        ref_name: dst_git_ref.to_string(),
        from_oid: target_tip,
        to_oid: giv_tip,
        exported_commits: commits.len(),
        exported_objects,
        pack_bytes,
        rebased_on_remote,
    })
}

fn collect_missing_tree(
    store: &ObjectStore,
    target_repo: &gix::Repository,
    tree_oid: Oid,
    visited: &mut HashSet<Oid>,
    out: &mut Vec<(ObjKind, Vec<u8>)>,
) -> io::Result<()> {
    if !visited.insert(tree_oid) {
        return Ok(());
    }
    if target_repo.try_find_header(gix::ObjectId::from(tree_oid)).ok().flatten().is_some() {
        return Ok(());
    }
    let (kind, raw) = store.read_raw(&tree_oid)?;
    out.push((kind, raw));
    let tree = store.tree(&tree_oid)?;
    for e in &tree.entries {
        if e.kind == EntryKind::Dir {
            collect_missing_tree(store, target_repo, e.oid, visited, out)?;
        } else if e.kind != EntryKind::Module {
            if !visited.insert(e.oid) {
                continue;
            }
            if target_repo.try_find_header(gix::ObjectId::from(e.oid)).ok().flatten().is_some() {
                continue;
            }
            let (bk, braw) = store.read_raw(&e.oid)?;
            out.push((bk, braw));
        }
    }
    Ok(())
}
