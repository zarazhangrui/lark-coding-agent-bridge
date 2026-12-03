//! Repository admission policy verifier.
//!
//! Enforces the settled giv repository contract on the active tree (not history):
//! - No submodule entries (`160000`)
//! - No tracked symlinks (`120000`) — untracked/ignored symlinks in workspaces are tolerated
//! - No byte-transforming `.gitattributes` rules (`filter=`, `eol=crlf`, `ident`, `working-tree-encoding=`)

use crate::oid::Oid;
use crate::store::{EntryKind, ObjectStore};
use serde::Serialize;
use std::io;

#[derive(Clone, Debug, Serialize)]
pub struct Violation {
    pub path: String,
    pub reason: String,
}

/// Checks `.gitattributes` bytes for byte-altering attributes that break 1:1 raw blob parity.
pub fn check_attributes_bytes(rel_path: &str, data: &[u8]) -> Vec<Violation> {
    let mut out = Vec::new();
    let text = String::from_utf8_lossy(data);
    for (idx, raw) in text.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        for tok in line.split_whitespace().skip(1) {
            let lower = tok.to_ascii_lowercase();
            let bad = lower.starts_with("filter=")
                || lower == "ident"
                || lower == "eol=crlf"
                || lower.starts_with("working-tree-encoding=");
            if bad {
                out.push(Violation {
                    path: format!("{rel_path}:{}", idx + 1),
                    reason: format!("byte-transforming .gitattributes rule `{tok}` is not allowed"),
                });
            }
        }
    }
    out
}

/// Verifies an entire tree stored in `ObjectStore` against giv admission rules.
#[allow(dead_code)]
pub fn verify_tree(store: &ObjectStore, root_tree: &Oid) -> io::Result<Vec<Violation>> {
    let mut violations = Vec::new();
    walk_tree(store, root_tree, b"", &mut violations)?;
    Ok(violations)
}

fn walk_tree(
    store: &ObjectStore,
    tree_oid: &Oid,
    prefix: &[u8],
    out: &mut Vec<Violation>,
) -> io::Result<()> {
    let tree = store.tree(tree_oid)?;
    for entry in &tree.entries {
        let mut path = Vec::with_capacity(prefix.len() + 1 + entry.name.len());
        if !prefix.is_empty() {
            path.extend_from_slice(prefix);
            path.push(b'/');
        }
        path.extend_from_slice(&entry.name);
        let rel = String::from_utf8_lossy(&path).into_owned();
        match entry.kind {
            EntryKind::Module => {
                out.push(Violation {
                    path: rel,
                    reason: "submodule entry (160000) is not supported in giv".into(),
                });
            }
            EntryKind::Link => {
                out.push(Violation {
                    path: rel,
                    reason: "tracked symlink (120000) is not supported in giv".into(),
                });
            }
            EntryKind::Dir => {
                walk_tree(store, &entry.oid, &path, out)?;
            }
            EntryKind::File | EntryKind::Exec => {
                if entry.name.as_ref() == b".gitattributes" {
                    let bytes = store.blob(&entry.oid)?;
                    out.extend(check_attributes_bytes(&rel, &bytes));
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_lfs_and_crlf_allows_merge_driver() {
        let ok = check_attributes_bytes(".gitattributes", b"*.json merge=regen\n*.c text\n");
        assert!(ok.is_empty());
        let bad = check_attributes_bytes(
            ".gitattributes",
            b"*.parquet filter=lfs diff=lfs merge=lfs\n*.bat eol=crlf\n",
        );
        assert_eq!(bad.len(), 2);
    }
}
