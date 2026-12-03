//! Git-compatible 20-byte SHA-1 object IDs and stable Change/Snapshot IDs.

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use sha1::{Digest, Sha1};
use std::fmt;
use std::io;
use std::str::FromStr;

/// A canonical 20-byte Git SHA-1 object ID (blob, tree, or commit).
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Default)]
pub struct Oid(pub [u8; 20]);

impl Oid {
    pub const ZERO: Oid = Oid([0u8; 20]);

    pub fn is_zero(&self) -> bool {
        self.0 == [0u8; 20]
    }

    pub fn as_bytes(&self) -> &[u8; 20] {
        &self.0
    }

    pub fn from_bytes(bytes: &[u8]) -> io::Result<Oid> {
        let arr: [u8; 20] = bytes
            .try_into()
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "oid must be 20 bytes"))?;
        Ok(Oid(arr))
    }

    pub fn from_hex(hex: &str) -> io::Result<Oid> {
        let b = hex.as_bytes();
        if b.len() != 40 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("invalid hex oid length {}: {hex}", b.len()),
            ));
        }
        let mut out = [0u8; 20];
        for i in 0..20 {
            let hi = hex_val(b[2 * i])?;
            let lo = hex_val(b[2 * i + 1])?;
            out[i] = (hi << 4) | lo;
        }
        Ok(Oid(out))
    }

    pub fn to_hex(&self) -> String {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut s = String::with_capacity(40);
        for &byte in &self.0 {
            s.push(HEX[(byte >> 4) as usize] as char);
            s.push(HEX[(byte & 0x0f) as usize] as char);
        }
        s
    }

    pub fn short(&self, len: usize) -> String {
        let hex = self.to_hex();
        hex[..len.min(40)].to_string()
    }

    /// Computes canonical Git object SHA-1: `"<kind> <len>\0<payload>"`.
    pub fn hash_git_object(kind: ObjKind, data: &[u8]) -> Oid {
        let mut hasher = Sha1::new();
        hasher.update(kind.git_name().as_bytes());
        hasher.update(b" ");
        hasher.update(data.len().to_string().as_bytes());
        hasher.update(b"\0");
        hasher.update(data);
        let digest = hasher.finalize();
        let mut out = [0u8; 20];
        out.copy_from_slice(&digest);
        Oid(out)
    }
}

fn hex_val(c: u8) -> io::Result<u8> {
    match c {
        b'0'..=b'9' => Ok(c - b'0'),
        b'a'..=b'f' => Ok(c - b'a' + 10),
        b'A'..=b'F' => Ok(c - b'A' + 10),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("invalid hex char '{}'", c as char),
        )),
    }
}

impl fmt::Display for Oid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_hex())
    }
}

impl fmt::Debug for Oid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Oid({})", self.short(12))
    }
}

impl FromStr for Oid {
    type Err = io::Error;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Oid::from_hex(s)
    }
}

impl From<gix::ObjectId> for Oid {
    fn from(id: gix::ObjectId) -> Self {
        let mut out = [0u8; 20];
        out.copy_from_slice(id.as_bytes());
        Oid(out)
    }
}

impl From<Oid> for gix::ObjectId {
    fn from(id: Oid) -> Self {
        gix::ObjectId::Sha1(id.0)
    }
}

impl Serialize for Oid {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_hex())
    }
}

impl<'de> Deserialize<'de> for Oid {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let s = String::deserialize(deserializer)?;
        Oid::from_hex(&s).map_err(serde::de::Error::custom)
    }
}

/// Git object types stored in giv's pack-only segments.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(u8)]
pub enum ObjKind {
    Commit = 1,
    Tree = 2,
    Blob = 3,
    Tag = 4,
}

impl ObjKind {
    pub fn from_u8(v: u8) -> io::Result<ObjKind> {
        match v {
            1 => Ok(ObjKind::Commit),
            2 => Ok(ObjKind::Tree),
            3 => Ok(ObjKind::Blob),
            4 => Ok(ObjKind::Tag),
            _ => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unknown object kind {v}"),
            )),
        }
    }

    pub fn git_name(self) -> &'static str {
        match self {
            ObjKind::Commit => "commit",
            ObjKind::Tree => "tree",
            ObjKind::Blob => "blob",
            ObjKind::Tag => "tag",
        }
    }

    /// Standard Git packfile object type number (1=commit, 2=tree, 3=blob, 4=tag).
    pub fn git_pack_type(self) -> u8 {
        self as u8
    }
}

/// Generates a deterministic short ID with prefix (e.g. `snap_<16hex>` or `chg_<16hex>`).
pub fn make_id(prefix: &str, seed_parts: &[&[u8]]) -> String {
    let mut hasher = Sha1::new();
    hasher.update(prefix.as_bytes());
    hasher.update(b"\0");
    for part in seed_parts {
        hasher.update((part.len() as u64).to_le_bytes());
        hasher.update(part);
    }
    let d = hasher.finalize();
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(prefix.len() + 1 + 16);
    out.push_str(prefix);
    out.push('_');
    for &b in &d[..8] {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}
