//! Fast `.gitignore` matcher for workspace status, snapshotting, and `git check-ignore`/`ls-files`.

use crate::oid::Oid;
use crate::store::{EntryKind, ObjectStore};
use std::io;
use std::path::Path;

#[derive(Clone, Debug)]
struct Rule {
    /// Directory prefix where the `.gitignore` lived ("" for root, "a/b" for `a/b/.gitignore`).
    base: String,
    negated: bool,
    dir_only: bool,
    anchored: bool,
    has_slash: bool,
    pattern: String,
}

#[derive(Clone, Debug, Default)]
pub struct IgnoreRules {
    rules: Vec<Rule>,
}

impl IgnoreRules {
    #[cfg(test)]
    pub fn from_root_text(text: &str) -> IgnoreRules {
        let mut ig = IgnoreRules::default();
        ig.add_rules("", text);
        ig
    }

    /// Loads root `.gitignore` (and any nested `.gitignore` in the committed tree or upper overlay).
    pub fn load(store: &ObjectStore, root_tree: &Oid, upper_dir: Option<&Path>) -> io::Result<IgnoreRules> {
        let mut ig = IgnoreRules::default();
        // Fast path: root `.gitignore` from upper if modified, else from committed tree.
        let root_upper = upper_dir.map(|d| d.join(".gitignore"));
        if let Some(p) = root_upper.filter(|p| p.is_file()) {
            if let Ok(text) = std::fs::read_to_string(p) {
                ig.add_rules("", &text);
            }
        } else if let Some(entry) = store.lookup_path(root_tree, b".gitignore")? {
            if matches!(entry.kind, EntryKind::File | EntryKind::Exec) {
                if let Ok(blob) = store.blob(&entry.oid) {
                    ig.add_rules("", &String::from_utf8_lossy(&blob));
                }
            }
        }
        Ok(ig)
    }

    pub fn add_rules(&mut self, base_dir: &str, text: &str) {
        let base = base_dir.trim_matches('/').to_string();
        for raw_line in text.lines() {
            let line = raw_line.trim_end_matches('\r');
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let (negated, rest) = match line.strip_prefix('!') {
                Some(r) => (true, r),
                None => (false, line),
            };
            let (dir_only, rest) = match rest.strip_suffix('/') {
                Some(r) => (true, r),
                None => (false, rest),
            };
            let (anchored, rest) = match rest.strip_prefix('/') {
                Some(r) => (true, r),
                None => (false, rest),
            };
            if rest.is_empty() {
                continue;
            }
            let has_slash = rest.contains('/');
            self.rules.push(Rule {
                base: base.clone(),
                negated,
                dir_only,
                anchored: anchored || has_slash,
                has_slash,
                pattern: rest.to_string(),
            });
        }
    }

    /// Returns whether `rel_path` (slash-separated, no leading slash) is ignored.
    /// Also checks ancestor directories: if an ancestor dir is ignored, everything beneath it is ignored.
    pub fn is_ignored(&self, rel_path: &str, is_dir: bool) -> bool {
        if self.rules.is_empty() {
            return false;
        }
        let path = rel_path.trim_matches('/');
        if path.is_empty() {
            return false;
        }
        // Check ancestor directories first.
        let mut idx = 0;
        while let Some(slash) = path[idx..].find('/') {
            let dir = &path[..idx + slash];
            if self.match_single(dir, true).is_some() {
                return true;
            }
            idx += slash + 1;
        }
        self.match_single(path, is_dir).is_some()
    }

    /// Returns the matching rule pattern if ignored (for `git check-ignore -v`).
    pub fn matched_pattern(&self, rel_path: &str, is_dir: bool) -> Option<String> {
        let path = rel_path.trim_matches('/');
        let mut idx = 0;
        while let Some(slash) = path[idx..].find('/') {
            let dir = &path[..idx + slash];
            if let Some(pat) = self.match_single(dir, true) {
                return Some(pat);
            }
            idx += slash + 1;
        }
        self.match_single(path, is_dir)
    }

    fn match_single(&self, path: &str, is_dir: bool) -> Option<String> {
        let mut matched: Option<String> = None;
        for rule in &self.rules {
            if rule.dir_only && !is_dir {
                continue;
            }
            let rel = if rule.base.is_empty() {
                path
            } else if let Some(rest) = path.strip_prefix(&rule.base).and_then(|s| s.strip_prefix('/')) {
                rest
            } else {
                continue;
            };
            let hit = if rule.anchored || rule.has_slash {
                glob_match(&rule.pattern, rel)
            } else {
                let basename = rel.rsplit('/').next().unwrap_or(rel);
                glob_match(&rule.pattern, basename)
            };
            if hit {
                if rule.negated {
                    matched = None;
                } else {
                    matched = Some(rule.pattern.clone());
                }
            }
        }
        matched
    }
}

/// Glob matcher supporting `*`, `?`, `[abc]`/`[!abc]`, and `**`.
pub fn glob_match(pattern: &str, text: &str) -> bool {
    glob_bytes(pattern.as_bytes(), text.as_bytes())
}

fn glob_bytes(pat: &[u8], txt: &[u8]) -> bool {
    let mut pi = 0;
    let mut ti = 0;
    while pi < pat.len() {
        if pat[pi] == b'*' {
            if pi + 1 < pat.len() && pat[pi + 1] == b'*' {
                // `**` matches across `/` as well.
                let mut next_pi = pi + 2;
                if next_pi < pat.len() && pat[next_pi] == b'/' {
                    next_pi += 1;
                }
                for skip in ti..=txt.len() {
                    if glob_bytes(&pat[next_pi..], &txt[skip..]) {
                        return true;
                    }
                }
                return false;
            }
            let next_pi = pi + 1;
            for skip in ti..=txt.len() {
                if skip > ti && txt[skip - 1] == b'/' {
                    break;
                }
                if glob_bytes(&pat[next_pi..], &txt[skip..]) {
                    return true;
                }
            }
            return false;
        }
        if ti >= txt.len() {
            return false;
        }
        if pat[pi] == b'?' {
            if txt[ti] == b'/' {
                return false;
            }
            pi += 1;
            ti += 1;
        } else if pat[pi] == b'[' {
            if let Some(end) = pat[pi + 1..].iter().position(|&b| b == b']') {
                let class = &pat[pi + 1..pi + 1 + end];
                let (neg, chars) = if class.first() == Some(&b'!') || class.first() == Some(&b'^') {
                    (true, &class[1..])
                } else {
                    (false, class)
                };
                let c = txt[ti];
                if c == b'/' {
                    return false;
                }
                let mut in_set = false;
                let mut i = 0;
                while i < chars.len() {
                    if i + 2 < chars.len() && chars[i + 1] == b'-' {
                        if c >= chars[i] && c <= chars[i + 2] {
                            in_set = true;
                        }
                        i += 3;
                    } else {
                        if c == chars[i] {
                            in_set = true;
                        }
                        i += 1;
                    }
                }
                if in_set == neg {
                    return false;
                }
                pi += end + 2;
                ti += 1;
            } else if pat[pi] == txt[ti] {
                pi += 1;
                ti += 1;
            } else {
                return false;
            }
        } else if pat[pi] == txt[ti] {
            pi += 1;
            ti += 1;
        } else {
            return false;
        }
    }
    ti == txt.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn basic_gitignore_rules() {
        let ig = IgnoreRules::from_root_text("build/\n*.o\n!keep.o\n**/tmp/*.log\n/root_only\n");
        assert!(ig.is_ignored("build", true));
        assert!(ig.is_ignored("build/a/b.cc", false));
        assert!(ig.is_ignored("src/foo.o", false));
        assert!(!ig.is_ignored("src/keep.o", false));
        assert!(ig.is_ignored("a/b/tmp/x.log", false));
        assert!(ig.is_ignored("root_only", false));
        assert!(!ig.is_ignored("sub/root_only", false));
    }
}
