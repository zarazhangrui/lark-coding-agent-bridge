//! Tier-2 lightweight `git` compatibility shim.
//!
//! Placed ahead of `/usr/bin/git` on worker `PATH` (via symlink `git -> giv`):
//! 1. If cwd (or `-C <dir>`) is NOT inside a giv workspace, OR has a closer real `.git` directory
//!    (e.g. a unit test ran `git init` in a temp or subdir): immediately `execvp`s real `/usr/bin/git`.
//! 2. Inside a giv workspace: answers read-only commands (`rev-parse`, `status`, `diff`, `ls-files`,
//!    `log`, `show`, `cat-file`, `ls-tree`, `merge-base`, `rev-list`, `check-ignore`, `symbolic-ref`,
//!    `branch`, `show-ref`, read-only `config`) in milliseconds over the `givd` Unix socket.
//! 3. Blocks mutating `git` commands (`config <k> <v>`, `checkout`, `reset`, `rebase`, `commit`,
//!    `push`, `worktree`, etc.) with exit code 2 and actionable `giv` guidance.

use crate::daemon::{hex_decode, rpc_call};
use serde::Deserialize;
use serde_json::{json, Value};
use std::env;
use std::fs;
use std::io::{self, BufRead, Write};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{exit, Command};

#[derive(Clone, Debug, Deserialize)]
#[allow(dead_code)]
pub struct WorkspaceMarker {
    pub socket: String,
    pub workspace: String,
    pub repo: String,
    pub mount: String,
    pub readonly: bool,
}

/// Locates the real `/usr/bin/git` binary (skipping ourselves to prevent infinite recursion).
pub fn find_real_git() -> PathBuf {
    if let Ok(explicit) = env::var("GIV_REAL_GIT") {
        let p = PathBuf::from(explicit);
        if p.exists() {
            return p;
        }
    }
    let self_exe = env::current_exe().ok().and_then(|p| fs::canonicalize(p).ok());
    if let Ok(path_var) = env::var("PATH") {
        for dir in env::split_paths(&path_var) {
            let cand = dir.join("git");
            if !cand.is_file() {
                continue;
            }
            if let (Some(me), Ok(c_real)) = (&self_exe, fs::canonicalize(&cand)) {
                if me == &c_real {
                    continue;
                }
            }
            return cand;
        }
    }
    PathBuf::from("/usr/bin/git")
}

/// Discovers whether `start_dir` belongs to a giv workspace (returns `Some((ws_root, marker))`),
/// or hits a closer independent real `.git` directory first (returns `None` -> passthrough!).
pub fn discover_giv_workspace(start_dir: &Path) -> Option<(PathBuf, WorkspaceMarker)> {
    let mut cur = fs::canonicalize(start_dir).unwrap_or_else(|_| start_dir.to_path_buf());
    loop {
        if cur.join(".git").exists() {
            // Closer real git repo (e.g. test-created `git init` repo) -> passthrough to real git!
            return None;
        }
        let marker_path = cur.join(".giv-ws");
        if let Ok(bytes) = fs::read(&marker_path) {
            if let Ok(marker) = serde_json::from_slice::<WorkspaceMarker>(&bytes) {
                return Some((cur, marker));
            }
        }
        if !cur.pop() {
            return None;
        }
    }
}

fn passthrough_real_git(args: &[String]) -> ! {
    let real = find_real_git();
    let err = Command::new(&real).args(args).exec();
    eprintln!("giv-git-shim: failed to exec {}: {err}", real.display());
    exit(127);
}

/// Parses leading Git global flags (`-C`, `-c`, `--git-dir`, `--work-tree`, `--no-pager`, etc.)
/// and returns `(effective_cwd, subcmd_index, has_explicit_git_dir)`.
fn parse_global_flags(args: &[String]) -> (PathBuf, usize, bool) {
    let mut cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
    let mut explicit_git_dir = env::var_os("GIT_DIR").is_some();
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "-C" => {
                if let Some(dir) = args.get(i + 1) {
                    let p = Path::new(dir);
                    cwd = if p.is_absolute() { p.to_path_buf() } else { cwd.join(p) };
                    i += 2;
                    continue;
                }
                break;
            }
            "-c" | "--config-env" => {
                i += 2;
                continue;
            }
            "--git-dir" | "--work-tree" | "--namespace" | "--super-prefix" => {
                if a == "--git-dir" {
                    explicit_git_dir = true;
                }
                i += 2;
                continue;
            }
            "--no-pager" | "-p" | "--paginate" | "-P" | "--literal-pathspecs" | "--glob-pathspecs"
            | "--noglob-pathspecs" | "--icase-pathspecs" | "--no-optional-locks" | "--no-replace-objects" => {
                i += 1;
                continue;
            }
            _ if a.starts_with("--git-dir=") => {
                explicit_git_dir = true;
                i += 1;
                continue;
            }
            _ if a.starts_with("--work-tree=") || a.starts_with("-C") => {
                if let Some(dir) = a.strip_prefix("-C") {
                    if !dir.is_empty() {
                        let p = Path::new(dir);
                        cwd = if p.is_absolute() { p.to_path_buf() } else { cwd.join(p) };
                    }
                }
                i += 1;
                continue;
            }
            _ => break,
        }
    }
    (cwd, i, explicit_git_dir)
}

pub fn run_git_shim(args: &[String]) -> ! {
    if args.len() == 1 && (args[0] == "--version" || args[0] == "-v") {
        println!("git version 2.43.0 (giv-shim)");
        exit(0);
    }

    let (eff_cwd, idx, explicit_git_dir) = parse_global_flags(args);
    if explicit_git_dir {
        passthrough_real_git(args);
    }

    let Some((ws_root, marker)) = discover_giv_workspace(&eff_cwd) else {
        passthrough_real_git(args);
    };

    let sub = args.get(idx).map(String::as_str).unwrap_or("");
    let rest = if idx < args.len() { &args[idx + 1..] } else { &[] };

    // Special case: `git init` inside any subdir (e.g. test fixtures in build/ or .scratch/)
    // passes through to real git; only `git init` directly on the giv workspace root is blocked.
    if sub == "init" {
        let target_path = match rest.iter().find(|a| !a.starts_with('-')) {
            Some(t) if Path::new(t).is_absolute() => PathBuf::from(t),
            Some(t) => eff_cwd.join(t),
            None => eff_cwd.clone(),
        };
        let canon = fs::canonicalize(&target_path).unwrap_or(target_path);
        if canon != ws_root {
            passthrough_real_git(args);
        }
        block_write("init", "a giv workspace is already managed by givd; do not create a .git repo at workspace root");
    }

    let rel_prefix = fs::canonicalize(&eff_cwd)
        .ok()
        .and_then(|c| c.strip_prefix(&ws_root).ok().map(|p| p.to_string_lossy().into_owned()))
        .unwrap_or_default();

    let code = match sub {
        "rev-parse" => handle_rev_parse(&ws_root, &rel_prefix, &marker, rest),
        "status" => handle_status(&marker, &rel_prefix, rest),
        "diff" => handle_diff(&marker, &rel_prefix, rest),
        "ls-files" => handle_ls_files(&marker, &rel_prefix, rest),
        "log" => handle_log(&marker, &rel_prefix, rest),
        "show" => handle_show(&marker, rest),
        "cat-file" => handle_cat_file(&marker, rest),
        "ls-tree" => handle_ls_tree(&marker, rest),
        "merge-base" => handle_merge_base(&marker, rest),
        "rev-list" => handle_rev_list(&marker, rest),
        "check-ignore" => handle_check_ignore(&marker, &rel_prefix, rest),
        "symbolic-ref" => handle_symbolic_ref(rest),
        "branch" => handle_branch(&marker, rest),
        "show-ref" => handle_show_ref(&marker),
        "config" => handle_config(rest),
        // Mutating commands cleanly blocked with actionable giv guidance!
        "add" => block_write("add", "giv tracks edits automatically via FUSE; use `giv status`, `giv snap`, or `giv commit -m \"...\"`"),
        "commit" => block_write("commit", "use `giv commit -m \"...\"` (or harness submit_work) so changes get a stable ChangeId and 0 loose objects"),
        "checkout" | "switch" => block_write(sub, "use `giv sync <target>` or create a separate workspace/snapshot via `giv`"),
        "reset" => block_write("reset", "use `giv sync --mode reset <target>`"),
        "rebase" | "cherry-pick" | "merge" => block_write(sub, "use `giv sync` / `giv land` (in-process 3-way merge in givd)"),
        "push" | "pull" | "fetch" => block_write(sub, "GitLab sync is managed by givd (`giv import-git` / `giv export-git`); workers do not push directly"),
        "worktree" | "gc" | "prune" | "repack" | "stash" | "clean" | "update-ref" | "mv" | "rm" => {
            block_write(sub, "shared .git is isolated by givd; use normal file ops (`mv`/`rm`) and `giv` commands instead")
        }
        "" => {
            eprintln!("giv-git-shim: inside giv workspace `{}` (use `giv --help` for VCS commands)", marker.workspace);
            1
        }
        other => {
            eprintln!(
                "giv-git-shim: unsupported git subcommand `{other}` inside giv workspace `{}`. Use `giv` commands or run outside the workspace.",
                marker.workspace
            );
            2
        }
    };
    exit(code);
}

fn block_write(sub: &str, hint: &str) -> ! {
    eprintln!("giv: mutating command `git {sub}` is disabled in a giv workspace (shared .git is isolated).\n  hint: {hint}");
    exit(2);
}

fn call(marker: &WorkspaceMarker, req: Value) -> Result<Value, String> {
    rpc_call(Path::new(&marker.socket), &req).map_err(|e| e.to_string())
}

fn qualify_path(prefix: &str, p: &str) -> String {
    let p = p.trim_start_matches("./");
    if prefix.is_empty() || p == "." || p.is_empty() {
        if p == "." {
            prefix.to_string()
        } else {
            p.to_string()
        }
    } else {
        format!("{prefix}/{p}")
    }
}

fn handle_rev_parse(ws_root: &Path, rel_prefix: &str, marker: &WorkspaceMarker, args: &[String]) -> i32 {
    let mut short = false;
    let mut verify = false;
    let mut quiet = false;
    let mut abbrev_ref = false;
    let mut revs = Vec::new();
    let mut outputs = Vec::new();

    for a in args {
        match a.as_str() {
            "--short" => short = true,
            _ if a.starts_with("--short=") => short = true,
            "--verify" => verify = true,
            "-q" | "--quiet" => quiet = true,
            "--abbrev-ref" => abbrev_ref = true,
            "--show-toplevel" => outputs.push(ws_root.to_string_lossy().into_owned()),
            "--show-prefix" => outputs.push(if rel_prefix.is_empty() { String::new() } else { format!("{rel_prefix}/") }),
            "--is-inside-work-tree" => outputs.push("true".into()),
            "--is-bare-repository" => outputs.push("false".into()),
            "--git-dir" | "--absolute-git-dir" => outputs.push(ws_root.join(".giv-ws").to_string_lossy().into_owned()),
            "--git-common-dir" => outputs.push(marker.repo.clone()),
            "--path-format=absolute" | "--end-of-options" | "--" => {}
            _ if a.starts_with('-') => {}
            rev => revs.push(rev.to_string()),
        }
    }

    for rev in revs {
        if abbrev_ref && rev == "HEAD" {
            outputs.push("HEAD".into());
            continue;
        }
        match call(
            marker,
            json!({ "op": "resolve_rev", "workspace": marker.workspace, "rev": rev }),
        ) {
            Ok(v) => {
                let oid = v["oid"].as_str().unwrap_or("");
                if short && oid.len() >= 7 {
                    outputs.push(oid[..7].to_string());
                } else {
                    outputs.push(oid.to_string());
                }
            }
            Err(e) => {
                if !quiet {
                    eprintln!("fatal: ambiguous argument '{rev}': {e}");
                }
                return if verify { 1 } else { 128 };
            }
        }
    }

    for line in outputs {
        println!("{line}");
    }
    0
}

fn handle_status(marker: &WorkspaceMarker, rel_prefix: &str, args: &[String]) -> i32 {
    let mut porcelain = false;
    let mut nul = false;
    let mut include_untracked = true;
    let mut include_ignored = false;
    let mut pathspecs = Vec::new();
    let mut after_dd = false;

    for a in args {
        if after_dd {
            pathspecs.push(qualify_path(rel_prefix, a));
            continue;
        }
        match a.as_str() {
            "--" => after_dd = true,
            "--porcelain" | "--porcelain=v1" | "-s" | "--short" => porcelain = true,
            "-z" => {
                porcelain = true;
                nul = true;
            }
            "-uno" | "--untracked-files=no" => include_untracked = false,
            "-u" | "-uall" | "-unormal" | "--untracked-files" | "--untracked-files=all"
            | "--untracked-files=normal" => include_untracked = true,
            "--ignored" | "--ignored=matching" => include_ignored = true,
            _ if a.starts_with('-') => {}
            p => pathspecs.push(qualify_path(rel_prefix, p)),
        }
    }

    let resp = match call(
        marker,
        json!({ "op": "ws_status", "name": marker.workspace, "include_ignored": include_ignored }),
    ) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("fatal: {e}");
            return 128;
        }
    };

    let entries = resp["entries"].as_array().cloned().unwrap_or_default();
    let filtered: Vec<&Value> = entries
        .iter()
        .filter(|e| {
            let kind = e["kind"].as_str().unwrap_or("");
            if !include_untracked && kind == "untracked" {
                return false;
            }
            let p = e["path"].as_str().unwrap_or("");
            pathspecs.is_empty()
                || pathspecs.iter().any(|ps| {
                    let c = ps.trim_end_matches('/');
                    c.is_empty() || p == c || p.starts_with(&format!("{c}/"))
                })
        })
        .collect();

    if porcelain {
        let mut out = io::stdout().lock();
        for e in filtered {
            let code = match e["kind"].as_str().unwrap_or("") {
                "modified" => " M",
                "added" => "A ",
                "deleted" => " D",
                "untracked" => "??",
                _ => "  ",
            };
            let p = e["path"].as_str().unwrap_or("");
            if nul {
                let _ = write!(out, "{code} {p}\0");
            } else {
                let _ = writeln!(out, "{code} {p}");
            }
        }
        return 0;
    }

    let base = resp["base"].as_str().unwrap_or("");
    println!("HEAD detached at {}", &base[..base.len().min(12)]);
    if filtered.is_empty() {
        println!("nothing to commit, working tree clean");
    } else {
        for e in filtered {
            println!("\t{:10} {}", e["kind"].as_str().unwrap_or(""), e["path"].as_str().unwrap_or(""));
        }
    }
    0
}

fn handle_diff(marker: &WorkspaceMarker, rel_prefix: &str, args: &[String]) -> i32 {
    let mut mode = "patch";
    let mut nul = false;
    let mut quiet = false;
    let mut exit_code = false;
    let mut revs = Vec::new();
    let mut paths = Vec::new();
    let mut after_dd = false;

    for a in args {
        if after_dd {
            paths.push(qualify_path(rel_prefix, a));
            continue;
        }
        match a.as_str() {
            "--" => after_dd = true,
            "--name-only" => mode = "name_only",
            "--name-status" => mode = "name_status",
            "--stat" => mode = "stat",
            "--numstat" => mode = "numstat",
            "-z" => nul = true,
            "--quiet" => {
                quiet = true;
                exit_code = true;
            }
            "--exit-code" => exit_code = true,
            "--no-renames" | "--cached" | "--staged" | "--no-ext-diff" | "--color=never" | "--no-color" => {}
            _ if a.starts_with('-') => {}
            tok => {
                if let Some((a_rev, b_rev)) = tok.split_once("...") {
                    revs.push(a_rev.to_string());
                    revs.push(if b_rev.is_empty() { "HEAD".into() } else { b_rev.to_string() });
                } else if let Some((a_rev, b_rev)) = tok.split_once("..") {
                    revs.push(if a_rev.is_empty() { "HEAD".into() } else { a_rev.to_string() });
                    revs.push(if b_rev.is_empty() { "HEAD".into() } else { b_rev.to_string() });
                } else {
                    revs.push(tok.to_string());
                }
            }
        }
    }

    let mut req = json!({
        "op": "diff",
        "workspace": marker.workspace,
        "mode": mode,
        "paths": paths,
    });
    if let Some(a) = revs.first() {
        req["rev_a"] = json!(a);
    }
    if let Some(b) = revs.get(1) {
        req["rev_b"] = json!(b);
    }

    let resp = match call(marker, req) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("fatal: {e}");
            return 128;
        }
    };

    let changed = resp["changed"].as_bool().unwrap_or(false);
    if !quiet {
        let mut out = io::stdout().lock();
        if nul && (mode == "name_only" || mode == "name_status") {
            if let Some(arr) = resp["entries"].as_array() {
                for e in arr {
                    let p = e["path"].as_str().unwrap_or("");
                    if mode == "name_status" {
                        let s = e["status"].as_str().unwrap_or("M");
                        let _ = write!(out, "{s}\0{p}\0");
                    } else {
                        let _ = write!(out, "{p}\0");
                    }
                }
            }
        } else if let Some(txt) = resp["text"].as_str() {
            let _ = write!(out, "{txt}");
        }
    }
    if exit_code && changed { 1 } else { 0 }
}

fn handle_ls_files(marker: &WorkspaceMarker, rel_prefix: &str, args: &[String]) -> i32 {
    let mut nul = false;
    let mut others = false;
    let mut exclude_std = false;
    let mut modified = false;
    let mut deleted = false;
    let mut paths = Vec::new();
    let mut after_dd = false;

    for a in args {
        if after_dd {
            paths.push(qualify_path(rel_prefix, a));
            continue;
        }
        match a.as_str() {
            "--" => after_dd = true,
            "-z" => nul = true,
            "-o" | "--others" => others = true,
            "--exclude-standard" => exclude_std = true,
            "-m" | "--modified" => modified = true,
            "-d" | "--deleted" => deleted = true,
            "-c" | "--cached" | "--full-name" => {}
            _ if a.starts_with('-') => {}
            p => paths.push(qualify_path(rel_prefix, p)),
        }
    }
    if paths.is_empty() && !rel_prefix.is_empty() {
        paths.push(rel_prefix.to_string());
    }

    let resp = match call(
        marker,
        json!({
            "op": "ls_files",
            "workspace": marker.workspace,
            "others": others,
            "exclude_standard": exclude_std,
            "modified": modified,
            "deleted": deleted,
            "paths": paths,
        }),
    ) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("fatal: {e}");
            return 128;
        }
    };

    let mut out = io::stdout().lock();
    if let Some(arr) = resp["files"].as_array() {
        for f in arr {
            let p = f.as_str().unwrap_or("");
            let disp = if !rel_prefix.is_empty() {
                p.strip_prefix(&format!("{rel_prefix}/")).unwrap_or(p)
            } else {
                p
            };
            if nul {
                let _ = write!(out, "{disp}\0");
            } else {
                let _ = writeln!(out, "{disp}");
            }
        }
    }
    0
}

fn handle_log(marker: &WorkspaceMarker, rel_prefix: &str, args: &[String]) -> i32 {
    let mut limit = 50u64;
    let mut oneline = false;
    let mut format: Option<String> = None;
    let mut diff_filter: Option<String> = None;
    let mut name_only = false;
    let mut name_status = false;
    let mut rev = "HEAD".to_string();
    let mut stop: Option<String> = None;
    let mut paths = Vec::new();
    let mut after_dd = false;

    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if after_dd {
            paths.push(qualify_path(rel_prefix, a));
            i += 1;
            continue;
        }
        match a {
            "--" => after_dd = true,
            "--oneline" => oneline = true,
            "--name-only" => name_only = true,
            "--name-status" => name_status = true,
            "-n" | "--max-count" => {
                if let Some(v) = args.get(i + 1).and_then(|s| s.parse().ok()) {
                    limit = v;
                    i += 1;
                }
            }
            _ if a.starts_with("-n") => {
                if let Ok(v) = a[2..].parse() {
                    limit = v;
                }
            }
            _ if a.starts_with('-') && a[1..].bytes().all(|b| b.is_ascii_digit()) && a.len() > 1 => {
                if let Ok(v) = a[1..].parse() {
                    limit = v;
                }
            }
            _ if a.starts_with("--max-count=") => {
                if let Ok(v) = a["--max-count=".len()..].parse() {
                    limit = v;
                }
            }
            _ if a.starts_with("--format=") => format = Some(a["--format=".len()..].to_string()),
            _ if a.starts_with("--pretty=format:") => format = Some(a["--pretty=format:".len()..].to_string()),
            _ if a.starts_with("--pretty=") => {
                let p = &a["--pretty=".len()..];
                if p == "oneline" {
                    oneline = true;
                } else {
                    format = Some(p.to_string());
                }
            }
            _ if a.starts_with("--diff-filter=") => diff_filter = Some(a["--diff-filter=".len()..].to_string()),
            _ if a.starts_with('-') => {}
            tok => {
                if let Some((s, e)) = tok.split_once("..") {
                    if !s.is_empty() {
                        stop = Some(s.to_string());
                    }
                    rev = if e.is_empty() { "HEAD".into() } else { e.to_string() };
                } else {
                    rev = tok.to_string();
                }
            }
        }
        i += 1;
    }

    let resp = match call(
        marker,
        json!({
            "op": "log",
            "workspace": marker.workspace,
            "rev": rev,
            "stop": stop,
            "limit": limit,
            "diff_filter": diff_filter,
            "include_files": name_only || name_status,
            "paths": paths,
        }),
    ) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("fatal: {e}");
            return 128;
        }
    };

    if let Some(commits) = resp["commits"].as_array() {
        for c in commits {
            let oid = c["oid"].as_str().unwrap_or("");
            let subject = c["subject"].as_str().unwrap_or("");
            let author = c["author"].as_str().unwrap_or("");
            if let Some(fmt) = &format {
                let rendered = format_commit_line(fmt, c);
                println!("{rendered}");
            } else if oneline {
                println!("{} {subject}", &oid[..oid.len().min(7)]);
            } else {
                println!("commit {oid}\nAuthor: {author}\n\n    {subject}\n");
            }
            if name_only || name_status {
                if let Some(files) = c["files"].as_array() {
                    for f in files {
                        if name_status {
                            println!("{}\t{}", f["status"].as_str().unwrap_or("M"), f["path"].as_str().unwrap_or(""));
                        } else {
                            println!("{}", f["path"].as_str().unwrap_or(""));
                        }
                    }
                }
            }
        }
    }
    0
}

fn format_commit_line(fmt: &str, c: &Value) -> String {
    let oid = c["oid"].as_str().unwrap_or("");
    let tree = c["tree"].as_str().unwrap_or("");
    let subject = c["subject"].as_str().unwrap_or("");
    let message = c["message"].as_str().unwrap_or("");
    let author = c["author"].as_str().unwrap_or("");
    let author_name = author.split('<').next().unwrap_or(author).trim();
    fmt.replace("%H", oid)
        .replace("%h", &oid[..oid.len().min(7)])
        .replace("%T", tree)
        .replace("%s", subject)
        .replace("%B", message)
        .replace("%an", author_name)
}

fn handle_show(marker: &WorkspaceMarker, args: &[String]) -> i32 {
    let mut format: Option<String> = None;
    let mut name_only = false;
    let mut spec = "HEAD".to_string();
    for a in args {
        if let Some(f) = a.strip_prefix("--format=").or_else(|| a.strip_prefix("--pretty=format:")) {
            format = Some(f.to_string());
        } else if a == "--name-only" {
            name_only = true;
        } else if !a.starts_with('-') {
            spec = a.clone();
        }
    }

    if let Some((rev, path)) = spec.split_once(':') {
        let resp = match call(
            marker,
            json!({
                "op": "show_path",
                "workspace": marker.workspace,
                "rev": if rev.is_empty() { "HEAD" } else { rev },
                "path": path,
            }),
        ) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("fatal: {e}");
                return 128;
            }
        };
        let hex = resp["data_hex"].as_str().unwrap_or("");
        if let Ok(bytes) = hex_decode(hex) {
            let _ = io::stdout().write_all(&bytes);
        }
        return 0;
    }

    let mut log_args = vec!["-n".into(), "1".into()];
    if let Some(f) = format {
        log_args.push(format!("--format={f}"));
    }
    if name_only {
        log_args.push("--name-only".into());
    }
    log_args.push(spec);
    handle_log(marker, "", &log_args)
}

fn handle_cat_file(marker: &WorkspaceMarker, args: &[String]) -> i32 {
    let mut mode = "";
    let mut spec = "";
    for a in args {
        match a.as_str() {
            "-e" | "-t" | "-s" | "-p" => mode = a.as_str(),
            _ if !a.starts_with('-') => spec = a.as_str(),
            _ => {}
        }
    }
    if spec.is_empty() {
        eprintln!("fatal: git cat-file requires an object spec");
        return 128;
    }
    let resp = match call(
        marker,
        json!({
            "op": "cat_file",
            "workspace": marker.workspace,
            "spec": spec,
            "data": mode == "-p",
        }),
    ) {
        Ok(v) => v,
        Err(e) => {
            if mode != "-e" {
                eprintln!("fatal: {e}");
            }
            return 1;
        }
    };
    match mode {
        "-e" => 0,
        "-t" => {
            println!("{}", resp["kind"].as_str().unwrap_or(""));
            0
        }
        "-s" => {
            println!("{}", resp["size"].as_u64().unwrap_or(0));
            0
        }
        "-p" => {
            if let Some(h) = resp["data_hex"].as_str() {
                if let Ok(b) = hex_decode(h) {
                    let _ = io::stdout().write_all(&b);
                }
            }
            0
        }
        _ => 1,
    }
}

fn handle_ls_tree(marker: &WorkspaceMarker, args: &[String]) -> i32 {
    let mut recursive = false;
    let mut name_only = false;
    let mut nul = false;
    let mut pos = Vec::new();
    for a in args {
        match a.as_str() {
            "-r" => recursive = true,
            "--name-only" => name_only = true,
            "-z" => nul = true,
            _ if a.starts_with('-') => {}
            v => pos.push(v.to_string()),
        }
    }
    let rev = pos.first().map(String::as_str).unwrap_or("HEAD");
    let path = pos.get(1).map(String::as_str).unwrap_or("");
    let resp = match call(
        marker,
        json!({
            "op": "ls_tree",
            "workspace": marker.workspace,
            "rev": rev,
            "recursive": recursive,
            "path": path,
        }),
    ) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("fatal: {e}");
            return 128;
        }
    };
    let mut out = io::stdout().lock();
    if let Some(arr) = resp["entries"].as_array() {
        for e in arr {
            let p = e["path"].as_str().unwrap_or("");
            if name_only {
                if nul {
                    let _ = write!(out, "{p}\0");
                } else {
                    let _ = writeln!(out, "{p}");
                }
            } else {
                let m = e["mode"].as_str().unwrap_or("100644");
                let k = e["kind"].as_str().unwrap_or("blob");
                let o = e["oid"].as_str().unwrap_or("");
                if nul {
                    let _ = write!(out, "{m} {k} {o}\t{p}\0");
                } else {
                    let _ = writeln!(out, "{m} {k} {o}\t{p}");
                }
            }
        }
    }
    0
}

fn handle_merge_base(marker: &WorkspaceMarker, args: &[String]) -> i32 {
    let mut is_anc = false;
    let mut revs = Vec::new();
    for a in args {
        if a == "--is-ancestor" {
            is_anc = true;
        } else if !a.starts_with('-') {
            revs.push(a.clone());
        }
    }
    if revs.len() < 2 {
        eprintln!("fatal: merge-base requires two commits");
        return 128;
    }
    let resp = match call(
        marker,
        json!({
            "op": "merge_base",
            "workspace": marker.workspace,
            "a": revs[0],
            "b": revs[1],
            "is_ancestor": is_anc,
        }),
    ) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("fatal: {e}");
            return 128;
        }
    };
    if is_anc {
        return if resp["is_ancestor"].as_bool() == Some(true) { 0 } else { 1 };
    }
    match resp["merge_base"].as_str() {
        Some(oid) => {
            println!("{oid}");
            0
        }
        None => 1,
    }
}

fn handle_rev_list(marker: &WorkspaceMarker, args: &[String]) -> i32 {
    let mut count_only = false;
    let mut limit = 100_000u64;
    let mut rev = "HEAD".to_string();
    let mut stop: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "--count" => count_only = true,
            "-n" | "--max-count" => {
                if let Some(v) = args.get(i + 1).and_then(|s| s.parse().ok()) {
                    limit = v;
                    i += 1;
                }
            }
            _ if a.starts_with("--max-count=") => {
                if let Ok(v) = a["--max-count=".len()..].parse() {
                    limit = v;
                }
            }
            _ if a.starts_with('-') => {}
            tok => {
                if let Some((s, e)) = tok.split_once("..") {
                    if !s.is_empty() {
                        stop = Some(s.to_string());
                    }
                    rev = if e.is_empty() { "HEAD".into() } else { e.to_string() };
                } else {
                    rev = tok.to_string();
                }
            }
        }
        i += 1;
    }

    let resp = match call(
        marker,
        json!({
            "op": "rev_list",
            "workspace": marker.workspace,
            "rev": rev,
            "stop": stop,
            "limit": limit,
            "count_only": count_only,
        }),
    ) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("fatal: {e}");
            return 128;
        }
    };
    if count_only {
        println!("{}", resp["count"].as_u64().unwrap_or(0));
    } else if let Some(arr) = resp["commits"].as_array() {
        for c in arr {
            println!("{}", c.as_str().unwrap_or(""));
        }
    }
    0
}

fn handle_check_ignore(marker: &WorkspaceMarker, rel_prefix: &str, args: &[String]) -> i32 {
    let mut verbose = false;
    let mut quiet = false;
    let mut stdin = false;
    let mut paths = Vec::new();
    for a in args {
        match a.as_str() {
            "-v" | "--verbose" => verbose = true,
            "-q" | "--quiet" => quiet = true,
            "--stdin" => stdin = true,
            _ if a.starts_with('-') => {}
            p => paths.push(qualify_path(rel_prefix, p)),
        }
    }
    if stdin {
        for line in io::stdin().lock().lines().flatten() {
            if !line.trim().is_empty() {
                paths.push(qualify_path(rel_prefix, line.trim()));
            }
        }
    }
    let resp = match call(
        marker,
        json!({ "op": "check_ignore", "workspace": marker.workspace, "paths": paths }),
    ) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("fatal: {e}");
            return 128;
        }
    };
    let matched = resp["matched"].as_array().cloned().unwrap_or_default();
    if matched.is_empty() {
        return 1;
    }
    if !quiet {
        for m in &matched {
            let p = m["path"].as_str().unwrap_or("");
            let pat = m["pattern"].as_str().unwrap_or("");
            if verbose {
                println!(".gitignore:1:{pat}\t{p}");
            } else {
                println!("{p}");
            }
        }
    }
    0
}

fn handle_symbolic_ref(args: &[String]) -> i32 {
    let quiet = args.iter().any(|a| a == "-q" || a == "--quiet");
    // Workspaces in giv are always detached at base commit (no mutable branch lock!).
    if !quiet {
        eprintln!("fatal: ref HEAD is not a symbolic ref");
    }
    1
}

fn handle_branch(marker: &WorkspaceMarker, args: &[String]) -> i32 {
    if args.iter().any(|a| a == "--show-current") {
        return 0;
    }
    // Block mutating branch creation/deletion/rename.
    if args.iter().any(|a| !a.starts_with('-') || matches!(a.as_str(), "-d" | "-D" | "-m" | "-M" | "-f")) {
        block_write("branch", "giv workspaces do not mutate shared refs; use `giv` commands");
    }
    if let Ok(v) = call(marker, json!({ "op": "refs" })) {
        if let Some(obj) = v["refs"].as_object() {
            for k in obj.keys() {
                if let Some(b) = k.strip_prefix("refs/heads/") {
                    println!("  {b}");
                }
            }
        }
    }
    0
}

fn handle_show_ref(marker: &WorkspaceMarker) -> i32 {
    if let Ok(v) = call(marker, json!({ "op": "refs" })) {
        if let Some(obj) = v["refs"].as_object() {
            for (k, val) in obj {
                println!("{} {k}", val.as_str().unwrap_or(""));
            }
            return 0;
        }
    }
    1
}

fn handle_config(args: &[String]) -> i32 {
    // Allow safe read-only queries (`--get`, `--list`, `-l`), block ALL writes (`core.bare`, `user.name`, etc.)!
    let is_get = args.iter().any(|a| a == "--get" || a == "--get-all");
    let is_list = args.iter().any(|a| a == "--list" || a == "-l");
    if is_list {
        println!("core.bare=false");
        println!("core.repositoryformatversion=0");
        println!("user.name=giv-agent");
        println!("user.email=agent@giv.local");
        return 0;
    }
    if is_get {
        let key = args.iter().rev().find(|a| !a.starts_with('-')).map(String::as_str).unwrap_or("");
        match key {
            "core.bare" => {
                println!("false");
                return 0;
            }
            "user.name" => {
                println!("giv-agent");
                return 0;
            }
            "user.email" => {
                println!("agent@giv.local");
                return 0;
            }
            _ => return 1,
        }
    }
    block_write("config", "writing shared .git/config is blocked in giv (prevents core.bare/user.name corruption)");
}
