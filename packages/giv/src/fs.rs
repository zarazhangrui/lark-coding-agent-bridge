//! FUSE3 mount serving CitC-style thin workspaces and read-only snapshots from `givd`.
//!
//! Improvements baked in from wsfs production measurements:
//! - 128 KiB `blksize` (cuts small-write syscall storms on network FS / Python / cp)
//! - 2048 open-file LRU cache (avoids open/close thrashing at 200+ workspaces)
//! - No `.git` file, no Git index, no `index.lock`; hidden lookup-only `.giv-ws` marker
//! - First-class read-only snapshot mounts (zero upper dir, EROFS on writes)

use crate::meta::MetaStore;
use crate::store::{EntryKind, ObjectStore};
use crate::workspace::{
    join, natural, orphan_beside, split, Found, Low, Orphan, Paths, Workspace, FILE_NANOS, FILE_TIME, HASH_BITS,
    HIDDEN,
};
use fuser::{
    Errno, FileAttr, FileHandle, FileType, Filesystem, FopenFlags, Generation, INodeNo, InitFlags, KernelConfig,
    LockOwner, Notifier, OpenFlags, RenameFlags, ReplyAttr, ReplyCreate, ReplyData, ReplyDirectory, ReplyDirectoryPlus,
    ReplyEmpty, ReplyEntry, ReplyOpen, ReplyStatfs, ReplyWrite, Request, TimeOrNow, WriteFlags,
};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::{CString, OsStr};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{DirBuilderExt, FileExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const KEEP: Duration = Duration::from_secs(365 * 24 * 3600);
const BRIEF: Duration = Duration::from_secs(1);
const OPEN_FILES: usize = 2048;
const BLKSIZE: u32 = 128 * 1024;

type Res<T> = Result<T, Errno>;

fn stale() -> Errno {
    Errno::from_i32(libc::ESTALE)
}

#[derive(Default)]
pub struct Table {
    pub by_slot: HashMap<u64, Arc<Workspace>>,
    pub by_name: BTreeMap<String, u64>,
    pub pending: HashSet<String>,
    pub slots: u64,
}

type OpenMap = HashMap<u64, (Arc<File>, bool, u64)>;

#[derive(Default)]
pub struct Files {
    open: Mutex<(OpenMap, u64)>,
}

impl Files {
    fn get(&self, id: u64, write: bool, path: impl FnOnce() -> PathBuf) -> io::Result<Arc<File>> {
        {
            let mut open = self.open.lock().unwrap();
            open.1 += 1;
            let tick = open.1;
            if let Some((file, writable, used)) = open.0.get_mut(&id) {
                if *writable || !write {
                    *used = tick;
                    return Ok(file.clone());
                }
            }
        }
        let path = path();
        let (file, writable) = match OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&path)
        {
            Ok(file) => (file, true),
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied && !write => (
                OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&path)?,
                false,
            ),
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
                let mode = fs::symlink_metadata(&path)?.permissions().mode();
                fs::set_permissions(&path, fs::Permissions::from_mode(mode | 0o200))?;
                let file = OpenOptions::new()
                    .read(true)
                    .write(true)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&path);
                fs::set_permissions(&path, fs::Permissions::from_mode(mode))?;
                (file?, true)
            }
            Err(e) => return Err(e),
        };
        Ok(self.put(id, file, writable))
    }

    fn put(&self, id: u64, file: File, writable: bool) -> Arc<File> {
        let file = Arc::new(file);
        let _closed = {
            let mut open = self.open.lock().unwrap();
            open.1 += 1;
            let tick = open.1;
            let replaced = open.0.insert(id, (file.clone(), writable, tick));
            let oldest = if open.0.len() > OPEN_FILES {
                open.0.iter().min_by_key(|(_, (_, _, u))| *u).map(|(&k, _)| k)
            } else {
                None
            };
            (replaced, oldest.and_then(|k| open.0.remove(&k)))
        };
        file
    }

    pub fn close(&self, id: u64) {
        let _closed = self.open.lock().unwrap().0.remove(&id);
    }

    pub fn close_slot(&self, slot: u64) {
        let _closed: Vec<_> = {
            let mut open = self.open.lock().unwrap();
            let ids: Vec<u64> = open.0.keys().copied().filter(|id| id >> HASH_BITS == slot).collect();
            ids.into_iter().filter_map(|id| open.0.remove(&id)).collect()
        };
    }

    pub fn len(&self) -> usize {
        self.open.lock().unwrap().0.len()
    }
}

pub struct Shared {
    pub repo_dir: PathBuf,
    pub store: ObjectStore,
    pub meta: MetaStore,
    pub state: PathBuf,
    pub mount: PathBuf,
    pub control: PathBuf,
    pub uid: u32,
    pub gid: u32,
    pub threads: usize,
    pub table: RwLock<Table>,
    pub loaded: (Mutex<bool>, Condvar),
    pub notifier: OnceLock<Notifier>,
    pub files: Files,
    pub paths: Arc<Paths>,
    pub listed: AtomicU64,
    pub requests: [AtomicU64; 6],
}

#[derive(Clone, Copy)]
pub enum Count {
    Lookup = 0,
    Attr = 1,
    List = 2,
    Read = 3,
    Write = 4,
    Change = 5,
}

impl Shared {
    pub fn wait_loaded(&self) {
        let (lock, cv) = &self.loaded;
        let mut g = lock.lock().unwrap();
        while !*g {
            g = cv.wait(g).unwrap();
        }
    }

    pub fn mark_loaded(&self) {
        let (lock, cv) = &self.loaded;
        *lock.lock().unwrap() = true;
        cv.notify_all();
    }

    pub fn marker_json(&self, ws_name: &str, readonly: bool) -> Vec<u8> {
        let mut bytes = serde_json::json!({
            "socket": self.control.to_string_lossy(),
            "workspace": ws_name,
            "repo": self.repo_dir.to_string_lossy(),
            "mount": self.mount.to_string_lossy(),
            "readonly": readonly,
        })
        .to_string()
        .into_bytes();
        bytes.push(b'\n');
        bytes
    }

    pub fn changed_list(&self) {
        self.listed.store(now(), Ordering::Relaxed);
        if let Some(notifier) = self.notifier.get() {
            let _ = notifier.inval_inode(INodeNo::ROOT, 0, 0);
        }
    }

    fn count(&self, what: Count) {
        self.requests[what as usize].fetch_add(1, Ordering::Relaxed);
    }

    fn workspace(&self, id: u64) -> Res<Arc<Workspace>> {
        self.table
            .read()
            .unwrap()
            .by_slot
            .get(&(id >> HASH_BITS))
            .cloned()
            .ok_or_else(stale)
    }

    fn named(&self, name: &[u8]) -> Res<Arc<Workspace>> {
        let name = std::str::from_utf8(name).map_err(|_| Errno::ENOENT)?;
        let table = self.table.read().unwrap();
        table
            .by_name
            .get(name)
            .and_then(|slot| table.by_slot.get(slot))
            .cloned()
            .ok_or(Errno::ENOENT)
    }

    fn directory(&self, id: u64, modified: u64, perm: u16) -> FileAttr {
        let modified = time(modified, 0);
        FileAttr {
            ino: INodeNo(id),
            size: 0,
            blocks: 0,
            atime: modified,
            mtime: modified,
            ctime: modified,
            crtime: modified,
            kind: FileType::Directory,
            perm,
            nlink: 1,
            uid: self.uid,
            gid: self.gid,
            rdev: 0,
            blksize: BLKSIZE,
            flags: 0,
        }
    }

    fn mount_attr(&self) -> FileAttr {
        self.directory(1, self.listed.load(Ordering::Relaxed), 0o755)
    }

    fn lower_attr(&self, id: u64, low: &Low, generation: u64, modified: u64) -> FileAttr {
        let (kind, perm) = match low.kind {
            EntryKind::File => (FileType::RegularFile, 0o644),
            EntryKind::Exec => (FileType::RegularFile, 0o755),
            EntryKind::Link => (FileType::Symlink, 0o777),
            EntryKind::Dir | EntryKind::Module => return self.directory(id, FILE_TIME + generation, 0o755),
        };
        let modified = time(modified / 1_000_000_000, (modified % 1_000_000_000) as u32);
        FileAttr {
            size: low.size,
            blocks: low.size.div_ceil(512),
            kind,
            perm,
            atime: modified,
            mtime: modified,
            ctime: modified,
            crtime: modified,
            ..self.directory(id, FILE_TIME, 0)
        }
    }

    fn upper_attr(&self, id: u64, meta: &Metadata) -> FileAttr {
        let modified = time(meta.mtime().max(0) as u64, meta.mtime_nsec() as u32);
        FileAttr {
            ino: INodeNo(id),
            size: if meta.is_dir() { 0 } else { meta.size() },
            blocks: meta.blocks(),
            atime: modified,
            mtime: modified,
            ctime: modified,
            crtime: modified,
            kind: kind_of(meta),
            perm: (meta.mode() & 0o7777) as u16,
            nlink: 1,
            uid: meta.uid(),
            gid: meta.gid(),
            rdev: meta.rdev() as u32,
            blksize: BLKSIZE,
            flags: 0,
        }
    }

    fn attr(&self, ws: &Workspace, path: &[u8], id: u64, found: &Found, generation: u64) -> Res<FileAttr> {
        Ok(match found {
            Found::GivMarker => FileAttr {
                perm: 0o444,
                ..self.lower_attr(
                    id,
                    &Low {
                        kind: EntryKind::File,
                        oid: crate::oid::Oid::ZERO,
                        size: ws.marker_bytes.len() as u64,
                    },
                    0,
                    FILE_NANOS,
                )
            },
            Found::Lower(low) => self.lower_attr(id, low, generation, ws.modified(path)),
            Found::Upper { .. } => {
                if ws.readonly {
                    self.directory(id, FILE_TIME + generation, 0o555)
                } else {
                    self.upper_attr(id, &fs::symlink_metadata(ws.real(path))?)
                }
            }
        })
    }

    fn find(&self, ws: &Workspace, path: &[u8]) -> Res<(Option<Found>, u64)> {
        let view = ws.view.read().unwrap();
        Ok((view.find(&self.store, path)?, view.generation))
    }

    fn stat(&self, ws: &Workspace, path: &[u8], id: u64) -> Res<FileAttr> {
        let (found, gen) = self.find(ws, path)?;
        self.attr(ws, path, id, &found.ok_or(Errno::ENOENT)?, gen)
    }

    fn path(&self, ws: &Workspace, id: u64) -> Res<Vec<u8>> {
        match ws.nodes.lock().unwrap().at(id) {
            Some((path, None)) => Ok(path),
            Some(_) => Err(Errno::ENOENT),
            None => Err(stale()),
        }
    }

    fn vacant(&self, ws: &Workspace, parent: u64, name: &[u8]) -> Res<Vec<u8>> {
        if ws.readonly {
            return Err(Errno::EROFS);
        }
        if name.starts_with(HIDDEN) || name == crate::workspace::MARKER_NAME {
            return Err(Errno::EINVAL);
        }
        let dir = self.path(ws, parent)?;
        let path = join(&dir, name);
        let view = ws.view.read().unwrap();
        match view.find(&self.store, &dir)? {
            Some(f) if f.is_dir() => {}
            Some(_) => return Err(Errno::ENOTDIR),
            None => return Err(Errno::ENOENT),
        }
        if view.find(&self.store, &path)?.is_some() {
            return Err(Errno::EEXIST);
        }
        Ok(path)
    }

    fn entered(&self, ws: &Workspace, path: &[u8]) -> Res<FileAttr> {
        let id = ws.nodes.lock().unwrap().enter(path);
        self.stat(ws, path, id).inspect_err(|_| {
            ws.nodes.lock().unwrap().forget(id, 1);
        })
    }

    fn copy_up(&self, ws: &Workspace, path: &[u8], low: &Low) -> Res<()> {
        if ws.readonly {
            return Err(Errno::EROFS);
        }
        let _one = ws.copy.lock().unwrap();
        if matches!(self.find(ws, path)?.0, Some(Found::Upper { .. })) {
            return Ok(());
        }
        ws.ensure_dirs(split(path).0)?;
        ws.materialize(&self.store, low, &ws.real(path), true, ws.modified(path))?;
        ws.view.write().unwrap().add_upper(path, false);
        Ok(())
    }

    fn file(&self, ws: &Workspace, id: u64, write: bool) -> Res<Data> {
        if write && ws.readonly {
            return Err(Errno::EROFS);
        }
        for _ in 0..4 {
            let (path, orphan) = ws.nodes.lock().unwrap().at(id).ok_or_else(stale)?;
            let opened = match orphan {
                Some(Orphan::Gone) => return Err(stale()),
                Some(Orphan::File(kept)) => self.files.get(id, write, || kept.to_path_buf()),
                Some(Orphan::Blob(low)) if write => {
                    ws.materialize(&self.store, &low, &ws.orphan_path(id), true, ws.modified(&path))?;
                    ws.nodes
                        .lock()
                        .unwrap()
                        .set_orphan(id, Orphan::File(Arc::new(ws.orphan_path(id))));
                    continue;
                }
                Some(Orphan::Blob(low)) => return Ok(Data::Blob(self.store.blob(&low.oid)?)),
                None => match self.find(ws, &path)?.0 {
                    None => return Err(Errno::ENOENT),
                    Some(Found::GivMarker) if write => return Err(Errno::EACCES),
                    Some(Found::GivMarker) => return Ok(Data::Blob(Arc::new(ws.marker_bytes.clone()))),
                    Some(f) if f.is_dir() => return Err(Errno::EISDIR),
                    Some(Found::Lower(low)) if write => {
                        self.copy_up(ws, &path, &low)?;
                        continue;
                    }
                    Some(Found::Lower(low)) => return Ok(Data::Blob(self.store.blob(&low.oid)?)),
                    Some(Found::Upper { .. }) => self.files.get(id, write, || ws.real(&path)),
                },
            };
            match opened {
                Ok(f) => return Ok(Data::File(f)),
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.into()),
            }
        }
        Err(Errno::ENOENT)
    }
}

enum Data {
    Blob(Arc<Vec<u8>>),
    File(Arc<File>),
}

fn time(seconds: u64, nanos: u32) -> SystemTime {
    UNIX_EPOCH + Duration::new(seconds, nanos)
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn kind_of(meta: &Metadata) -> FileType {
    FileType::from_std(meta.file_type()).unwrap_or(FileType::RegularFile)
}

fn timespec(t: SystemTime) -> libc::timespec {
    let since = t.duration_since(UNIX_EPOCH).unwrap_or_default();
    libc::timespec {
        tv_sec: since.as_secs() as libc::time_t,
        tv_nsec: since.subsec_nanos() as _,
    }
}

thread_local! {
    static READ_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

macro_rules! answer {
    ($res:expr, $reply:expr, |$v:pat_param| $ok:expr) => {
        match $res {
            Ok($v) => $ok,
            Err(e) => $reply.error(e),
        }
    };
}

macro_rules! enter {
    ($shared:expr, $id:expr, $reply:expr) => {
        match $shared.workspace($id) {
            Ok(ws) => ws,
            Err(e) => return $reply.error(e),
        }
    };
}

pub struct Mount(pub Arc<Shared>);

impl Mount {
    fn lookup_in(&self, parent: u64, name: &[u8]) -> Res<FileAttr> {
        let shared = &self.0;
        if parent == 1 {
            let ws = shared.named(name)?;
            return Ok(shared.directory(ws.root_id(), FILE_TIME, if ws.readonly { 0o555 } else { 0o755 }));
        }
        let ws = shared.workspace(parent)?;
        let _gate = ws.gate.read().unwrap();
        let dir = shared.path(&ws, parent)?;
        let path = join(&dir, name);
        let (found, gen) = shared.find(&ws, &path)?;
        let found = found.ok_or(Errno::ENOENT)?;
        let id = ws.nodes.lock().unwrap().enter(&path);
        shared.attr(&ws, &path, id, &found, gen).inspect_err(|_| {
            ws.nodes.lock().unwrap().forget(id, 1);
        })
    }

    fn attr_of(&self, id: u64) -> Res<FileAttr> {
        let shared = &self.0;
        let ws = shared.workspace(id)?;
        let _gate = ws.gate.read().unwrap();
        let (path, orphan) = ws.nodes.lock().unwrap().at(id).ok_or_else(stale)?;
        match orphan {
            Some(Orphan::Gone) => Err(stale()),
            Some(Orphan::Blob(low)) => Ok(shared.lower_attr(id, &low, 0, ws.modified(&path))),
            Some(Orphan::File(kept)) => Ok(shared.upper_attr(id, &fs::symlink_metadata(&**kept)?)),
            None => shared.stat(&ws, &path, id),
        }
    }

    fn read_link(&self, id: u64) -> Res<Vec<u8>> {
        let shared = &self.0;
        let ws = shared.workspace(id)?;
        let _gate = ws.gate.read().unwrap();
        let (path, orphan) = ws.nodes.lock().unwrap().at(id).ok_or_else(stale)?;
        match orphan {
            Some(Orphan::Gone) => Err(stale()),
            Some(Orphan::Blob(low)) if low.kind == EntryKind::Link => Ok(shared.store.blob(&low.oid)?.to_vec()),
            Some(Orphan::File(kept)) => Ok(fs::read_link(&**kept)?.into_os_string().into_vec()),
            Some(_) => Err(Errno::EINVAL),
            None => match shared.find(&ws, &path)?.0 {
                Some(Found::Lower(low)) if low.kind == EntryKind::Link => Ok(shared.store.blob(&low.oid)?.to_vec()),
                Some(Found::Upper { .. }) => Ok(fs::read_link(ws.real(&path))?.into_os_string().into_vec()),
                Some(_) => Err(Errno::EINVAL),
                None => Err(Errno::ENOENT),
            },
        }
    }

    fn set_attr(
        &self,
        id: u64,
        mode: Option<u32>,
        _uid: Option<u32>,
        _gid: Option<u32>,
        size: Option<u64>,
        atime: Option<TimeOrNow>,
        mtime: Option<TimeOrNow>,
    ) -> Res<FileAttr> {
        let shared = &self.0;
        let ws = shared.workspace(id)?;
        if ws.readonly {
            return Err(Errno::EROFS);
        }
        let _gate = ws.gate.read().unwrap();
        let (path, orphan) = ws.nodes.lock().unwrap().at(id).ok_or_else(stale)?;
        let real = match orphan {
            Some(Orphan::Gone) => return Err(stale()),
            Some(Orphan::File(kept)) => kept.to_path_buf(),
            Some(Orphan::Blob(low)) => {
                let p = ws.orphan_path(id);
                ws.materialize(&shared.store, &low, &p, true, ws.modified(&path))?;
                ws.nodes.lock().unwrap().set_orphan(id, Orphan::File(Arc::new(p.clone())));
                p
            }
            None => match shared.find(&ws, &path)?.0 {
                None => return Err(Errno::ENOENT),
                Some(Found::GivMarker) => return Err(Errno::EPERM),
                Some(Found::Lower(low)) if low.kind.is_dir() => {
                    ws.ensure_dirs(&path)?;
                    ws.real(&path)
                }
                Some(Found::Lower(low)) => {
                    shared.copy_up(&ws, &path, &low)?;
                    ws.real(&path)
                }
                Some(Found::Upper { .. }) => ws.real(&path),
            },
        };

        if let Some(new_size) = size {
            let f = shared.files.get(id, true, || real.clone())?;
            f.set_len(new_size)?;
        }
        if let Some(m) = mode {
            fs::set_permissions(&real, fs::Permissions::from_mode(m & 0o7777))?;
        }
        if atime.is_some() || mtime.is_some() {
            let ts = |v: Option<TimeOrNow>| match v {
                Some(TimeOrNow::SpecificTime(t)) => timespec(t),
                Some(TimeOrNow::Now) => libc::timespec {
                    tv_sec: 0,
                    tv_nsec: libc::UTIME_NOW,
                },
                None => libc::timespec {
                    tv_sec: 0,
                    tv_nsec: libc::UTIME_OMIT,
                },
            };
            let specs = [ts(atime), ts(mtime)];
            let cpath = CString::new(real.as_os_str().as_bytes()).map_err(|_| Errno::EINVAL)?;
            unsafe {
                if libc::utimensat(libc::AT_FDCWD, cpath.as_ptr(), specs.as_ptr(), libc::AT_SYMLINK_NOFOLLOW) != 0 {
                    return Err(io::Error::last_os_error().into());
                }
            }
        }
        Ok(shared.upper_attr(id, &fs::symlink_metadata(&real)?))
    }

    fn make(&self, parent: u64, name: &[u8], dir: bool, build: impl FnOnce(&Path) -> io::Result<()>) -> Res<FileAttr> {
        let shared = &self.0;
        if parent == 1 {
            return Err(Errno::EPERM);
        }
        let ws = shared.workspace(parent)?;
        if ws.readonly {
            return Err(Errno::EROFS);
        }
        let _gate = ws.gate.read().unwrap();
        let _one = ws.copy.lock().unwrap();
        let path = shared.vacant(&ws, parent, name)?;
        ws.ensure_dirs(split(&path).0)?;
        build(&ws.real(&path))?;
        ws.view.write().unwrap().add_upper(&path, dir);
        shared.entered(&ws, &path)
    }

    fn remove(&self, parent: u64, name: &[u8], dir: bool) -> Res<()> {
        let shared = &self.0;
        if parent == 1 {
            return Err(Errno::EPERM);
        }
        let ws = shared.workspace(parent)?;
        if ws.readonly {
            return Err(Errno::EROFS);
        }
        let _gate = ws.gate.read().unwrap();
        let path = join(&shared.path(&ws, parent)?, name);
        let _one = ws.copy.lock().unwrap();
        let found = shared.find(&ws, &path)?.0.ok_or(Errno::ENOENT)?;
        match (found.is_dir(), dir) {
            (true, false) => return Err(Errno::EISDIR),
            (false, true) => return Err(Errno::ENOTDIR),
            _ => {}
        }
        if dir {
            let view = ws.view.read().unwrap();
            if !view.list(&shared.store, &path, &found)?.is_none_or(|l| l.is_empty()) {
                return Err(Errno::ENOTEMPTY);
            }
        }
        match found {
            Found::GivMarker => Err(Errno::EPERM),
            Found::Lower(low) => {
                ws.delete(&mut ws.view.write().unwrap(), &path)?;
                ws.nodes
                    .lock()
                    .unwrap()
                    .orphan(&path, if dir { Orphan::Gone } else { Orphan::Blob(low) });
                Ok(())
            }
            Found::Upper { under, .. } => {
                let real = ws.real(&path);
                let kept = match ws.nodes.lock().unwrap().peek(&path) {
                    Some(id) if !dir => Some(Arc::new(orphan_beside(&real, id))),
                    _ => None,
                };
                match &kept {
                    Some(kept) => fs::rename(&real, &***kept)?,
                    None if dir => ws.remove_dir(&path)?,
                    None => fs::remove_file(&real)?,
                }
                let mut view = ws.view.write().unwrap();
                view.remove_upper(&path);
                if under.is_some() {
                    ws.delete(&mut view, &path)?;
                }
                ws.nodes
                    .lock()
                    .unwrap()
                    .orphan(&path, kept.map_or(Orphan::Gone, Orphan::File));
                Ok(())
            }
        }
    }

    fn rename_in(&self, parent: u64, name: &[u8], new_parent: u64, new_name: &[u8], flags: RenameFlags) -> Res<()> {
        let shared = &self.0;
        if parent == 1 || new_parent == 1 {
            return Err(Errno::EPERM);
        }
        if parent >> HASH_BITS != new_parent >> HASH_BITS {
            return Err(Errno::EXDEV);
        }
        if flags.intersects(RenameFlags::RENAME_EXCHANGE | RenameFlags::RENAME_WHITEOUT) {
            return Err(Errno::EINVAL);
        }
        let ws = shared.workspace(parent)?;
        if ws.readonly {
            return Err(Errno::EROFS);
        }
        let moves_dir = {
            let _gate = ws.gate.read().unwrap();
            let from = join(&shared.path(&ws, parent)?, name);
            shared.find(&ws, &from)?.0.ok_or(Errno::ENOENT)?.is_dir()
        };
        let (_rg, _wg) = if moves_dir {
            (None, Some(ws.gate.write().unwrap()))
        } else {
            (Some(ws.gate.read().unwrap()), None)
        };
        let from = join(&shared.path(&ws, parent)?, name);
        let to = join(&shared.path(&ws, new_parent)?, new_name);
        if new_name.starts_with(HIDDEN) || new_name == crate::workspace::MARKER_NAME {
            return Err(Errno::EINVAL);
        }
        if from == to {
            return Ok(());
        }
        let _one = ws.copy.lock().unwrap();
        let source = shared.find(&ws, &from)?.0.ok_or(Errno::ENOENT)?;
        let target = shared.find(&ws, &to)?.0;
        if matches!(source, Found::GivMarker) || matches!(target, Some(Found::GivMarker)) {
            return Err(Errno::EPERM);
        }
        if target.is_some() && flags.contains(RenameFlags::RENAME_NOREPLACE) {
            return Err(Errno::EEXIST);
        }
        if source.is_dir() != moves_dir {
            return Err(Errno::EAGAIN);
        }
        let covered = |f: &Found| matches!(f, Found::Lower(_) | Found::Upper { under: Some(_), .. });
        if moves_dir {
            if !matches!(source, Found::Upper { dir: true, under: None }) || crate::workspace::within(&to, &from) {
                return Err(Errno::EXDEV);
            }
            if let Some(target) = &target {
                if !target.is_dir() {
                    return Err(Errno::ENOTDIR);
                }
                let view = ws.view.read().unwrap();
                if !view.list(&shared.store, &to, target)?.is_none_or(|l| l.is_empty()) {
                    return Err(Errno::ENOTEMPTY);
                }
            }
            ws.ensure_dirs(split(&to).0)?;
            fs::rename(ws.real(&from), ws.real(&to))?;
            let mut view = ws.view.write().unwrap();
            view.remove_upper(&to);
            view.rename_tree(&from, &to);
            if target.as_ref().is_some_and(covered) {
                ws.delete(&mut view, &to)?;
            }
            let mut nodes = ws.nodes.lock().unwrap();
            nodes.orphan(&to, Orphan::Gone);
            nodes.rename_tree(&from, &to);
            return Ok(());
        }
        if target.as_ref().is_some_and(Found::is_dir) {
            return Err(Errno::EISDIR);
        }
        ws.ensure_dirs(split(&to).0)?;
        let replaced = match (&target, ws.nodes.lock().unwrap().peek(&to)) {
            (Some(Found::Upper { .. }), Some(id)) => {
                let kept = Arc::new(orphan_beside(&ws.real(&to), id));
                fs::rename(ws.real(&to), &**kept)?;
                Some(Orphan::File(kept))
            }
            (Some(Found::Lower(low)), _) => Some(Orphan::Blob(*low)),
            _ => None,
        };
        match &source {
            Found::Lower(low) => ws.materialize(&shared.store, low, &ws.real(&to), false, ws.modified(&from))?,
            _ => fs::rename(ws.real(&from), ws.real(&to))?,
        }
        let mut view = ws.view.write().unwrap();
        view.remove_upper(&from);
        view.add_upper(&to, false);
        if covered(&source) {
            ws.delete(&mut view, &from)?;
        }
        let mut nodes = ws.nodes.lock().unwrap();
        if let Some(r) = replaced {
            nodes.orphan(&to, r);
        }
        nodes.rename(&from, &to);
        Ok(())
    }

    fn list(
        &self,
        id: u64,
        offset: u64,
        plus: bool,
        mut add: impl FnMut(u64, u64, &[u8], &FileAttr) -> bool,
    ) -> Res<()> {
        let shared = &self.0;
        if id == 1 {
            let names: Vec<(String, Arc<Workspace>)> = {
                let table = shared.table.read().unwrap();
                table
                    .by_name
                    .iter()
                    .filter_map(|(n, s)| Some((n.clone(), table.by_slot.get(s)?.clone())))
                    .collect()
            };
            let here = shared.mount_attr();
            for (index, name) in [&b"."[..], &b".."[..]]
                .into_iter()
                .chain(names.iter().map(|(n, _)| n.as_bytes()))
                .enumerate()
                .skip(offset as usize)
            {
                let attr = match index.checked_sub(2) {
                    Some(at) => {
                        let ws = &names[at].1;
                        shared.directory(ws.root_id(), FILE_TIME, if ws.readonly { 0o555 } else { 0o755 })
                    }
                    None => here,
                };
                if add(attr.ino.0, index as u64 + 1, name, &attr) {
                    break;
                }
            }
            return Ok(());
        }
        let ws = shared.workspace(id)?;
        let _gate = ws.gate.read().unwrap();
        let path = shared.path(&ws, id)?;
        let (found, listing, gen) = {
            let view = ws.view.read().unwrap();
            let found = view.find(&shared.store, &path)?.ok_or(Errno::ENOENT)?;
            let listing = view.list(&shared.store, &path, &found)?.ok_or(Errno::ENOTDIR)?;
            (found, listing, view.generation)
        };
        // Note: `.giv-ws` is intentionally omitted from readdir so source trees stay 100% clean.
        let fixed = 2;
        for index in offset as usize..fixed + listing.len() {
            let (name, child, found): (&[u8], Vec<u8>, Found) = match index {
                0 => (b".", path.clone(), found),
                1 => (
                    b"..",
                    split(&path).0.to_vec(),
                    Found::Lower(Low {
                        kind: EntryKind::Dir,
                        oid: crate::oid::Oid::ZERO,
                        size: 0,
                    }),
                ),
                _ => match listing.get(index - fixed) {
                    Some((n, f)) => (n, join(&path, n), f),
                    None => continue,
                },
            };
            let named = index >= 2;
            let node = match index {
                0 => id,
                1 if path.is_empty() => 1,
                _ if named && plus => ws.nodes.lock().unwrap().enter(&child),
                _ => ws
                    .nodes
                    .lock()
                    .unwrap()
                    .peek(&child)
                    .unwrap_or(ws.root_id() | natural(&child)),
            };
            let attr = match shared.attr(&ws, &child, node, &found, gen) {
                Ok(a) => a,
                Err(_) => {
                    if named && plus {
                        ws.nodes.lock().unwrap().forget(node, 1);
                    }
                    continue;
                }
            };
            if add(node, index as u64 + 1, name, &attr) {
                if named && plus {
                    ws.nodes.lock().unwrap().forget(node, 1);
                }
                break;
            }
        }
        Ok(())
    }
}

impl Filesystem for Mount {
    fn init(&mut self, _req: &Request, config: &mut KernelConfig) -> io::Result<()> {
        for flag in [
            InitFlags::FUSE_DO_READDIRPLUS,
            InitFlags::FUSE_PARALLEL_DIROPS,
            InitFlags::FUSE_CACHE_SYMLINKS,
            InitFlags::FUSE_NO_OPENDIR_SUPPORT,
            InitFlags::FUSE_NO_OPEN_SUPPORT,
        ] {
            let _ = config.add_capabilities(flag);
        }
        let _ = config.set_max_readahead(1 << 20);
        let _ = config.set_max_write(1 << 20);
        Ok(())
    }

    fn lookup(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEntry) {
        self.0.count(Count::Lookup);
        let ttl = if parent.0 == 1 { BRIEF } else { KEEP };
        match self.lookup_in(parent.0, name.as_bytes()) {
            Ok(attr) => reply.entry(&ttl, &attr, Generation(0)),
            Err(e) if e == Errno::ENOENT && parent.0 != 1 => {
                reply.entry(&KEEP, &self.0.directory(0, 0, 0), Generation(0))
            }
            Err(e) => reply.error(e),
        }
    }

    fn forget(&self, _req: &Request, id: INodeNo, count: u64) {
        let Ok(ws) = self.0.workspace(id.0) else { return };
        let forgotten = ws.nodes.lock().unwrap().forget(id.0, count);
        if let Some(orphan) = forgotten {
            self.0.files.close(id.0);
            if let Some(Orphan::File(kept)) = orphan {
                let _ = fs::remove_file(&**kept);
            }
        }
    }

    fn getattr(&self, _req: &Request, id: INodeNo, _fh: Option<FileHandle>, reply: ReplyAttr) {
        self.0.count(Count::Attr);
        if id.0 == 1 {
            return reply.attr(&BRIEF, &self.0.mount_attr());
        }
        answer!(self.attr_of(id.0), reply, |a| reply.attr(&KEEP, &a))
    }

    fn setattr(
        &self,
        _req: &Request,
        id: INodeNo,
        mode: Option<u32>,
        uid: Option<u32>,
        gid: Option<u32>,
        size: Option<u64>,
        atime: Option<TimeOrNow>,
        mtime: Option<TimeOrNow>,
        _ctime: Option<SystemTime>,
        _fh: Option<FileHandle>,
        _crtime: Option<SystemTime>,
        _chgtime: Option<SystemTime>,
        _bkuptime: Option<SystemTime>,
        _flags: Option<fuser::BsdFileFlags>,
        reply: ReplyAttr,
    ) {
        self.0.count(Count::Change);
        if id.0 == 1 {
            return reply.error(Errno::EPERM);
        }
        answer!(
            self.set_attr(id.0, mode, uid, gid, size, atime, mtime),
            reply,
            |a| reply.attr(&KEEP, &a)
        )
    }

    fn readlink(&self, _req: &Request, id: INodeNo, reply: ReplyData) {
        answer!(self.read_link(id.0), reply, |t| reply.data(&t))
    }

    fn mknod(
        &self,
        _req: &Request,
        parent: INodeNo,
        name: &OsStr,
        mode: u32,
        _umask: u32,
        device: u32,
        reply: ReplyEntry,
    ) {
        self.0.count(Count::Change);
        let made = self.make(parent.0, name.as_bytes(), false, |real| {
            let path = CString::new(real.as_os_str().as_bytes())?;
            match unsafe { libc::mknod(path.as_ptr(), mode, libc::dev_t::from(device)) } {
                0 => Ok(()),
                _ => Err(io::Error::last_os_error()),
            }
        });
        answer!(made, reply, |a| reply.entry(&KEEP, &a, Generation(0)))
    }

    fn mkdir(&self, _req: &Request, parent: INodeNo, name: &OsStr, mode: u32, _umask: u32, reply: ReplyEntry) {
        self.0.count(Count::Change);
        let made = self.make(parent.0, name.as_bytes(), true, |real| {
            fs::DirBuilder::new().mode(mode & 0o7777).create(real)
        });
        answer!(made, reply, |a| reply.entry(&KEEP, &a, Generation(0)))
    }

    fn unlink(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        self.0.count(Count::Change);
        answer!(self.remove(parent.0, name.as_bytes(), false), reply, |()| reply.ok())
    }

    fn rmdir(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        self.0.count(Count::Change);
        answer!(self.remove(parent.0, name.as_bytes(), true), reply, |()| reply.ok())
    }

    fn symlink(&self, _req: &Request, parent: INodeNo, name: &OsStr, target: &Path, reply: ReplyEntry) {
        self.0.count(Count::Change);
        let made = self.make(parent.0, name.as_bytes(), false, |real| {
            std::os::unix::fs::symlink(target, real)
        });
        answer!(made, reply, |a| reply.entry(&KEEP, &a, Generation(0)))
    }

    fn rename(
        &self,
        _req: &Request,
        parent: INodeNo,
        name: &OsStr,
        new_parent: INodeNo,
        new_name: &OsStr,
        flags: RenameFlags,
        reply: ReplyEmpty,
    ) {
        self.0.count(Count::Change);
        let mut r = self.rename_in(parent.0, name.as_bytes(), new_parent.0, new_name.as_bytes(), flags);
        if r == Err(Errno::EAGAIN) {
            r = self.rename_in(parent.0, name.as_bytes(), new_parent.0, new_name.as_bytes(), flags);
        }
        answer!(r, reply, |()| reply.ok())
    }

    fn open(&self, _req: &Request, _id: INodeNo, _flags: OpenFlags, reply: ReplyOpen) {
        reply.error(Errno::ENOSYS);
    }

    fn read(
        &self,
        _req: &Request,
        id: INodeNo,
        _fh: FileHandle,
        offset: u64,
        size: u32,
        _flags: OpenFlags,
        _owner: Option<LockOwner>,
        reply: ReplyData,
    ) {
        self.0.count(Count::Read);
        let ws = enter!(self.0, id.0, reply);
        let _gate = ws.gate.read().unwrap();
        match self.0.file(&ws, id.0, false) {
            Ok(Data::Blob(content)) => {
                let start = (offset as usize).min(content.len());
                reply.data(&content[start..(start + size as usize).min(content.len())]);
            }
            Ok(Data::File(file)) => READ_BUF.with(|buf| {
                let mut buf = buf.borrow_mut();
                buf.resize(size as usize, 0);
                let mut filled = 0;
                while filled < buf.len() {
                    match file.read_at(&mut buf[filled..], offset + filled as u64) {
                        Ok(0) => break,
                        Ok(n) => filled += n,
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                        Err(e) => return reply.error(e.into()),
                    }
                }
                reply.data(&buf[..filled]);
            }),
            Err(e) => reply.error(e),
        }
    }

    fn write(
        &self,
        _req: &Request,
        id: INodeNo,
        _fh: FileHandle,
        offset: u64,
        data: &[u8],
        _wflags: WriteFlags,
        _flags: OpenFlags,
        _owner: Option<LockOwner>,
        reply: ReplyWrite,
    ) {
        self.0.count(Count::Write);
        let ws = enter!(self.0, id.0, reply);
        let _gate = ws.gate.read().unwrap();
        match self.0.file(&ws, id.0, true) {
            Ok(Data::File(file)) => match file.write_all_at(data, offset) {
                Ok(()) => reply.written(data.len() as u32),
                Err(e) => reply.error(e.into()),
            },
            Ok(Data::Blob(_)) => reply.error(Errno::EIO),
            Err(e) => reply.error(e),
        }
    }

    fn flush(&self, _req: &Request, _id: INodeNo, _fh: FileHandle, _owner: LockOwner, reply: ReplyEmpty) {
        reply.error(Errno::ENOSYS);
    }

    fn fsync(&self, _req: &Request, id: INodeNo, _fh: FileHandle, data_only: bool, reply: ReplyEmpty) {
        let ws = enter!(self.0, id.0, reply);
        let _gate = ws.gate.read().unwrap();
        match self.0.file(&ws, id.0, false) {
            Ok(Data::File(file)) => {
                let r = if data_only { file.sync_data() } else { file.sync_all() };
                answer!(r.map_err(Errno::from), reply, |()| reply.ok())
            }
            Ok(Data::Blob(_)) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn opendir(&self, _req: &Request, _id: INodeNo, _flags: OpenFlags, reply: ReplyOpen) {
        reply.error(Errno::ENOSYS);
    }

    fn readdir(&self, _req: &Request, id: INodeNo, _fh: FileHandle, offset: u64, mut reply: ReplyDirectory) {
        self.0.count(Count::List);
        let r = self.list(id.0, offset, false, |node, next, name, attr| {
            reply.add(INodeNo(node), next, attr.kind, OsStr::from_bytes(name))
        });
        answer!(r, reply, |()| reply.ok())
    }

    fn readdirplus(&self, _req: &Request, id: INodeNo, _fh: FileHandle, offset: u64, mut reply: ReplyDirectoryPlus) {
        self.0.count(Count::List);
        let ttl = if id.0 == 1 { BRIEF } else { KEEP };
        let r = self.list(id.0, offset, true, |node, next, name, attr| {
            reply.add(INodeNo(node), next, OsStr::from_bytes(name), &ttl, attr, Generation(0))
        });
        answer!(r, reply, |()| reply.ok())
    }

    fn fsyncdir(&self, _req: &Request, _id: INodeNo, _fh: FileHandle, _data_only: bool, reply: ReplyEmpty) {
        reply.ok();
    }

    fn statfs(&self, _req: &Request, _id: INodeNo, reply: ReplyStatfs) {
        let Ok(path) = CString::new(self.0.state.as_os_str().as_bytes()) else {
            return reply.error(Errno::EINVAL);
        };
        let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::statvfs(path.as_ptr(), &mut stat) } != 0 {
            return reply.error(io::Error::last_os_error().into());
        }
        reply.statfs(
            stat.f_blocks,
            stat.f_bfree,
            stat.f_bavail,
            stat.f_files,
            stat.f_ffree,
            stat.f_bsize as u32,
            255,
            stat.f_frsize as u32,
        );
    }

    fn create(
        &self,
        _req: &Request,
        parent: INodeNo,
        name: &OsStr,
        mode: u32,
        _umask: u32,
        _flags: i32,
        reply: ReplyCreate,
    ) {
        self.0.count(Count::Change);
        let mut created = None;
        let made = self.make(parent.0, name.as_bytes(), false, |real| {
            created = Some(
                OpenOptions::new()
                    .read(true)
                    .write(true)
                    .create_new(true)
                    .mode(mode & 0o7777)
                    .open(real)?,
            );
            Ok(())
        });
        match made {
            Ok(attr) => {
                if let Some(f) = created {
                    self.0.files.put(attr.ino.0, f, true);
                }
                reply.created(&KEEP, &attr, Generation(0), FileHandle(0), FopenFlags::empty());
            }
            Err(e) => reply.error(e),
        }
    }
}
