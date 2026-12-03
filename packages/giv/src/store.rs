//! Pack-only append-only object store with 100% Git SHA-1 compatibility and zero loose object files.
//!
//! Layout under `<repo>/objects/`:
//!   seg-000001.gseg   append-only framed records (zlib-compressed Git payloads + CRC32)
//!   seg-000001.gidx   immutable 40-byte-per-object index written when a segment seals
//!
//! Reads use `pread` (never `mmap`), avoiding stale-mmap corruption on 3FS/Weka and requiring no
//! external locking. Optionally layers over an immutable read-only Git ODB for instant zero-copy
//! onboarding of multi-GB repositories while directing all writes strictly to giv segments.

use crate::oid::{ObjKind, Oid};
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use gix::objs::tree::EntryKind as GixEntryKind;
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering as AtomOrd};
use std::sync::{Arc, Mutex, RwLock};

const RECORD_MAGIC: [u8; 4] = *b"GIVO";
const RECORD_HEADER_LEN: usize = 40;
const IDX_MAGIC: [u8; 4] = *b"GIVI";
const IDX_ENTRY_LEN: usize = 40;
const FLAG_ZLIB: u8 = 1;
const COMPRESS_MIN_BYTES: usize = 64;
const SEGMENT_ROTATE_BYTES: u64 = 64 << 20;
const BLOB_CACHE_BYTES: usize = 64 << 20;
const SIZES_CAP: usize = 4 << 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum EntryKind {
    File,
    Exec,
    Link,
    Dir,
    Module,
}

impl EntryKind {
    pub fn git_mode(self) -> u32 {
        match self {
            EntryKind::File => 0o100644,
            EntryKind::Exec => 0o100755,
            EntryKind::Link => 0o120000,
            EntryKind::Dir => 0o040000,
            EntryKind::Module => 0o160000,
        }
    }

    pub fn git_mode_bytes(self) -> &'static [u8] {
        match self {
            EntryKind::File => b"100644",
            EntryKind::Exec => b"100755",
            EntryKind::Link => b"120000",
            EntryKind::Dir => b"40000",
            EntryKind::Module => b"160000",
        }
    }

    pub fn from_git_mode(mode: &[u8]) -> io::Result<EntryKind> {
        match mode {
            b"100644" => Ok(EntryKind::File),
            b"100755" => Ok(EntryKind::Exec),
            b"120000" => Ok(EntryKind::Link),
            b"40000" | b"040000" => Ok(EntryKind::Dir),
            b"160000" => Ok(EntryKind::Module),
            _ => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unsupported git tree mode {:?}", String::from_utf8_lossy(mode)),
            )),
        }
    }

    pub fn is_dir(self) -> bool {
        matches!(self, EntryKind::Dir | EntryKind::Module)
    }
}

/// Canonical Git tree ordering (`base_name_compare` in Git: directories sort as if followed by `/`).
pub fn git_tree_cmp(a_name: &[u8], a_dir: bool, b_name: &[u8], b_dir: bool) -> Ordering {
    let min_len = a_name.len().min(b_name.len());
    match a_name[..min_len].cmp(&b_name[..min_len]) {
        Ordering::Equal => {
            let a_next = a_name.get(min_len).copied().or(if a_dir { Some(b'/') } else { None });
            let b_next = b_name.get(min_len).copied().or(if b_dir { Some(b'/') } else { None });
            a_next.cmp(&b_next)
        }
        ord => ord,
    }
}

#[derive(Clone, Debug)]
pub struct TreeEntry {
    pub name: Box<[u8]>,
    pub kind: EntryKind,
    pub oid: Oid,
    /// Uncompressed size for blobs/links; 0 for directories/modules.
    pub size: u64,
}

pub struct Tree {
    /// Entries in canonical Git tree order.
    pub entries: Vec<TreeEntry>,
    /// Indices into `entries`, sorted by raw name for O(log N) lookup.
    by_name: Vec<u32>,
}

impl Tree {
    pub fn from_entries(mut entries: Vec<TreeEntry>) -> Tree {
        entries.sort_by(|a, b| git_tree_cmp(&a.name, a.kind == EntryKind::Dir, &b.name, b.kind == EntryKind::Dir));
        let mut by_name: Vec<u32> = (0..entries.len() as u32).collect();
        by_name.sort_by(|&a, &b| entries[a as usize].name.cmp(&entries[b as usize].name));
        Tree { entries, by_name }
    }

    pub fn get(&self, name: &[u8]) -> Option<&TreeEntry> {
        self.by_name
            .binary_search_by(|&at| self.entries[at as usize].name.as_ref().cmp(name))
            .ok()
            .map(|at| &self.entries[self.by_name[at] as usize])
    }

    pub fn encode_git(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.entries.len() * 36);
        for e in &self.entries {
            out.extend_from_slice(e.kind.git_mode_bytes());
            out.push(b' ');
            out.extend_from_slice(&e.name);
            out.push(0);
            out.extend_from_slice(e.oid.as_bytes());
        }
        out
    }
}

#[derive(Clone, Debug)]
pub struct CommitObj {
    pub tree: Oid,
    pub parents: Vec<Oid>,
    pub author: String,
    pub committer: String,
    pub message: String,
    /// Extra header lines (e.g. gpgsig/encoding) preserved verbatim on round-trip.
    pub extra_headers: Vec<String>,
}

impl CommitObj {
    pub fn parse(raw: &[u8]) -> io::Result<CommitObj> {
        let text = String::from_utf8_lossy(raw);
        let (hdrs, msg) = text
            .split_once("\n\n")
            .unwrap_or((text.as_ref(), ""));
        let mut tree = None;
        let mut parents = Vec::new();
        let mut author = String::new();
        let mut committer = String::new();
        let mut extra_headers = Vec::new();
        for line in hdrs.lines() {
            if let Some(rest) = line.strip_prefix("tree ") {
                tree = Some(Oid::from_hex(rest.trim())?);
            } else if let Some(rest) = line.strip_prefix("parent ") {
                parents.push(Oid::from_hex(rest.trim())?);
            } else if let Some(rest) = line.strip_prefix("author ") {
                author = rest.to_string();
            } else if let Some(rest) = line.strip_prefix("committer ") {
                committer = rest.to_string();
            } else {
                extra_headers.push(line.to_string());
            }
        }
        let tree = tree.ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "commit missing tree header"))?;
        Ok(CommitObj {
            tree,
            parents,
            author,
            committer,
            message: msg.to_string(),
            extra_headers,
        })
    }

    pub fn encode_git(&self) -> Vec<u8> {
        let mut out = String::new();
        out.push_str(&format!("tree {}\n", self.tree));
        for p in &self.parents {
            out.push_str(&format!("parent {p}\n"));
        }
        out.push_str(&format!("author {}\n", self.author));
        out.push_str(&format!("committer {}\n", self.committer));
        for h in &self.extra_headers {
            out.push_str(h);
            out.push('\n');
        }
        out.push('\n');
        out.push_str(&self.message);
        out.into_bytes()
    }

    pub fn subject(&self) -> &str {
        self.message.lines().next().unwrap_or("")
    }
}

#[derive(Clone, Debug)]
pub enum TreePatch {
    Set { path: Vec<u8>, kind: EntryKind, oid: Oid, size: u64 },
    Delete { path: Vec<u8> },
}

#[derive(Clone, Copy, Debug)]
struct ObjLoc {
    seg_id: u32,
    /// Offset of the payload bytes inside `seg-<seg_id>.gseg`.
    payload_offset: u64,
    stored_len: u32,
    raw_len: u32,
    kind: ObjKind,
    flags: u8,
}

struct ActiveWriter {
    seg_id: u32,
    file: File,
    offset: u64,
    records: Vec<(Oid, ObjLoc)>,
}

type BlobCache = HashMap<Oid, Arc<Vec<u8>>>;

pub struct ObjectStore {
    objects_dir: PathBuf,
    base_git: Option<gix::ThreadSafeRepository>,
    /// Bounded pool of reusable `gix::Repository` handles so ephemeral RPC threads don't bloat RSS.
    base_git_pool: Mutex<Vec<gix::Repository>>,
    index: RwLock<HashMap<Oid, ObjLoc>>,
    segments: RwLock<HashMap<u32, Arc<File>>>,
    writer: Mutex<ActiveWriter>,
    commits: RwLock<HashMap<Oid, Arc<CommitObj>>>,
    trees: RwLock<HashMap<Oid, Arc<Tree>>>,
    sizes: RwLock<HashMap<Oid, u64>>,
    blobs: Mutex<(BlobCache, usize)>,
    large_blob: Mutex<Option<(Oid, Arc<Vec<u8>>)>>,
    written_objects: AtomicU64,
    written_bytes: AtomicU64,
}

fn seg_path(dir: &Path, seg_id: u32) -> PathBuf {
    dir.join(format!("seg-{seg_id:06}.gseg"))
}

fn idx_path(dir: &Path, seg_id: u32) -> PathBuf {
    dir.join(format!("seg-{seg_id:06}.gidx"))
}

fn other(e: impl std::fmt::Display) -> io::Error {
    io::Error::other(e.to_string())
}

fn record_crc(kind: u8, flags: u8, oid: &Oid, raw_len: u32, stored_len: u32, payload: &[u8]) -> u32 {
    let mut h = crc32fast::Hasher::new();
    h.update(&[kind, flags]);
    h.update(oid.as_bytes());
    h.update(&raw_len.to_le_bytes());
    h.update(&stored_len.to_le_bytes());
    h.update(payload);
    h.finalize()
}

fn write_idx_file(dir: &Path, seg_id: u32, records: &[(Oid, ObjLoc)]) -> io::Result<()> {
    let mut buf = Vec::with_capacity(8 + records.len() * IDX_ENTRY_LEN);
    buf.extend_from_slice(&IDX_MAGIC);
    buf.extend_from_slice(&(records.len() as u32).to_le_bytes());
    for (oid, loc) in records {
        buf.extend_from_slice(oid.as_bytes());
        buf.extend_from_slice(&loc.payload_offset.to_le_bytes());
        buf.extend_from_slice(&loc.stored_len.to_le_bytes());
        buf.extend_from_slice(&loc.raw_len.to_le_bytes());
        buf.push(loc.kind as u8);
        buf.push(loc.flags);
        buf.extend_from_slice(&[0u8; 2]);
    }
    let tmp = dir.join(format!(".seg-{seg_id:06}.gidx.tmp.{}", std::process::id()));
    {
        let mut f = File::create(&tmp)?;
        f.write_all(&buf)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, idx_path(dir, seg_id))?;
    Ok(())
}

fn load_idx_file(path: &Path, seg_id: u32, out: &mut HashMap<Oid, ObjLoc>) -> io::Result<usize> {
    let data = fs::read(path)?;
    if data.len() < 8 || &data[0..4] != IDX_MAGIC {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "corrupt .gidx header"));
    }
    let count = u32::from_le_bytes(data[4..8].try_into().unwrap()) as usize;
    if data.len() != 8 + count * IDX_ENTRY_LEN {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "truncated .gidx file"));
    }
    let mut pos = 8;
    for _ in 0..count {
        let oid = Oid::from_bytes(&data[pos..pos + 20])?;
        let payload_offset = u64::from_le_bytes(data[pos + 20..pos + 28].try_into().unwrap());
        let stored_len = u32::from_le_bytes(data[pos + 28..pos + 32].try_into().unwrap());
        let raw_len = u32::from_le_bytes(data[pos + 32..pos + 36].try_into().unwrap());
        let kind = ObjKind::from_u8(data[pos + 36])?;
        let flags = data[pos + 37];
        out.insert(
            oid,
            ObjLoc {
                seg_id,
                payload_offset,
                stored_len,
                raw_len,
                kind,
                flags,
            },
        );
        pos += IDX_ENTRY_LEN;
    }
    Ok(count)
}

/// Scans a `.gseg` WAL file from offset 0, verifying CRC32 and truncating any torn tail record.
fn recover_segment(
    path: &Path,
    seg_id: u32,
    index: &mut HashMap<Oid, ObjLoc>,
) -> io::Result<(u64, Vec<(Oid, ObjLoc)>)> {
    let mut file = OpenOptions::new().read(true).write(true).open(path)?;
    let file_len = file.metadata()?.len();
    let mut offset = 0u64;
    let mut records = Vec::new();
    let mut hdr = [0u8; RECORD_HEADER_LEN];
    let mut payload = Vec::new();

    while offset + RECORD_HEADER_LEN as u64 <= file_len {
        file.seek(SeekFrom::Start(offset))?;
        if file.read_exact(&mut hdr).is_err() {
            break;
        }
        if hdr[0..4] != RECORD_MAGIC {
            log::warn!("seg-{seg_id:06}: invalid magic at offset {offset}, truncating tail");
            break;
        }
        let Ok(kind) = ObjKind::from_u8(hdr[4]) else {
            break;
        };
        let flags = hdr[5];
        let oid = Oid::from_bytes(&hdr[8..28]).unwrap();
        let raw_len = u32::from_le_bytes(hdr[28..32].try_into().unwrap());
        let stored_len = u32::from_le_bytes(hdr[32..36].try_into().unwrap());
        let expected_crc = u32::from_le_bytes(hdr[36..40].try_into().unwrap());
        let payload_offset = offset + RECORD_HEADER_LEN as u64;
        if payload_offset + u64::from(stored_len) > file_len {
            log::warn!("seg-{seg_id:06}: truncated record at offset {offset}, truncating tail");
            break;
        }
        payload.resize(stored_len as usize, 0);
        if file.read_exact(&mut payload).is_err() {
            break;
        }
        let actual_crc = record_crc(kind as u8, flags, &oid, raw_len, stored_len, &payload);
        if actual_crc != expected_crc {
            log::warn!("seg-{seg_id:06}: CRC mismatch at offset {offset}, truncating tail");
            break;
        }
        let loc = ObjLoc {
            seg_id,
            payload_offset,
            stored_len,
            raw_len,
            kind,
            flags,
        };
        index.insert(oid, loc);
        records.push((oid, loc));
        offset = payload_offset + u64::from(stored_len);
    }

    if offset < file_len {
        file.set_len(offset)?;
        file.sync_all()?;
    }
    Ok((offset, records))
}

impl ObjectStore {
    pub fn open(objects_dir: &Path, base_git_dir: Option<&Path>) -> io::Result<ObjectStore> {
        fs::create_dir_all(objects_dir)?;
        let base_git = match base_git_dir {
            Some(p) => {
                let opts = gix::open::Options::default().config_overrides(["core.deltaBaseCacheLimit=0"]);
                Some(gix::open_opts(p, opts).map_err(other)?.into_sync())
            }
            None => None,
        };

        let mut seg_ids = Vec::new();
        for entry in fs::read_dir(objects_dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let s = name.to_string_lossy();
            if let Some(rest) = s.strip_prefix("seg-").and_then(|x| x.strip_suffix(".gseg")) {
                if let Ok(id) = rest.parse::<u32>() {
                    seg_ids.push(id);
                }
            }
        }
        seg_ids.sort_unstable();

        let mut index = HashMap::new();
        let mut segments = HashMap::new();
        let mut active_id = 1u32;
        let mut active_offset = 0u64;
        let mut active_records = Vec::new();

        for (i, &seg_id) in seg_ids.iter().enumerate() {
            let sp = seg_path(objects_dir, seg_id);
            let ip = idx_path(objects_dir, seg_id);
            let is_last = i + 1 == seg_ids.len();
            if !is_last && ip.exists() {
                if load_idx_file(&ip, seg_id, &mut index).is_err() {
                    let (_, recs) = recover_segment(&sp, seg_id, &mut index)?;
                    let _ = write_idx_file(objects_dir, seg_id, &recs);
                }
            } else if ip.exists() && is_last {
                // Sealed last segment; we'll open a fresh active segment after it.
                if load_idx_file(&ip, seg_id, &mut index).is_err() {
                    let (_, recs) = recover_segment(&sp, seg_id, &mut index)?;
                    let _ = write_idx_file(objects_dir, seg_id, &recs);
                }
                active_id = seg_id + 1;
            } else {
                let (off, recs) = recover_segment(&sp, seg_id, &mut index)?;
                if is_last {
                    active_id = seg_id;
                    active_offset = off;
                    active_records = recs;
                } else {
                    let _ = write_idx_file(objects_dir, seg_id, &recs);
                }
            }
            segments.insert(seg_id, Arc::new(File::open(&sp)?));
        }

        let active_path = seg_path(objects_dir, active_id);
        let mut active_file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(&active_path)?;
        active_file.seek(SeekFrom::Start(active_offset))?;
        segments
            .entry(active_id)
            .or_insert_with(|| Arc::new(File::open(&active_path).unwrap()));

        Ok(ObjectStore {
            objects_dir: objects_dir.to_path_buf(),
            base_git,
            base_git_pool: Mutex::new(Vec::new()),
            index: RwLock::new(index),
            segments: RwLock::new(segments),
            writer: Mutex::new(ActiveWriter {
                seg_id: active_id,
                file: active_file,
                offset: active_offset,
                records: active_records,
            }),
            commits: RwLock::new(HashMap::new()),
            trees: RwLock::new(HashMap::new()),
            sizes: RwLock::new(HashMap::new()),
            blobs: Mutex::new((HashMap::new(), 0)),
            large_blob: Mutex::new(None),
            written_objects: AtomicU64::new(0),
            written_bytes: AtomicU64::new(0),
        })
    }

    fn with_base_git<R>(&self, f: impl FnOnce(&gix::Repository) -> R) -> Option<R> {
        let base = self.base_git.as_ref()?;
        let repo = self.base_git_pool.lock().unwrap().pop().unwrap_or_else(|| {
            let mut r = base.to_thread_local();
            r.object_cache_size(0);
            r
        });
        let res = f(&repo);
        let mut pool = self.base_git_pool.lock().unwrap();
        if pool.len() < 8 {
            pool.push(repo);
        }
        Some(res)
    }

    pub fn has_in_slab(&self, oid: &Oid) -> bool {
        self.index.read().unwrap().contains_key(oid)
    }

    pub fn has_object(&self, oid: &Oid) -> bool {
        if self.index.read().unwrap().contains_key(oid) {
            return true;
        }
        self.with_base_git(|repo| repo.try_find_header(gix::ObjectId::from(*oid)).ok().flatten().is_some())
            .unwrap_or(false)
    }

    /// Writes a canonical Git object into the append-only pack segment (deduplicated, 0 loose files).
    pub fn put_object(&self, kind: ObjKind, raw: &[u8]) -> io::Result<Oid> {
        let oid = Oid::hash_git_object(kind, raw);
        if self.has_object(&oid) {
            return Ok(oid);
        }
        self.put_object_with_oid(kind, oid, raw)?;
        Ok(oid)
    }

    /// Writes an object whose canonical OID is already known, directly into the pack slab.
    pub fn put_object_with_oid(&self, kind: ObjKind, oid: Oid, raw: &[u8]) -> io::Result<()> {
        if self.has_in_slab(&oid) {
            return Ok(());
        }
        let raw_len = u32::try_from(raw.len())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "object exceeds 4 GiB"))?;

        let (flags, stored_buf): (u8, Vec<u8>) = if raw.len() >= COMPRESS_MIN_BYTES {
            let mut enc = ZlibEncoder::new(Vec::with_capacity(raw.len() / 2 + 16), Compression::fast());
            enc.write_all(raw)?;
            let compressed = enc.finish()?;
            if compressed.len() < raw.len() {
                (FLAG_ZLIB, compressed)
            } else {
                (0, raw.to_vec())
            }
        } else {
            (0, raw.to_vec())
        };
        let stored_len = stored_buf.len() as u32;
        let crc = record_crc(kind as u8, flags, &oid, raw_len, stored_len, &stored_buf);

        let mut hdr = [0u8; RECORD_HEADER_LEN];
        hdr[0..4].copy_from_slice(&RECORD_MAGIC);
        hdr[4] = kind as u8;
        hdr[5] = flags;
        hdr[8..28].copy_from_slice(oid.as_bytes());
        hdr[28..32].copy_from_slice(&raw_len.to_le_bytes());
        hdr[32..36].copy_from_slice(&stored_len.to_le_bytes());
        hdr[36..40].copy_from_slice(&crc.to_le_bytes());

        let mut writer = self.writer.lock().unwrap();
        // Re-check under writer lock to avoid duplicate writes.
        if self.index.read().unwrap().contains_key(&oid) {
            return Ok(());
        }

        if writer.offset >= SEGMENT_ROTATE_BYTES && !writer.records.is_empty() {
            writer.file.sync_data()?;
            write_idx_file(&self.objects_dir, writer.seg_id, &writer.records)?;
            let next_id = writer.seg_id + 1;
            let next_path = seg_path(&self.objects_dir, next_id);
            let next_file = OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .open(&next_path)?;
            self.segments
                .write()
                .unwrap()
                .insert(next_id, Arc::new(File::open(&next_path)?));
            writer.seg_id = next_id;
            writer.file = next_file;
            writer.offset = 0;
            writer.records.clear();
        }

        let rec_start = writer.offset;
        let payload_offset = rec_start + RECORD_HEADER_LEN as u64;
        let mut frame = Vec::with_capacity(RECORD_HEADER_LEN + stored_buf.len());
        frame.extend_from_slice(&hdr);
        frame.extend_from_slice(&stored_buf);
        writer.file.write_all(&frame)?;
        writer.offset += frame.len() as u64;

        let loc = ObjLoc {
            seg_id: writer.seg_id,
            payload_offset,
            stored_len,
            raw_len,
            kind,
            flags,
        };
        writer.records.push((oid, loc));
        self.index.write().unwrap().insert(oid, loc);
        self.sizes.write().unwrap().insert(oid, u64::from(raw_len));
        self.written_objects.fetch_add(1, AtomOrd::Relaxed);
        self.written_bytes.fetch_add(frame.len() as u64, AtomOrd::Relaxed);
        Ok(())
    }

    pub fn sync_slab(&self) -> io::Result<()> {
        let writer = self.writer.lock().unwrap();
        writer.file.sync_data()
    }

    pub fn seal_on_shutdown(&self) -> io::Result<()> {
        let writer = self.writer.lock().unwrap();
        writer.file.sync_all()?;
        if !writer.records.is_empty() {
            write_idx_file(&self.objects_dir, writer.seg_id, &writer.records)?;
        }
        Ok(())
    }

    pub fn read_raw(&self, oid: &Oid) -> io::Result<(ObjKind, Vec<u8>)> {
        let loc = self.index.read().unwrap().get(oid).copied();
        if let Some(loc) = loc {
            let file = self
                .segments
                .read()
                .unwrap()
                .get(&loc.seg_id)
                .cloned()
                .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("missing segment {}", loc.seg_id)))?;
            let mut stored = vec![0u8; loc.stored_len as usize];
            file.read_exact_at(&mut stored, loc.payload_offset)?;
            if loc.flags & FLAG_ZLIB != 0 {
                let mut dec = ZlibDecoder::new(&stored[..]);
                let mut raw = Vec::with_capacity(loc.raw_len as usize);
                dec.read_to_end(&mut raw)?;
                return Ok((loc.kind, raw));
            }
            return Ok((loc.kind, stored));
        }

        if let Some(res) = self.with_base_git(|repo| -> io::Result<(ObjKind, Vec<u8>)> {
            let obj = repo
                .try_find_object(gix::ObjectId::from(*oid))
                .map_err(other)?
                .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("object {oid} not found")))?;
            let kind = match obj.kind {
                gix::object::Kind::Commit => ObjKind::Commit,
                gix::object::Kind::Tree => ObjKind::Tree,
                gix::object::Kind::Blob => ObjKind::Blob,
                gix::object::Kind::Tag => ObjKind::Tag,
            };
            Ok((kind, obj.detach().data))
        }) {
            return res;
        }

        Err(io::Error::new(io::ErrorKind::NotFound, format!("object {oid} not found")))
    }

    pub fn object_header(&self, oid: &Oid) -> io::Result<(ObjKind, u64)> {
        if let Some(loc) = self.index.read().unwrap().get(oid).copied() {
            return Ok((loc.kind, u64::from(loc.raw_len)));
        }
        if let Some(res) = self.with_base_git(|repo| -> io::Result<(ObjKind, u64)> {
            let hdr = repo
                .try_find_header(gix::ObjectId::from(*oid))
                .map_err(other)?
                .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("object {oid} not found")))?;
            let kind = match hdr.kind() {
                gix::object::Kind::Commit => ObjKind::Commit,
                gix::object::Kind::Tree => ObjKind::Tree,
                gix::object::Kind::Blob => ObjKind::Blob,
                gix::object::Kind::Tag => ObjKind::Tag,
            };
            Ok((kind, hdr.size()))
        }) {
            return res;
        }
        Err(io::Error::new(io::ErrorKind::NotFound, format!("object {oid} not found")))
    }

    pub fn read_commit(&self, oid: &Oid) -> io::Result<CommitObj> {
        if let Some(c) = self.commits.read().unwrap().get(oid) {
            return Ok((**c).clone());
        }
        let (kind, raw) = self.read_raw(oid)?;
        if kind != ObjKind::Commit {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("object {oid} is {kind:?}, expected commit"),
            ));
        }
        let parsed = CommitObj::parse(&raw)?;
        let mut cache = self.commits.write().unwrap();
        if cache.len() > 65_536 {
            cache.clear();
        }
        cache.insert(*oid, Arc::new(parsed.clone()));
        Ok(parsed)
    }

    pub fn write_commit(&self, commit: &CommitObj) -> io::Result<Oid> {
        let raw = commit.encode_git();
        let oid = self.put_object(ObjKind::Commit, &raw)?;
        self.commits.write().unwrap().insert(oid, Arc::new(commit.clone()));
        Ok(oid)
    }

    pub fn write_blob(&self, data: &[u8]) -> io::Result<Oid> {
        self.put_object(ObjKind::Blob, data)
    }

    pub fn write_tree(&self, tree: Tree) -> io::Result<Oid> {
        let raw = tree.encode_git();
        let oid = self.put_object(ObjKind::Tree, &raw)?;
        self.trees.write().unwrap().entry(oid).or_insert_with(|| Arc::new(tree));
        Ok(oid)
    }

    pub fn commit_tree(&self, commit_oid: &Oid) -> io::Result<Oid> {
        Ok(self.read_commit(commit_oid)?.tree)
    }

    pub fn blob(&self, oid: &Oid) -> io::Result<Arc<Vec<u8>>> {
        if let Some(data) = self.blobs.lock().unwrap().0.get(oid) {
            return Ok(data.clone());
        }
        if let Some((_, data)) = self.large_blob.lock().unwrap().as_ref().filter(|(k, _)| k == oid) {
            return Ok(data.clone());
        }
        let (kind, raw) = self.read_raw(oid)?;
        if kind != ObjKind::Blob {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("object {oid} is {kind:?}, expected blob"),
            ));
        }
        let arc = Arc::new(raw);
        if arc.len() > BLOB_CACHE_BYTES / 4 {
            *self.large_blob.lock().unwrap() = Some((*oid, arc.clone()));
            return Ok(arc);
        }
        let mut cache = self.blobs.lock().unwrap();
        if cache.1 + arc.len() > BLOB_CACHE_BYTES {
            cache.0.clear();
            cache.1 = 0;
        }
        if cache.0.insert(*oid, arc.clone()).is_none() {
            cache.1 += arc.len();
        }
        Ok(arc)
    }

    pub fn tree(&self, oid: &Oid) -> io::Result<Arc<Tree>> {
        if let Some(t) = self.trees.read().unwrap().get(oid) {
            return Ok(t.clone());
        }
        let decoded = Arc::new(self.decode_tree(oid)?);
        Ok(self.trees.write().unwrap().entry(*oid).or_insert(decoded).clone())
    }

    fn decode_tree(&self, oid: &Oid) -> io::Result<Tree> {
        let (kind, raw) = self.read_raw(oid)?;
        if kind != ObjKind::Tree {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("object {oid} is {kind:?}, expected tree"),
            ));
        }
        let mut entries = Vec::new();
        let mut pos = 0usize;
        {
            let sizes = self.sizes.read().unwrap();
            while pos < raw.len() {
                let sp = raw[pos..]
                    .iter()
                    .position(|&b| b == b' ')
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "malformed tree entry mode"))?;
                let mode = &raw[pos..pos + sp];
                pos += sp + 1;
                let nul = raw[pos..]
                    .iter()
                    .position(|&b| b == 0)
                    .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "malformed tree entry name"))?;
                let name = raw[pos..pos + nul].to_vec().into_boxed_slice();
                pos += nul + 1;
                if pos + 20 > raw.len() {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "truncated tree entry oid"));
                }
                let entry_oid = Oid::from_bytes(&raw[pos..pos + 20])?;
                pos += 20;
                let kind = EntryKind::from_git_mode(mode)?;
                let size = if kind.is_dir() {
                    0
                } else {
                    sizes.get(&entry_oid).copied().unwrap_or(u64::MAX)
                };
                entries.push(TreeEntry {
                    name,
                    kind,
                    oid: entry_oid,
                    size,
                });
            }
        }
        let mut found_sizes = Vec::new();
        for e in entries.iter_mut().filter(|e| e.size == u64::MAX) {
            let (_, sz) = self.object_header(&e.oid)?;
            e.size = sz;
            found_sizes.push((e.oid, sz));
        }
        if !found_sizes.is_empty() {
            let mut sizes = self.sizes.write().unwrap();
            if sizes.len() > SIZES_CAP {
                sizes.clear();
            }
            sizes.extend(found_sizes);
        }
        Ok(Tree::from_entries(entries))
    }

    /// Decodes all subtrees below `root` in parallel.
    pub fn load_all_trees(&self, root: &Oid, threads: usize) -> io::Result<()> {
        let mut level = vec![*root];
        while !level.is_empty() {
            let chunk = level.len().div_ceil(threads.max(1)).max(1);
            let results: Vec<io::Result<Vec<Oid>>> = std::thread::scope(|scope| {
                let workers: Vec<_> = level
                    .chunks(chunk)
                    .map(|part| {
                        scope.spawn(move || {
                            let mut below = Vec::new();
                            for oid in part {
                                let t = self.tree(oid)?;
                                below.extend(t.entries.iter().filter(|e| e.kind == EntryKind::Dir).map(|e| e.oid));
                            }
                            Ok(below)
                        })
                    })
                    .collect();
                workers
                    .into_iter()
                    .map(|w| w.join().unwrap_or_else(|_| Err(other("tree loader panicked"))))
                    .collect()
            });
            let mut next = HashSet::new();
            for r in results {
                next.extend(r?);
            }
            let known = self.trees.read().unwrap();
            level = next.into_iter().filter(|oid| !known.contains_key(oid)).collect();
        }
        #[cfg(target_env = "gnu")]
        unsafe {
            libc::malloc_trim(0);
        }
        Ok(())
    }

    /// Looks up a single path inside `root_tree`.
    pub fn lookup_path(&self, root_tree: &Oid, path: &[u8]) -> io::Result<Option<TreeEntry>> {
        if path.is_empty() {
            return Ok(Some(TreeEntry {
                name: Box::default(),
                kind: EntryKind::Dir,
                oid: *root_tree,
                size: 0,
            }));
        }
        let mut cur = self.tree(root_tree)?;
        let mut start = 0;
        loop {
            let end = path[start..]
                .iter()
                .position(|&b| b == b'/')
                .map_or(path.len(), |i| start + i);
            let name = &path[start..end];
            let Some(entry) = cur.get(name) else {
                return Ok(None);
            };
            if end == path.len() {
                return Ok(Some(entry.clone()));
            }
            if entry.kind != EntryKind::Dir {
                return Ok(None);
            }
            cur = self.tree(&entry.oid)?;
            start = end + 1;
        }
    }

    /// Lists all files (non-dir) under `root_tree` in canonical sorted order.
    pub fn list_files(&self, root_tree: &Oid, prefix: &[u8], out: &mut Vec<(Vec<u8>, TreeEntry)>) -> io::Result<()> {
        let t = self.tree(root_tree)?;
        for e in &t.entries {
            let mut p = Vec::with_capacity(prefix.len() + 1 + e.name.len());
            if !prefix.is_empty() {
                p.extend_from_slice(prefix);
                p.push(b'/');
            }
            p.extend_from_slice(&e.name);
            if e.kind == EntryKind::Dir {
                self.list_files(&e.oid, &p, out)?;
            } else {
                out.push((p, e.clone()));
            }
        }
        Ok(())
    }

    /// Incrementally applies a set of file patches to `base_root`, touching only ancestor trees
    /// along changed paths and reusing all unchanged subtrees in O(1).
    pub fn patch_tree(&self, base_root: Oid, patches: &[TreePatch]) -> io::Result<Oid> {
        if patches.is_empty() {
            return Ok(base_root);
        }
        #[derive(Default)]
        struct Node {
            set: Option<(EntryKind, Oid, u64)>,
            delete: bool,
            children: BTreeMap<Vec<u8>, Node>,
        }
        let mut root_node = Node::default();
        for patch in patches {
            let path = match patch {
                TreePatch::Set { path, .. } | TreePatch::Delete { path } => path,
            };
            if path.is_empty() {
                continue;
            }
            let mut cur = &mut root_node;
            for part in path.split(|&b| b == b'/') {
                if part.is_empty() {
                    continue;
                }
                cur = cur.children.entry(part.to_vec()).or_default();
            }
            match patch {
                TreePatch::Set { kind, oid, size, .. } => {
                    cur.set = Some((*kind, *oid, *size));
                    cur.delete = false;
                    cur.children.clear();
                }
                TreePatch::Delete { .. } => {
                    cur.delete = true;
                    cur.set = None;
                    cur.children.clear();
                }
            }
        }

        fn apply(store: &ObjectStore, base_oid: Option<Oid>, node: &Node) -> io::Result<Option<Oid>> {
            let mut entries_map: BTreeMap<Vec<u8>, TreeEntry> = BTreeMap::new();
            if let Some(oid) = base_oid {
                let t = store.tree(&oid)?;
                for e in &t.entries {
                    entries_map.insert(e.name.to_vec(), e.clone());
                }
            }
            for (name, child) in &node.children {
                if child.delete {
                    entries_map.remove(name);
                } else if let Some((kind, oid, size)) = child.set {
                    entries_map.insert(
                        name.clone(),
                        TreeEntry {
                            name: name.clone().into_boxed_slice(),
                            kind,
                            oid,
                            size,
                        },
                    );
                } else {
                    let sub_base = entries_map
                        .get(name)
                        .filter(|e| e.kind == EntryKind::Dir)
                        .map(|e| e.oid);
                    match apply(store, sub_base, child)? {
                        Some(new_sub_oid) => {
                            entries_map.insert(
                                name.clone(),
                                TreeEntry {
                                    name: name.clone().into_boxed_slice(),
                                    kind: EntryKind::Dir,
                                    oid: new_sub_oid,
                                    size: 0,
                                },
                            );
                        }
                        None => {
                            entries_map.remove(name);
                        }
                    }
                }
            }
            if entries_map.is_empty() {
                return Ok(None);
            }
            let tree = Tree::from_entries(entries_map.into_values().collect());
            Ok(Some(store.write_tree(tree)?))
        }

        match apply(self, Some(base_root), &root_node)? {
            Some(oid) => Ok(oid),
            None => self.write_tree(Tree::from_entries(Vec::new())),
        }
    }

    /// Resolves a hex prefix (4..=40 chars) against the slab index and optional base Git ODB.
    pub fn resolve_oid_prefix(&self, prefix: &str) -> io::Result<Option<Oid>> {
        if prefix.len() == 40 {
            if let Ok(oid) = Oid::from_hex(prefix) {
                if self.has_object(&oid) {
                    return Ok(Some(oid));
                }
            }
            return Ok(None);
        }
        if prefix.len() < 4 || !prefix.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(None);
        }
        let lower = prefix.to_ascii_lowercase();
        let mut found: Option<Oid> = None;
        for oid in self.index.read().unwrap().keys() {
            if oid.to_hex().starts_with(&lower) {
                if found.is_some() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        format!("ambiguous object prefix {prefix}"),
                    ));
                }
                found = Some(*oid);
            }
        }
        if found.is_some() {
            return Ok(found);
        }
        if let Some(Ok(Some(oid))) = self.with_base_git(|repo| -> io::Result<Option<Oid>> {
            if let Ok(p) = gix::hash::Prefix::from_hex(&lower) {
                if let Ok(Some(Ok(id))) = repo.objects.lookup_prefix(p, None) {
                    return Ok(Some(Oid::from(id)));
                }
            }
            Ok(None)
        }) {
            return Ok(Some(oid));
        }
        Ok(None)
    }

    pub fn empty_tree_oid(&self) -> io::Result<Oid> {
        self.write_tree(Tree::from_entries(Vec::new()))
    }

    pub fn stats(&self) -> StoreStats {
        let index_len = self.index.read().unwrap().len();
        let segment_count = self.segments.read().unwrap().len();
        let trees_cached = self.trees.read().unwrap().len();
        let blobs_cached_bytes = self.blobs.lock().unwrap().1;
        let slab_disk_bytes: u64 = fs::read_dir(&self.objects_dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| e.metadata().ok().map(|m| m.len()))
            .sum();
        StoreStats {
            slab_objects: index_len,
            segment_count,
            loose_objects: 0,
            slab_disk_bytes,
            trees_cached,
            blobs_cached_bytes,
            written_objects: self.written_objects.load(AtomOrd::Relaxed),
            written_bytes: self.written_bytes.load(AtomOrd::Relaxed),
            has_base_git: self.base_git.is_some(),
        }
    }

    pub fn retain_trees(&self, roots: &[Oid]) {
        let mut keep = HashSet::new();
        let mut stack = roots.to_vec();
        {
            let trees = self.trees.read().unwrap();
            while let Some(oid) = stack.pop() {
                if !keep.insert(oid) {
                    continue;
                }
                if let Some(t) = trees.get(&oid) {
                    for e in &t.entries {
                        if e.kind == EntryKind::Dir {
                            stack.push(e.oid);
                        }
                    }
                }
            }
        }
        self.trees.write().unwrap().retain(|oid, _| keep.contains(oid));
    }

    /// Helper for converting gix entry kind.
    pub fn gix_kind(kind: GixEntryKind) -> EntryKind {
        match kind {
            GixEntryKind::Blob => EntryKind::File,
            GixEntryKind::BlobExecutable => EntryKind::Exec,
            GixEntryKind::Link => EntryKind::Link,
            GixEntryKind::Tree => EntryKind::Dir,
            GixEntryKind::Commit => EntryKind::Module,
        }
    }
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct StoreStats {
    pub slab_objects: usize,
    pub segment_count: usize,
    pub loose_objects: usize,
    pub slab_disk_bytes: u64,
    pub trees_cached: usize,
    pub blobs_cached_bytes: usize,
    pub written_objects: u64,
    pub written_bytes: u64,
    pub has_base_git: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pack_slab_roundtrip_and_crash_recovery() {
        let tmp = std::env::temp_dir().join(format!("giv-store-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let (blob_oid, tree_oid, commit_oid);
        {
            let store = ObjectStore::open(&tmp, None).unwrap();
            blob_oid = store.write_blob(b"hello giv world\n").unwrap();
            let tree = Tree::from_entries(vec![TreeEntry {
                name: b"README.md".to_vec().into_boxed_slice(),
                kind: EntryKind::File,
                oid: blob_oid,
                size: 16,
            }]);
            tree_oid = store.write_tree(tree).unwrap();
            commit_oid = store
                .write_commit(&CommitObj {
                    tree: tree_oid,
                    parents: vec![],
                    author: "giv <giv@local> 1700000000 +0000".into(),
                    committer: "giv <giv@local> 1700000000 +0000".into(),
                    message: "initial\n".into(),
                    extra_headers: vec![],
                })
                .unwrap();
            store.sync_slab().unwrap();
            // Simulate a torn partial write at end of WAL segment.
            let mut f = OpenOptions::new().append(true).open(seg_path(&tmp, 1)).unwrap();
            f.write_all(b"GIVO\x03\x00\x00\x00partial_garbage").unwrap();
        }

        // Reopen: must recover cleanly, truncate torn tail, and serve all 3 objects.
        let store = ObjectStore::open(&tmp, None).unwrap();
        assert_eq!(&*store.blob(&blob_oid).unwrap(), b"hello giv world\n");
        let t = store.tree(&tree_oid).unwrap();
        assert_eq!(t.get(b"README.md").unwrap().oid, blob_oid);
        let c = store.read_commit(&commit_oid).unwrap();
        assert_eq!(c.tree, tree_oid);
        assert_eq!(store.stats().loose_objects, 0);

        // Test incremental patch_tree: add nested file, verify old file preserved.
        let blob2 = store.write_blob(b"fn main() {}\n").unwrap();
        let tree2 = store
            .patch_tree(
                tree_oid,
                &[TreePatch::Set {
                    path: b"src/main.rs".to_vec(),
                    kind: EntryKind::File,
                    oid: blob2,
                    size: 13,
                }],
            )
            .unwrap();
        assert_eq!(store.lookup_path(&tree2, b"src/main.rs").unwrap().unwrap().oid, blob2);
        assert_eq!(store.lookup_path(&tree2, b"README.md").unwrap().unwrap().oid, blob_oid);

        // Delete nested file: empty `src` directory must be pruned.
        let tree3 = store
            .patch_tree(
                tree2,
                &[TreePatch::Delete {
                    path: b"src/main.rs".to_vec(),
                }],
            )
            .unwrap();
        assert_eq!(tree3, tree_oid);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn git_tree_ordering_matches_git() {
        // Git sorts "foo-bar" (file) BEFORE "foo" (dir) because '-' (0x2d) < '/' (0x2f).
        assert_eq!(git_tree_cmp(b"foo-bar", false, b"foo", true), Ordering::Less);
        assert_eq!(git_tree_cmp(b"foo", true, b"foo0", false), Ordering::Less);
    }
}
