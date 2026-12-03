//! Pure in-process 3-way tree & line-level blob merge, unified diff, and commit DAG queries.
//!
//! Zero working trees, zero `git` subprocess spawns, O(changed subtrees) cost even on 125k-file repos.

use crate::oid::Oid;
use crate::store::{git_tree_cmp, EntryKind, ObjectStore, Tree, TreeEntry};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io;

#[derive(Clone, Debug, Serialize)]
pub struct MergeConflict {
    pub path: String,
    pub reason: String,
    pub base: Option<Oid>,
    pub ours: Option<Oid>,
    pub theirs: Option<Oid>,
}

#[derive(Clone, Debug)]
pub struct TreeMergeResult {
    pub tree_oid: Oid,
    pub conflicts: Vec<MergeConflict>,
}

#[derive(Clone, Debug, Serialize)]
pub struct TreeDiffEntry {
    pub path: String,
    /// `"A"`, `"M"`, `"D"`
    pub status: String,
    pub old_oid: Option<Oid>,
    pub new_oid: Option<Oid>,
    pub old_mode: Option<u32>,
    pub new_mode: Option<u32>,
}

/// Computes diff entries between two trees (`old_root` -> `new_root`), skipping identical subtrees in O(1).
pub fn diff_trees(
    store: &ObjectStore,
    old_root: Option<&Oid>,
    new_root: Option<&Oid>,
) -> io::Result<Vec<TreeDiffEntry>> {
    let mut out = Vec::new();
    diff_trees_rec(store, old_root, new_root, b"", &mut out)?;
    Ok(out)
}

fn diff_trees_rec(
    store: &ObjectStore,
    old_oid: Option<&Oid>,
    new_oid: Option<&Oid>,
    prefix: &[u8],
    out: &mut Vec<TreeDiffEntry>,
) -> io::Result<()> {
    if old_oid == new_oid {
        return Ok(());
    }
    let old_entries: Vec<TreeEntry> = match old_oid {
        Some(o) => store.tree(o)?.entries.clone(),
        None => Vec::new(),
    };
    let new_entries: Vec<TreeEntry> = match new_oid {
        Some(n) => store.tree(n)?.entries.clone(),
        None => Vec::new(),
    };
    let (mut i, mut j) = (0, 0);
    while i < old_entries.len() || j < new_entries.len() {
        let cmp = match (old_entries.get(i), new_entries.get(j)) {
            (Some(a), Some(b)) => git_tree_cmp(&a.name, a.kind == EntryKind::Dir, &b.name, b.kind == EntryKind::Dir),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => break,
        };
        match cmp {
            std::cmp::Ordering::Equal => {
                let a = &old_entries[i];
                let b = &new_entries[j];
                if a.oid != b.oid || a.kind != b.kind {
                    let p = join_path(prefix, &a.name);
                    if a.kind == EntryKind::Dir && b.kind == EntryKind::Dir {
                        diff_trees_rec(store, Some(&a.oid), Some(&b.oid), &p, out)?;
                    } else if a.kind == EntryKind::Dir {
                        diff_trees_rec(store, Some(&a.oid), None, &p, out)?;
                        out.push(TreeDiffEntry {
                            path: String::from_utf8_lossy(&p).into_owned(),
                            status: "A".into(),
                            old_oid: None,
                            new_oid: Some(b.oid),
                            old_mode: None,
                            new_mode: Some(b.kind.git_mode()),
                        });
                    } else if b.kind == EntryKind::Dir {
                        out.push(TreeDiffEntry {
                            path: String::from_utf8_lossy(&p).into_owned(),
                            status: "D".into(),
                            old_oid: Some(a.oid),
                            new_oid: None,
                            old_mode: Some(a.kind.git_mode()),
                            new_mode: None,
                        });
                        diff_trees_rec(store, None, Some(&b.oid), &p, out)?;
                    } else {
                        out.push(TreeDiffEntry {
                            path: String::from_utf8_lossy(&p).into_owned(),
                            status: "M".into(),
                            old_oid: Some(a.oid),
                            new_oid: Some(b.oid),
                            old_mode: Some(a.kind.git_mode()),
                            new_mode: Some(b.kind.git_mode()),
                        });
                    }
                }
                i += 1;
                j += 1;
            }
            std::cmp::Ordering::Less => {
                let a = &old_entries[i];
                let p = join_path(prefix, &a.name);
                if a.kind == EntryKind::Dir {
                    diff_trees_rec(store, Some(&a.oid), None, &p, out)?;
                } else {
                    out.push(TreeDiffEntry {
                        path: String::from_utf8_lossy(&p).into_owned(),
                        status: "D".into(),
                        old_oid: Some(a.oid),
                        new_oid: None,
                        old_mode: Some(a.kind.git_mode()),
                        new_mode: None,
                    });
                }
                i += 1;
            }
            std::cmp::Ordering::Greater => {
                let b = &new_entries[j];
                let p = join_path(prefix, &b.name);
                if b.kind == EntryKind::Dir {
                    diff_trees_rec(store, None, Some(&b.oid), &p, out)?;
                } else {
                    out.push(TreeDiffEntry {
                        path: String::from_utf8_lossy(&p).into_owned(),
                        status: "A".into(),
                        old_oid: None,
                        new_oid: Some(b.oid),
                        old_mode: None,
                        new_mode: Some(b.kind.git_mode()),
                    });
                }
                j += 1;
            }
        }
    }
    Ok(())
}

fn join_path(prefix: &[u8], name: &[u8]) -> Vec<u8> {
    let mut p = Vec::with_capacity(prefix.len() + 1 + name.len());
    if !prefix.is_empty() {
        p.extend_from_slice(prefix);
        p.push(b'/');
    }
    p.extend_from_slice(name);
    p
}

/// Pure in-process 3-way tree merge: skips unchanged subtrees in O(1) by comparing tree OIDs.
pub fn merge_trees(
    store: &ObjectStore,
    base: Option<Oid>,
    ours: Option<Oid>,
    theirs: Option<Oid>,
) -> io::Result<TreeMergeResult> {
    let mut conflicts = Vec::new();
    let merged = merge_trees_rec(store, base, ours, theirs, b"", &mut conflicts)?;
    let tree_oid = match merged {
        Some(oid) => oid,
        None => store.empty_tree_oid()?,
    };
    Ok(TreeMergeResult { tree_oid, conflicts })
}

fn merge_trees_rec(
    store: &ObjectStore,
    base: Option<Oid>,
    ours: Option<Oid>,
    theirs: Option<Oid>,
    prefix: &[u8],
    conflicts: &mut Vec<MergeConflict>,
) -> io::Result<Option<Oid>> {
    // Fast O(1) subtree-sharing rules!
    if ours == theirs {
        return Ok(ours);
    }
    if ours == base {
        return Ok(theirs);
    }
    if theirs == base {
        return Ok(ours);
    }

    let load = |opt: Option<Oid>| -> io::Result<BTreeMap<Vec<u8>, TreeEntry>> {
        let mut m = BTreeMap::new();
        if let Some(oid) = opt {
            for e in &store.tree(&oid)?.entries {
                m.insert(e.name.to_vec(), e.clone());
            }
        }
        Ok(m)
    };

    let b_map = load(base)?;
    let o_map = load(ours)?;
    let t_map = load(theirs)?;

    let mut all_names: BTreeMap<Vec<u8>, ()> = BTreeMap::new();
    for k in b_map.keys().chain(o_map.keys()).chain(t_map.keys()) {
        all_names.entry(k.clone()).or_insert(());
    }

    let mut result_entries = Vec::new();
    for name in all_names.keys() {
        let b_e = b_map.get(name);
        let o_e = o_map.get(name);
        let t_e = t_map.get(name);
        let eq = |x: Option<&TreeEntry>, y: Option<&TreeEntry>| match (x, y) {
            (Some(a), Some(b)) => a.oid == b.oid && a.kind == b.kind,
            (None, None) => true,
            _ => false,
        };

        if eq(o_e, t_e) {
            if let Some(e) = o_e {
                result_entries.push(e.clone());
            }
            continue;
        }
        if eq(o_e, b_e) {
            if let Some(e) = t_e {
                result_entries.push(e.clone());
            }
            continue;
        }
        if eq(t_e, b_e) {
            if let Some(e) = o_e {
                result_entries.push(e.clone());
            }
            continue;
        }

        let path = join_path(prefix, name);
        let rel = String::from_utf8_lossy(&path).into_owned();

        // Both sides modified this entry differently.
        let b_dir = b_e.is_some_and(|e| e.kind == EntryKind::Dir);
        let o_dir = o_e.is_some_and(|e| e.kind == EntryKind::Dir);
        let t_dir = t_e.is_some_and(|e| e.kind == EntryKind::Dir);

        // If all present entries are directories, recurse into subtree!
        if (o_e.is_none() || o_dir) && (t_e.is_none() || t_dir) && (b_e.is_none() || b_dir) {
            if let Some(sub_oid) = merge_trees_rec(
                store,
                b_e.map(|e| e.oid),
                o_e.map(|e| e.oid),
                t_e.map(|e| e.oid),
                &path,
                conflicts,
            )? {
                result_entries.push(TreeEntry {
                    name: name.clone().into_boxed_slice(),
                    kind: EntryKind::Dir,
                    oid: sub_oid,
                    size: 0,
                });
            }
            continue;
        }

        // File vs file 3-way content merge.
        match (b_e, o_e, t_e) {
            (
                Some(be),
                Some(oe),
                Some(te),
            ) if !be.kind.is_dir() && !oe.kind.is_dir() && !te.kind.is_dir() => {
                let kind = if oe.kind == te.kind {
                    oe.kind
                } else if oe.kind == be.kind {
                    te.kind
                } else if te.kind == be.kind {
                    oe.kind
                } else {
                    conflicts.push(MergeConflict {
                        path: rel,
                        reason: "mode conflict".into(),
                        base: Some(be.oid),
                        ours: Some(oe.oid),
                        theirs: Some(te.oid),
                    });
                    result_entries.push(oe.clone());
                    continue;
                };
                let b_data = store.blob(&be.oid)?;
                let o_data = store.blob(&oe.oid)?;
                let t_data = store.blob(&te.oid)?;
                match merge_blobs_3way(&b_data, &o_data, &t_data) {
                    BlobMerge::Clean(merged_bytes) => {
                        let new_oid = store.write_blob(&merged_bytes)?;
                        result_entries.push(TreeEntry {
                            name: name.clone().into_boxed_slice(),
                            kind,
                            oid: new_oid,
                            size: merged_bytes.len() as u64,
                        });
                    }
                    BlobMerge::Conflict => {
                        conflicts.push(MergeConflict {
                            path: rel,
                            reason: "content conflict".into(),
                            base: Some(be.oid),
                            ours: Some(oe.oid),
                            theirs: Some(te.oid),
                        });
                        result_entries.push(oe.clone());
                    }
                }
            }
            (None, Some(oe), Some(te)) if !oe.kind.is_dir() && !te.kind.is_dir() => {
                conflicts.push(MergeConflict {
                    path: rel,
                    reason: "add/add conflict".into(),
                    base: None,
                    ours: Some(oe.oid),
                    theirs: Some(te.oid),
                });
                result_entries.push(oe.clone());
            }
            _ => {
                conflicts.push(MergeConflict {
                    path: rel,
                    reason: "modify/delete or file/directory conflict".into(),
                    base: b_e.map(|e| e.oid),
                    ours: o_e.map(|e| e.oid),
                    theirs: t_e.map(|e| e.oid),
                });
                if let Some(oe) = o_e {
                    result_entries.push(oe.clone());
                }
            }
        }
    }

    if result_entries.is_empty() {
        return Ok(None);
    }
    Ok(Some(store.write_tree(Tree::from_entries(result_entries))?))
}

enum BlobMerge {
    Clean(Vec<u8>),
    Conflict,
}

fn is_binary(data: &[u8]) -> bool {
    data.iter().take(8192).any(|&b| b == 0)
}

fn split_lines(data: &[u8]) -> Vec<&[u8]> {
    if data.is_empty() {
        return Vec::new();
    }
    let mut lines = Vec::new();
    let mut start = 0;
    for (i, &b) in data.iter().enumerate() {
        if b == b'\n' {
            lines.push(&data[start..=i]);
            start = i + 1;
        }
    }
    if start < data.len() {
        lines.push(&data[start..]);
    }
    lines
}

/// Computes minimal edit hunks `(base_start, base_end, replacement_lines)` from `a` to `b` using LCS/Myers.
#[derive(Clone, Debug)]
struct EditHunk<'a> {
    a_start: usize,
    a_end: usize,
    b_lines: Vec<&'a [u8]>,
}

/// Myers O(ND) diff returning edit ops: `(a_idx, b_idx)` pairs of matching lines.
fn diff_matches(a: &[&[u8]], b: &[&[u8]]) -> Vec<(usize, usize)> {
    // Strip common prefix and suffix first (fast path for typical edits).
    let mut prefix = 0;
    while prefix < a.len() && prefix < b.len() && a[prefix] == b[prefix] {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix < (a.len() - prefix)
        && suffix < (b.len() - prefix)
        && a[a.len() - 1 - suffix] == b[b.len() - 1 - suffix]
    {
        suffix += 1;
    }

    let mut matches = Vec::with_capacity(prefix + suffix + 16);
    for i in 0..prefix {
        matches.push((i, i));
    }

    let a_mid = &a[prefix..a.len() - suffix];
    let b_mid = &b[prefix..b.len() - suffix];
    if !a_mid.is_empty() && !b_mid.is_empty() {
        let mid_matches = myers_matches(a_mid, b_mid);
        for (ai, bi) in mid_matches {
            matches.push((prefix + ai, prefix + bi));
        }
    }

    for s in (0..suffix).rev() {
        matches.push((a.len() - 1 - s, b.len() - 1 - s));
    }
    matches
}

fn myers_matches(a: &[&[u8]], b: &[&[u8]]) -> Vec<(usize, usize)> {
    let n = a.len();
    let m = b.len();
    let max_d = (n + m).min(4096);
    let offset = max_d as isize;
    let mut v = vec![0usize; 2 * max_d + 1];
    let mut trace: Vec<Vec<usize>> = Vec::new();

    'outer: for d in 0..=max_d {
        let d_i = d as isize;
        let mut k = -d_i;
        while k <= d_i {
            let idx = (k + offset) as usize;
            let mut x = if k == -d_i || (k != d_i && v[idx - 1] < v[idx + 1]) {
                v[idx + 1]
            } else {
                v[idx - 1] + 1
            };
            let mut y = (x as isize - k) as usize;
            while x < n && y < m && a[x] == b[y] {
                x += 1;
                y += 1;
            }
            v[idx] = x;
            if x >= n && y >= m {
                trace.push(v.clone());
                break 'outer;
            }
            k += 2;
        }
        trace.push(v.clone());
    }

    if trace.is_empty() || trace.len() > max_d + 1 {
        return Vec::new();
    }
    let last_d = trace.len() - 1;
    let end_k = n as isize - m as isize;
    if end_k.abs() as usize > last_d || trace[last_d][(end_k + offset) as usize] < n {
        // Edit distance exceeded cap: fall back to empty matches (conservative conflict).
        return Vec::new();
    }

    // Backtrack.
    let mut matches = Vec::new();
    let mut x = n;
    let mut y = m;
    for d in (1..=last_d).rev() {
        let prev = &trace[d - 1];
        let k = x as isize - y as isize;
        let d_i = d as isize;
        let prev_k = if k == -d_i || (k != d_i && prev[(k - 1 + offset) as usize] < prev[(k + 1 + offset) as usize]) {
            k + 1
        } else {
            k - 1
        };
        let prev_x = prev[(prev_k + offset) as usize];
        let prev_y = (prev_x as isize - prev_k) as usize;
        while x > prev_x && y > prev_y {
            x -= 1;
            y -= 1;
            matches.push((x, y));
        }
        x = prev_x;
        y = prev_y;
    }
    while x > 0 && y > 0 {
        x -= 1;
        y -= 1;
        matches.push((x, y));
    }
    matches.reverse();
    matches
}

fn diff_hunks<'a>(base: &[&'a [u8]], other: &[&'a [u8]]) -> Vec<EditHunk<'a>> {
    let matches = diff_matches(base, other);
    let mut hunks = Vec::new();
    let (mut ba, mut bb) = (0usize, 0usize);
    for (ma, mb) in matches.into_iter().chain(std::iter::once((base.len(), other.len()))) {
        if ba < ma || bb < mb {
            hunks.push(EditHunk {
                a_start: ba,
                a_end: ma,
                b_lines: other[bb..mb].to_vec(),
            });
        }
        ba = ma + 1;
        bb = mb + 1;
    }
    hunks
}

/// Clean 3-way line-level merge (succeeds iff hunks are non-overlapping or identical).
fn merge_blobs_3way(base: &[u8], ours: &[u8], theirs: &[u8]) -> BlobMerge {
    if ours == theirs {
        return BlobMerge::Clean(ours.to_vec());
    }
    if ours == base {
        return BlobMerge::Clean(theirs.to_vec());
    }
    if theirs == base {
        return BlobMerge::Clean(ours.to_vec());
    }
    if is_binary(base) || is_binary(ours) || is_binary(theirs) {
        return BlobMerge::Conflict;
    }
    let b_lines = split_lines(base);
    let o_lines = split_lines(ours);
    let t_lines = split_lines(theirs);

    let o_hunks = diff_hunks(&b_lines, &o_lines);
    let t_hunks = diff_hunks(&b_lines, &t_lines);

    let mut out: Vec<u8> = Vec::with_capacity(ours.len().max(theirs.len()) + 64);
    let mut pos = 0usize;
    let (mut oi, mut ti) = (0usize, 0usize);

    while oi < o_hunks.len() || ti < t_hunks.len() {
        let next = match (o_hunks.get(oi), t_hunks.get(ti)) {
            (Some(o), Some(t)) => {
                // Check overlap (including touching pure insertions at the same base offset).
                let overlap = if o.a_start == o.a_end && t.a_start == t.a_end {
                    o.a_start == t.a_start
                } else {
                    o.a_start < t.a_end && t.a_start < o.a_end
                        || (o.a_start == o.a_end && o.a_start >= t.a_start && o.a_start <= t.a_end)
                        || (t.a_start == t.a_end && t.a_start >= o.a_start && t.a_start <= o.a_end)
                };
                if overlap {
                    if o.a_start == t.a_start && o.a_end == t.a_end && o.b_lines == t.b_lines {
                        // Both sides made the exact same edit.
                        for line in &b_lines[pos..o.a_start] {
                            out.extend_from_slice(line);
                        }
                        for line in &o.b_lines {
                            out.extend_from_slice(line);
                        }
                        pos = o.a_end;
                        oi += 1;
                        ti += 1;
                        continue;
                    }
                    return BlobMerge::Conflict;
                }
                if o.a_start < t.a_start {
                    0
                } else {
                    1
                }
            }
            (Some(_), None) => 0,
            (None, Some(_)) => 1,
            (None, None) => break,
        };
        let h = if next == 0 {
            oi += 1;
            &o_hunks[oi - 1]
        } else {
            ti += 1;
            &t_hunks[ti - 1]
        };
        for line in &b_lines[pos..h.a_start] {
            out.extend_from_slice(line);
        }
        for line in &h.b_lines {
            out.extend_from_slice(line);
        }
        pos = h.a_end;
    }
    for line in &b_lines[pos..] {
        out.extend_from_slice(line);
    }
    BlobMerge::Clean(out)
}

/// Renders a standard unified diff (`git diff` format) between two blobs.
pub fn unified_diff(path: &str, old_bytes: Option<&[u8]>, new_bytes: Option<&[u8]>, context: usize) -> String {
    let old_b = old_bytes.unwrap_or(b"");
    let new_b = new_bytes.unwrap_or(b"");
    let mut out = String::new();
    out.push_str(&format!("diff --git a/{path} b/{path}\n"));
    if old_bytes.is_none() {
        out.push_str("new file mode 100644\n");
    } else if new_bytes.is_none() {
        out.push_str("deleted file mode 100644\n");
    }
    if is_binary(old_b) || is_binary(new_b) {
        out.push_str(&format!("Binary files a/{path} and b/{path} differ\n"));
        return out;
    }
    let a = split_lines(old_b);
    let b = split_lines(new_b);
    let hunks = diff_hunks(&a, &b);
    if hunks.is_empty() {
        return String::new();
    }
    let old_label = if old_bytes.is_none() {
        "/dev/null".to_string()
    } else {
        format!("a/{path}")
    };
    let new_label = if new_bytes.is_none() {
        "/dev/null".to_string()
    } else {
        format!("b/{path}")
    };
    out.push_str(&format!("--- {old_label}\n+++ {new_label}\n"));

    // Group nearby edit hunks within `2 * context`.
    let mut groups: Vec<(usize, usize)> = Vec::new();
    let mut i = 0;
    while i < hunks.len() {
        let start = i;
        let mut end = i;
        while end + 1 < hunks.len() && hunks[end + 1].a_start <= hunks[end].a_end + 2 * context {
            end += 1;
        }
        groups.push((start, end));
        i = end + 1;
    }

    // Track line offset delta between a and b.
    let mut b_offset: isize = 0;
    let mut hunk_b_starts = Vec::with_capacity(hunks.len());
    for h in &hunks {
        let bs = (h.a_start as isize + b_offset) as usize;
        hunk_b_starts.push(bs);
        b_offset += h.b_lines.len() as isize - (h.a_end - h.a_start) as isize;
    }

    for (gs, ge) in groups {
        let a_ctx_start = hunks[gs].a_start.saturating_sub(context);
        let a_ctx_end = (hunks[ge].a_end + context).min(a.len());
        let b_ctx_start = hunk_b_starts[gs].saturating_sub(context);

        let mut body = String::new();
        let mut a_count = 0usize;
        let mut b_count = 0usize;
        let mut cur_a = a_ctx_start;

        for hi in gs..=ge {
            let h = &hunks[hi];
            while cur_a < h.a_start {
                body.push(' ');
                body.push_str(&String::from_utf8_lossy(a[cur_a]));
                if !a[cur_a].ends_with(b"\n") {
                    body.push('\n');
                }
                cur_a += 1;
                a_count += 1;
                b_count += 1;
            }
            for &line in &a[h.a_start..h.a_end] {
                body.push('-');
                body.push_str(&String::from_utf8_lossy(line));
                if !line.ends_with(b"\n") {
                    body.push('\n');
                }
                a_count += 1;
            }
            for &line in &h.b_lines {
                body.push('+');
                body.push_str(&String::from_utf8_lossy(line));
                if !line.ends_with(b"\n") {
                    body.push('\n');
                }
                b_count += 1;
            }
            cur_a = h.a_end;
        }
        while cur_a < a_ctx_end {
            body.push(' ');
            body.push_str(&String::from_utf8_lossy(a[cur_a]));
            if !a[cur_a].ends_with(b"\n") {
                body.push('\n');
            }
            cur_a += 1;
            a_count += 1;
            b_count += 1;
        }

        let a_disp_start = if a_count == 0 { a_ctx_start } else { a_ctx_start + 1 };
        let b_disp_start = if b_count == 0 { b_ctx_start } else { b_ctx_start + 1 };
        out.push_str(&format!(
            "@@ -{a_disp_start},{a_count} +{b_disp_start},{b_count} @@\n{body}"
        ));
    }
    out
}

/// Counts line insertions and deletions between two blobs (for `--stat` / `--numstat`).
pub fn line_stats(old_bytes: Option<&[u8]>, new_bytes: Option<&[u8]>) -> (usize, usize) {
    let old_b = old_bytes.unwrap_or(b"");
    let new_b = new_bytes.unwrap_or(b"");
    if is_binary(old_b) || is_binary(new_b) {
        return (0, 0);
    }
    let a = split_lines(old_b);
    let b = split_lines(new_b);
    let mut ins = 0;
    let mut del = 0;
    for h in diff_hunks(&a, &b) {
        del += h.a_end - h.a_start;
        ins += h.b_lines.len();
    }
    (ins, del)
}

/// Checks if `ancestor` is an ancestor of `descendant` in the commit DAG.
pub fn is_ancestor(store: &ObjectStore, ancestor: &Oid, descendant: &Oid) -> io::Result<bool> {
    if ancestor == descendant {
        return Ok(true);
    }
    let mut seen = HashSet::new();
    let mut queue = VecDeque::new();
    queue.push_back(*descendant);
    seen.insert(*descendant);
    while let Some(cur) = queue.pop_front() {
        let Ok(c) = store.read_commit(&cur) else {
            continue;
        };
        for p in c.parents {
            if &p == ancestor {
                return Ok(true);
            }
            if seen.insert(p) {
                queue.push_back(p);
            }
        }
    }
    Ok(false)
}

/// Computes the lowest common ancestor (merge-base) of `a` and `b`.
pub fn merge_base(store: &ObjectStore, a: &Oid, b: &Oid) -> io::Result<Option<Oid>> {
    if a == b {
        return Ok(Some(*a));
    }
    let mut anc_a: HashMap<Oid, usize> = HashMap::new();
    let mut q = VecDeque::new();
    q.push_back((*a, 0usize));
    anc_a.insert(*a, 0);
    while let Some((cur, d)) = q.pop_front() {
        let Ok(c) = store.read_commit(&cur) else {
            continue;
        };
        for p in c.parents {
            if !anc_a.contains_key(&p) {
                anc_a.insert(p, d + 1);
                q.push_back((p, d + 1));
            }
        }
    }
    let mut seen_b = HashSet::new();
    let mut qb = VecDeque::new();
    qb.push_back(*b);
    seen_b.insert(*b);
    while let Some(cur) = qb.pop_front() {
        if anc_a.contains_key(&cur) {
            return Ok(Some(cur));
        }
        let Ok(c) = store.read_commit(&cur) else {
            continue;
        };
        for p in c.parents {
            if seen_b.insert(p) {
                qb.push_back(p);
            }
        }
    }
    Ok(None)
}

/// Walks commits reachable from `tip`, stopping before any commit reachable from `stop` (if any).
pub fn rev_walk(
    store: &ObjectStore,
    tip: &Oid,
    stop: Option<&Oid>,
    limit: usize,
) -> io::Result<Vec<Oid>> {
    let mut excluded = HashSet::new();
    if let Some(s) = stop {
        let mut q = VecDeque::new();
        q.push_back(*s);
        excluded.insert(*s);
        while let Some(cur) = q.pop_front() {
            if let Ok(c) = store.read_commit(&cur) {
                for p in c.parents {
                    if excluded.insert(p) {
                        q.push_back(p);
                    }
                }
            }
        }
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut q = VecDeque::new();
    if !excluded.contains(tip) {
        q.push_back(*tip);
        seen.insert(*tip);
    }
    while let Some(cur) = q.pop_front() {
        out.push(cur);
        if out.len() >= limit {
            break;
        }
        if let Ok(c) = store.read_commit(&cur) {
            for p in c.parents {
                if !excluded.contains(&p) && seen.insert(p) {
                    q.push_back(p);
                }
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_non_overlapping_3way_merge_and_conflict_detection() {
        let base = b"line1\nline2\nline3\nline4\nline5\n";
        let ours = b"LINE1\nline2\nline3\nline4\nline5\n";
        let theirs = b"line1\nline2\nline3\nline4\nLINE5\n";
        match merge_blobs_3way(base, ours, theirs) {
            BlobMerge::Clean(m) => assert_eq!(m, b"LINE1\nline2\nline3\nline4\nLINE5\n"),
            BlobMerge::Conflict => panic!("expected clean merge"),
        }

        let conflict_theirs = b"OTHER1\nline2\nline3\nline4\nline5\n";
        assert!(matches!(merge_blobs_3way(base, ours, conflict_theirs), BlobMerge::Conflict));
    }

    #[test]
    fn tree_merge_skips_untouched_subtrees() {
        let tmp = std::env::temp_dir().join(format!("giv-merge-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let store = ObjectStore::open(&tmp, None).unwrap();
        let b1 = store.write_blob(b"a\nb\nc\n").unwrap();
        let b2 = store.write_blob(b"x\ny\nz\n").unwrap();
        let base_t = store
            .patch_tree(
                store.empty_tree_oid().unwrap(),
                &[
                    crate::store::TreePatch::Set { path: b"dir1/f.txt".to_vec(), kind: EntryKind::File, oid: b1, size: 6 },
                    crate::store::TreePatch::Set { path: b"dir2/g.txt".to_vec(), kind: EntryKind::File, oid: b2, size: 6 },
                ],
            )
            .unwrap();
        let b1_o = store.write_blob(b"A\nb\nc\n").unwrap();
        let b1_t = store.write_blob(b"a\nb\nC\n").unwrap();
        let ours_t = store
            .patch_tree(base_t, &[crate::store::TreePatch::Set { path: b"dir1/f.txt".to_vec(), kind: EntryKind::File, oid: b1_o, size: 6 }])
            .unwrap();
        let theirs_t = store
            .patch_tree(base_t, &[crate::store::TreePatch::Set { path: b"dir1/f.txt".to_vec(), kind: EntryKind::File, oid: b1_t, size: 6 }])
            .unwrap();

        let res = merge_trees(&store, Some(base_t), Some(ours_t), Some(theirs_t)).unwrap();
        assert!(res.conflicts.is_empty());
        let merged_e = store.lookup_path(&res.tree_oid, b"dir1/f.txt").unwrap().unwrap();
        assert_eq!(&*store.blob(&merged_e.oid).unwrap(), b"A\nb\nC\n");
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
