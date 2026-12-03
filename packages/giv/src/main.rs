//! `giv`: scalable snapshot-first VCS, FUSE workspace daemon, GitLab bridge, and Tier-2 `git` shim.
//!
//! Multi-call binary:
//! - When invoked as `git` (via symlink `git -> giv`), runs the lightweight `git` shim.
//! - Otherwise runs the `giv` CLI / `giv daemon` server.

mod admission;
mod daemon;
mod fs;
mod git_bridge;
mod git_shim;
mod ignore;
mod merge;
mod meta;
mod oid;
mod setbase;
mod store;
mod workspace;

use crate::daemon::rpc_call;
use crate::meta::{MetaStore, RepoConfig};
use crate::store::ObjectStore;
use serde_json::{json, Value};
use std::env;
use std::path::{Path, PathBuf};
use std::process::exit;

const USAGE: &str = "\
usage:
  giv init [--from-git <git-repo> [--ref <ref>] [--copy] [--skip-admission]] <giv-repo>
  giv check-git <git-repo> [--ref <ref>]
  giv import-git --repo <giv-repo> --from-git <git-repo> [--ref <ref>] [--as <giv-ref>] [--copy]
  giv export-git --repo <giv-repo> --to-git <git-repo> [--ref <giv-ref>] [--as <git-ref>]
  giv daemon --repo <giv-repo> --state <dir> --control <socket> [--threads <n>] <mountpoint>
  giv ctl --control <socket> <op> [key=value ...]
  giv git-shim [git args...]

workspace commands (auto-discover daemon via .giv-ws in cwd, or pass --control <sock> --ws <name>):
  giv status [--ignored]
  giv diff [<revA> [<revB>]] [--name-only|--name-status|--stat]
  giv snap [--label <label>] [--no-tree]
  giv commit -m <msg> [--author <author>] [--new]
  giv sync [<target>] [--mode reset|keep]
  giv land <change_id...> [--target <ref>] [--dry-run]
  giv revert <rev> [--target <ref>]
  giv changes [--status open|landed]
  giv log [-n <N>] [<rev>]
  giv obs record --target <name> --status <pass|fail> [--snapshot <sid>|--rev <r>] [--duration-ms <ms>]
  giv obs query [--snapshot <sid>|--rev <r>] [--target <name>]
  giv op-log [-n <N>]
  giv undo [<op_id>]
  giv stat";

struct Logger;

impl log::Log for Logger {
    fn enabled(&self, md: &log::Metadata) -> bool {
        md.level()
            <= if md.target().starts_with("fuser") {
                log::Level::Error
            } else {
                log::Level::Info
            }
    }

    fn log(&self, record: &log::Record) {
        if !self.enabled(record.metadata()) {
            return;
        }
        if record.target().starts_with("fuser")
            && record.args().to_string().starts_with("Failed to send FUSE reply: No such file")
        {
            return;
        }
        eprintln!("givd {:5} {}", record.level(), record.args());
    }

    fn flush(&self) {}
}

fn die(msg: impl std::fmt::Display) -> ! {
    eprintln!("giv: {msg}");
    exit(1);
}

fn get_opt<'a>(args: &'a [String], flag: &str) -> Option<&'a str> {
    let mut i = 0;
    while i < args.len() {
        if args[i] == flag {
            return args.get(i + 1).map(String::as_str);
        }
        if let Some(v) = args[i].strip_prefix(&format!("{flag}=")) {
            return Some(v);
        }
        i += 1;
    }
    None
}

fn has_flag(args: &[String], flag: &str) -> bool {
    args.iter().any(|a| a == flag)
}

fn positional(args: &[String], value_flags: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if value_flags.contains(&a) {
            i += 2;
            continue;
        }
        if value_flags.iter().any(|f| a.starts_with(&format!("{f}="))) || a.starts_with('-') {
            i += 1;
            continue;
        }
        out.push(args[i].clone());
        i += 1;
    }
    out
}

fn discover_ctx(args: &[String]) -> (PathBuf, Option<String>) {
    let opt_sock = get_opt(args, "--control").map(PathBuf::from);
    let opt_ws = get_opt(args, "--ws").map(str::to_string);
    if let Some(s) = opt_sock {
        return (s, opt_ws);
    }
    if let Ok(cwd) = env::current_dir() {
        if let Some((_, m)) = git_shim::discover_giv_workspace(&cwd) {
            return (PathBuf::from(m.socket), opt_ws.or(Some(m.workspace)));
        }
    }
    if let Ok(s) = env::var("GIV_CONTROL") {
        return (PathBuf::from(s), opt_ws.or_else(|| env::var("GIV_WORKSPACE").ok()));
    }
    die("not inside a giv workspace and --control / $GIV_CONTROL not set");
}

fn main() {
    let raw_args: Vec<String> = env::args().collect();
    let exe_name = Path::new(raw_args.first().map(String::as_str).unwrap_or("giv"))
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("giv");

    // Multi-call entrypoint: when invoked via `git` symlink, act as the Tier-2 git shim!
    if exe_name == "git" {
        git_shim::run_git_shim(&raw_args[1..]);
    }

    let args = &raw_args[1..];
    let cmd = args.first().map(String::as_str).unwrap_or("--help");
    let rest = if args.len() > 1 { &args[1..] } else { &[] };

    match cmd {
        "-h" | "--help" | "help" => {
            println!("{USAGE}");
        }
        "git-shim" => git_shim::run_git_shim(rest),
        "init" => cmd_init(rest),
        "check-git" => cmd_check_git(rest),
        "import-git" => cmd_import_git(rest),
        "export-git" => cmd_export_git(rest),
        "daemon" => cmd_daemon(rest),
        "ctl" => cmd_ctl(rest),
        "status" => cmd_status(rest),
        "diff" => cmd_diff(rest),
        "snap" => cmd_snap(rest),
        "commit" => cmd_commit(rest),
        "sync" => cmd_sync(rest),
        "land" => cmd_land(rest),
        "revert" => cmd_revert(rest),
        "changes" => cmd_changes(rest),
        "log" => cmd_log(rest),
        "obs" => cmd_obs(rest),
        "op-log" => cmd_op_log(rest),
        "undo" => cmd_undo(rest),
        "stat" => cmd_stat(rest),
        other => die(format!("unknown subcommand `{other}`\n{USAGE}")),
    }
}

fn cmd_init(args: &[String]) {
    let from_git = get_opt(args, "--from-git").map(PathBuf::from);
    let src_ref = get_opt(args, "--ref").unwrap_or("HEAD");
    let copy_objects = has_flag(args, "--copy");
    let skip_admission = has_flag(args, "--skip-admission");
    let pos = positional(args, &["--from-git", "--ref"]);
    let repo_dir = PathBuf::from(pos.first().unwrap_or_else(|| die("init requires <giv-repo>")));

    let base_git_dir = if !copy_objects {
        from_git
            .as_ref()
            .map(|p| std::fs::canonicalize(p).unwrap_or_else(|_| p.clone()).to_string_lossy().into_owned())
    } else {
        None
    };

    let cfg = RepoConfig {
        base_git_dir: base_git_dir.clone(),
        ..Default::default()
    };
    let meta = MetaStore::init(&repo_dir, cfg).unwrap_or_else(|e| die(e));
    let store = ObjectStore::open(&repo_dir.join("objects"), base_git_dir.as_deref().map(Path::new))
        .unwrap_or_else(|e| die(e));

    if let Some(git_repo) = from_git {
        let rep = git_bridge::import_from_git(
            &store,
            &meta,
            &git_repo,
            src_ref,
            "refs/heads/main",
            copy_objects,
            skip_admission,
        )
        .unwrap_or_else(|e| die(e));
        println!("{}", serde_json::to_string_pretty(&rep).unwrap());
    } else {
        // Create an empty initial commit on refs/heads/main.
        let empty_tree = store.empty_tree_oid().unwrap_or_else(|e| die(e));
        let ts = meta::now_unix();
        let c = store::CommitObj {
            tree: empty_tree,
            parents: vec![],
            author: format!("giv <giv@local> {ts} +0000"),
            committer: format!("giv <giv@local> {ts} +0000"),
            message: "initial empty commit\n".into(),
            extra_headers: vec![],
        };
        let cid = store.write_commit(&c).unwrap_or_else(|e| die(e));
        store.sync_slab().unwrap_or_else(|e| die(e));
        meta.set_ref_cas("refs/heads/main", None, cid, "init", "init", json!({}))
            .unwrap_or_else(|e| die(e));
        println!("{}", json!({ "repo": repo_dir, "main": cid, "tree": empty_tree }));
    }
}

fn cmd_check_git(args: &[String]) {
    let ref_spec = get_opt(args, "--ref").unwrap_or("HEAD");
    let pos = positional(args, &["--ref"]);
    let git_repo = PathBuf::from(pos.first().unwrap_or_else(|| die("check-git requires <git-repo>")));
    let (commit, violations) = git_bridge::check_git_admission(&git_repo, ref_spec).unwrap_or_else(|e| die(e));
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "repo": git_repo,
            "ref": ref_spec,
            "commit": commit,
            "compliant": violations.is_empty(),
            "violations": violations,
        }))
        .unwrap()
    );
    if !violations.is_empty() {
        exit(1);
    }
}

fn cmd_import_git(args: &[String]) {
    let repo_dir = PathBuf::from(get_opt(args, "--repo").unwrap_or_else(|| die("--repo required")));
    let from_git = PathBuf::from(get_opt(args, "--from-git").unwrap_or_else(|| die("--from-git required")));
    let src_ref = get_opt(args, "--ref").unwrap_or("HEAD");
    let dst_ref = get_opt(args, "--as").unwrap_or("refs/heads/main");
    let copy = has_flag(args, "--copy");
    let skip_adm = has_flag(args, "--skip-admission");
    let meta = MetaStore::open(&repo_dir).unwrap_or_else(|e| die(e));
    let base_git = meta.config().base_git_dir;
    let store = ObjectStore::open(&repo_dir.join("objects"), base_git.as_deref().map(Path::new))
        .unwrap_or_else(|e| die(e));
    let rep = git_bridge::import_from_git(&store, &meta, &from_git, src_ref, dst_ref, copy, skip_adm)
        .unwrap_or_else(|e| die(e));
    println!("{}", serde_json::to_string_pretty(&rep).unwrap());
}

fn cmd_export_git(args: &[String]) {
    let repo_dir = PathBuf::from(get_opt(args, "--repo").unwrap_or_else(|| die("--repo required")));
    let to_git = PathBuf::from(get_opt(args, "--to-git").unwrap_or_else(|| die("--to-git required")));
    let src_ref = get_opt(args, "--ref").unwrap_or("refs/heads/main");
    let dst_ref = get_opt(args, "--as").unwrap_or("refs/heads/main");
    let meta = MetaStore::open(&repo_dir).unwrap_or_else(|e| die(e));
    let base_git = meta.config().base_git_dir;
    let store = ObjectStore::open(&repo_dir.join("objects"), base_git.as_deref().map(Path::new))
        .unwrap_or_else(|e| die(e));
    let real_git = git_shim::find_real_git();
    let rep = git_bridge::export_to_git(&store, &meta, &to_git, src_ref, dst_ref, &real_git)
        .unwrap_or_else(|e| die(e));
    println!("{}", serde_json::to_string_pretty(&rep).unwrap());
}

fn cmd_daemon(args: &[String]) {
    let _ = log::set_logger(&Logger);
    log::set_max_level(log::LevelFilter::Info);
    let repo = PathBuf::from(get_opt(args, "--repo").unwrap_or_else(|| die("--repo required")));
    let state = PathBuf::from(get_opt(args, "--state").unwrap_or_else(|| die("--state required")));
    let control = PathBuf::from(get_opt(args, "--control").unwrap_or_else(|| die("--control required")));
    let threads: usize = get_opt(args, "--threads")
        .and_then(|s| s.parse().ok())
        .unwrap_or(64);
    let pos = positional(args, &["--repo", "--state", "--control", "--threads"]);
    let mount = PathBuf::from(pos.first().unwrap_or_else(|| die("daemon requires <mountpoint>")));
    if let Err(e) = daemon::run_daemon(repo, state, control, mount, threads) {
        die(e);
    }
}

fn cmd_ctl(args: &[String]) {
    let control = PathBuf::from(get_opt(args, "--control").unwrap_or_else(|| die("--control required")));
    let pos = positional(args, &["--control"]);
    let op = pos.first().unwrap_or_else(|| die("ctl requires <op>"));
    let mut map = serde_json::Map::new();
    map.insert("op".into(), Value::String(op.clone()));
    for kv in &pos[1..] {
        let Some((k, v)) = kv.split_once('=') else {
            die(format!("expected key=value, got `{kv}`"));
        };
        let parsed = if v == "true" {
            Value::Bool(true)
        } else if v == "false" {
            Value::Bool(false)
        } else if v.starts_with('[') || v.starts_with('{') {
            serde_json::from_str(v).unwrap_or_else(|_| Value::String(v.to_string()))
        } else if let Ok(n) = v.parse::<u64>() {
            // Avoid turning 40-char all-digit hex OIDs into numbers.
            if v.len() <= 16 {
                Value::Number(n.into())
            } else {
                Value::String(v.to_string())
            }
        } else {
            Value::String(v.to_string())
        };
        map.insert(k.to_string(), parsed);
    }
    let resp = rpc_call(&control, &Value::Object(map)).unwrap_or_else(|e| die(e));
    println!("{}", serde_json::to_string_pretty(&resp).unwrap());
}

fn cmd_status(args: &[String]) {
    let (sock, ws) = discover_ctx(args);
    let ws = ws.unwrap_or_else(|| die("workspace not detected"));
    let resp = rpc_call(
        &sock,
        &json!({ "op": "ws_status", "name": ws, "include_ignored": has_flag(args, "--ignored") }),
    )
    .unwrap_or_else(|e| die(e));
    if has_flag(args, "--json") {
        println!("{}", serde_json::to_string_pretty(&resp).unwrap());
        return;
    }
    println!(
        "workspace={} base={} change={}",
        ws,
        resp["base"].as_str().unwrap_or("").get(..12).unwrap_or(""),
        resp["change_id"].as_str().unwrap_or("-")
    );
    if let Some(arr) = resp["entries"].as_array() {
        if arr.is_empty() {
            println!("clean");
        } else {
            for e in arr {
                println!("  {:10} {}", e["kind"].as_str().unwrap_or(""), e["path"].as_str().unwrap_or(""));
            }
        }
    }
}

fn cmd_diff(args: &[String]) {
    let (sock, ws) = discover_ctx(args);
    let mode = if has_flag(args, "--name-only") {
        "name_only"
    } else if has_flag(args, "--name-status") {
        "name_status"
    } else if has_flag(args, "--stat") {
        "stat"
    } else {
        "patch"
    };
    let pos = positional(args, &["--control", "--ws"]);
    let mut req = json!({ "op": "diff", "workspace": ws, "mode": mode });
    if let Some(a) = pos.first() {
        req["rev_a"] = json!(a);
    }
    if let Some(b) = pos.get(1) {
        req["rev_b"] = json!(b);
    }
    let resp = rpc_call(&sock, &req).unwrap_or_else(|e| die(e));
    print!("{}", resp["text"].as_str().unwrap_or(""));
}

fn cmd_snap(args: &[String]) {
    let (sock, ws) = discover_ctx(args);
    let ws = ws.unwrap_or_else(|| die("workspace not detected"));
    let resp = rpc_call(
        &sock,
        &json!({
            "op": "ws_snap",
            "name": ws,
            "label": get_opt(args, "--label"),
            "compute_tree": !has_flag(args, "--no-tree"),
        }),
    )
    .unwrap_or_else(|e| die(e));
    println!("{}", serde_json::to_string_pretty(&resp).unwrap());
}

fn cmd_commit(args: &[String]) {
    let (sock, ws) = discover_ctx(args);
    let ws = ws.unwrap_or_else(|| die("workspace not detected"));
    let msg = get_opt(args, "-m")
        .or_else(|| get_opt(args, "--message"))
        .unwrap_or_else(|| die("commit requires -m <message>"));
    let resp = rpc_call(
        &sock,
        &json!({
            "op": "ws_commit",
            "name": ws,
            "message": msg,
            "author": get_opt(args, "--author"),
            "new_change": has_flag(args, "--new"),
        }),
    )
    .unwrap_or_else(|e| die(e));
    println!("{}", serde_json::to_string_pretty(&resp).unwrap());
}

fn cmd_sync(args: &[String]) {
    let (sock, ws) = discover_ctx(args);
    let ws = ws.unwrap_or_else(|| die("workspace not detected"));
    let pos = positional(args, &["--control", "--ws", "--mode"]);
    let target = pos.first().map(String::as_str).unwrap_or("main");
    let mode = get_opt(args, "--mode").unwrap_or("keep");
    let resp = rpc_call(
        &sock,
        &json!({ "op": "ws_sync", "name": ws, "target": target, "mode": mode }),
    )
    .unwrap_or_else(|e| die(e));
    println!("{}", serde_json::to_string_pretty(&resp).unwrap());
}

fn cmd_land(args: &[String]) {
    let (sock, _) = discover_ctx(args);
    let pos = positional(args, &["--control", "--ws", "--target"]);
    if pos.is_empty() {
        die("land requires one or more change IDs or commit OIDs");
    }
    let resp = rpc_call(
        &sock,
        &json!({
            "op": "land",
            "changes": pos,
            "target": get_opt(args, "--target"),
            "dry_run": has_flag(args, "--dry-run"),
        }),
    )
    .unwrap_or_else(|e| die(e));
    println!("{}", serde_json::to_string_pretty(&resp).unwrap());
}

fn cmd_revert(args: &[String]) {
    let (sock, _) = discover_ctx(args);
    let pos = positional(args, &["--control", "--ws", "--target"]);
    let rev = pos.first().unwrap_or_else(|| die("revert requires <rev>"));
    let resp = rpc_call(
        &sock,
        &json!({ "op": "revert", "rev": rev, "target": get_opt(args, "--target") }),
    )
    .unwrap_or_else(|e| die(e));
    println!("{}", serde_json::to_string_pretty(&resp).unwrap());
}

fn cmd_changes(args: &[String]) {
    let (sock, _) = discover_ctx(args);
    let resp = rpc_call(&sock, &json!({ "op": "change_list", "status": get_opt(args, "--status") }))
        .unwrap_or_else(|e| die(e));
    println!("{}", serde_json::to_string_pretty(&resp).unwrap());
}

fn cmd_log(args: &[String]) {
    let (sock, ws) = discover_ctx(args);
    let limit: u64 = get_opt(args, "-n").and_then(|s| s.parse().ok()).unwrap_or(20);
    let pos = positional(args, &["--control", "--ws", "-n"]);
    let rev = pos.first().map(String::as_str).unwrap_or("HEAD");
    let resp = rpc_call(
        &sock,
        &json!({ "op": "log", "workspace": ws, "rev": rev, "limit": limit }),
    )
    .unwrap_or_else(|e| die(e));
    if has_flag(args, "--json") {
        println!("{}", serde_json::to_string_pretty(&resp).unwrap());
        return;
    }
    if let Some(arr) = resp["commits"].as_array() {
        for c in arr {
            let oid = c["oid"].as_str().unwrap_or("");
            println!("{} {}", &oid[..oid.len().min(12)], c["subject"].as_str().unwrap_or(""));
        }
    }
}

fn cmd_obs(args: &[String]) {
    let (sock, ws) = discover_ctx(args);
    let sub = args.first().map(String::as_str).unwrap_or("");
    let rest = if args.len() > 1 { &args[1..] } else { &[] };
    match sub {
        "record" => {
            let target = get_opt(rest, "--target").unwrap_or_else(|| die("--target required"));
            let status = get_opt(rest, "--status").unwrap_or_else(|| die("--status required"));
            let duration_ms: u64 = get_opt(rest, "--duration-ms")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            let resp = rpc_call(
                &sock,
                &json!({
                    "op": "obs_record",
                    "target": target,
                    "status": status,
                    "duration_ms": duration_ms,
                    "snapshot": get_opt(rest, "--snapshot"),
                    "change": get_opt(rest, "--change"),
                    "rev": get_opt(rest, "--rev"),
                    "tree": get_opt(rest, "--tree"),
                }),
            )
            .unwrap_or_else(|e| die(e));
            println!("{}", serde_json::to_string_pretty(&resp).unwrap());
        }
        "query" => {
            let resp = rpc_call(
                &sock,
                &json!({
                    "op": "obs_query",
                    "workspace": ws,
                    "snapshot": get_opt(rest, "--snapshot"),
                    "rev": get_opt(rest, "--rev").unwrap_or("HEAD"),
                    "tree": get_opt(rest, "--tree"),
                    "target": get_opt(rest, "--target"),
                }),
            )
            .unwrap_or_else(|e| die(e));
            println!("{}", serde_json::to_string_pretty(&resp).unwrap());
        }
        _ => die("usage: giv obs record|query ..."),
    }
}

fn cmd_op_log(args: &[String]) {
    let (sock, _) = discover_ctx(args);
    let limit: u64 = get_opt(args, "-n").and_then(|s| s.parse().ok()).unwrap_or(20);
    let resp = rpc_call(&sock, &json!({ "op": "op_log", "limit": limit })).unwrap_or_else(|e| die(e));
    println!("{}", serde_json::to_string_pretty(&resp).unwrap());
}

fn cmd_undo(args: &[String]) {
    let (sock, _) = discover_ctx(args);
    let pos = positional(args, &["--control", "--ws"]);
    let op_id = pos.first().and_then(|s| s.parse::<u64>().ok());
    let resp = rpc_call(&sock, &json!({ "op": "undo", "op_id": op_id })).unwrap_or_else(|e| die(e));
    println!("{}", serde_json::to_string_pretty(&resp).unwrap());
}

fn cmd_stat(args: &[String]) {
    let (sock, _) = discover_ctx(args);
    let resp = rpc_call(&sock, &json!({ "op": "stat" })).unwrap_or_else(|e| die(e));
    println!("{}", serde_json::to_string_pretty(&resp).unwrap());
}
