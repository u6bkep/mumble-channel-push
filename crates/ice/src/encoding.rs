//! Ice data encoding (version 1.1, with the few 1.0 differences needed to
//! read what a 1.0 peer might send). Little-endian throughout.
//!
//! Reference: "Data Encoding" chapter of the Ice manual. Only what Mumble's
//! slice needs is implemented: primitives, strings, sequences, dictionaries,
//! enums, structs (by composition), proxies, member-less exceptions, and class
//! instances in the compact format (no indirection tables, no shared instances).

use std::collections::HashMap;

use crate::error::{IceError, UserException};
use crate::protocol::Identity;

pub type Encoding = (u8, u8);
pub const ENCODING_1_0: Encoding = (1, 0);
pub const ENCODING_1_1: Encoding = (1, 1);

type Result<T> = std::result::Result<T, IceError>;

// ---------------------------------------------------------------------------
// OutputStream
// ---------------------------------------------------------------------------

/// Append-only byte buffer with Ice encoders. Always writes encoding 1.1.
#[derive(Debug, Default, Clone)]
pub struct OutputStream {
    buf: Vec<u8>,
}

impl OutputStream {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_capacity(n: usize) -> Self {
        Self {
            buf: Vec::with_capacity(n),
        }
    }

    pub fn into_bytes(self) -> Vec<u8> {
        self.buf
    }

    pub fn as_slice(&self) -> &[u8] {
        &self.buf
    }

    pub fn len(&self) -> usize {
        self.buf.len()
    }

    pub fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }

    pub fn write_raw(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }

    pub fn write_u8(&mut self, v: u8) {
        self.buf.push(v);
    }

    pub fn write_bool(&mut self, v: bool) {
        self.buf.push(v as u8);
    }

    pub fn write_i16(&mut self, v: i16) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    pub fn write_i32(&mut self, v: i32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    pub fn write_i64(&mut self, v: i64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    pub fn write_f32(&mut self, v: f32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    pub fn write_f64(&mut self, v: f64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    /// Ice "size": one byte if < 255, else 0xFF followed by an i32.
    pub fn write_size(&mut self, n: usize) {
        if n < 255 {
            self.buf.push(n as u8);
        } else {
            self.buf.push(255);
            self.write_i32(n as i32);
        }
    }

    pub fn write_string(&mut self, s: &str) {
        self.write_size(s.len());
        self.buf.extend_from_slice(s.as_bytes());
    }

    pub fn write_byte_seq(&mut self, b: &[u8]) {
        self.write_size(b.len());
        self.buf.extend_from_slice(b);
    }

    pub fn write_seq<T>(&mut self, items: &[T], mut f: impl FnMut(&mut Self, &T)) {
        self.write_size(items.len());
        for it in items {
            f(self, it);
        }
    }

    pub fn write_i32_seq(&mut self, items: &[i32]) {
        self.write_seq(items, |o, v| o.write_i32(*v));
    }

    pub fn write_string_seq(&mut self, items: &[String]) {
        self.write_seq(items, |o, v| o.write_string(v));
    }

    pub fn write_dict<K, V, I>(
        &mut self,
        items: I,
        mut fk: impl FnMut(&mut Self, &K),
        mut fv: impl FnMut(&mut Self, &V),
    ) where
        I: ExactSizeIterator<Item = (K, V)>,
    {
        self.write_size(items.len());
        for (k, v) in items {
            fk(self, &k);
            fv(self, &v);
        }
    }

    pub fn write_string_dict(&mut self, map: &HashMap<String, String>) {
        self.write_dict(
            map.iter(),
            |o, k| o.write_string(k),
            |o, v| o.write_string(v),
        );
    }

    /// Enums are encoded as a size in 1.1.
    pub fn write_enum(&mut self, v: i32) {
        self.write_size(v as usize);
    }

    /// Begin an encapsulation (encoding 1.1). Returns a handle for `end_encaps`.
    pub fn start_encaps(&mut self) -> usize {
        let start = self.buf.len();
        self.write_i32(0); // size placeholder
        self.write_u8(ENCODING_1_1.0);
        self.write_u8(ENCODING_1_1.1);
        start
    }

    pub fn end_encaps(&mut self, start: usize) {
        let size = (self.buf.len() - start) as i32;
        self.buf[start..start + 4].copy_from_slice(&size.to_le_bytes());
    }

    /// An empty encapsulation: 6 bytes.
    pub fn write_empty_encaps(&mut self) {
        let s = self.start_encaps();
        self.end_encaps(s);
    }

    pub fn write_identity(&mut self, id: &Identity) {
        self.write_string(&id.name);
        self.write_string(&id.category);
    }

    /// Encode a proxy (encoding 1.1). `None` is the nil proxy.
    pub fn write_proxy(&mut self, p: Option<&ProxyData>) {
        match p {
            None => {
                self.write_identity(&Identity::default());
            }
            Some(p) => {
                self.write_identity(&p.identity);
                self.write_string_seq(&p.facet);
                self.write_u8(p.mode);
                self.write_bool(p.secure);
                self.write_u8(p.protocol.0);
                self.write_u8(p.protocol.1);
                self.write_u8(p.encoding.0);
                self.write_u8(p.encoding.1);
                self.write_size(p.endpoints.len());
                for ep in &p.endpoints {
                    self.write_endpoint(ep);
                }
                if p.endpoints.is_empty() {
                    self.write_string(&p.adapter_id);
                }
            }
        }
    }

    fn write_endpoint(&mut self, ep: &Endpoint) {
        match ep {
            Endpoint::Tcp {
                host,
                port,
                timeout,
                compress,
            } => {
                self.write_i16(ENDPOINT_TCP);
                let s = self.start_encaps();
                self.write_string(host);
                self.write_i32(*port);
                self.write_i32(*timeout);
                self.write_bool(*compress);
                self.end_encaps(s);
            }
            Endpoint::Other { kind, raw } => {
                self.write_i16(*kind);
                self.write_raw(raw);
            }
        }
    }

    /// Encode a member-less user exception chain (most-derived first), for
    /// a reply with status `UserException`. Slice sizes are included so
    /// peers can skip slices they don't know.
    pub fn write_exception_chain(&mut self, type_ids: &[&str]) {
        let n = type_ids.len();
        for (i, tid) in type_ids.iter().enumerate() {
            let mut flags = FLAG_HAS_SLICE_SIZE;
            if i + 1 == n {
                flags |= FLAG_IS_LAST_SLICE;
            }
            self.write_u8(flags);
            self.write_string(tid);
            self.write_i32(4); // slice size: just the size field itself
        }
    }
}

// ---------------------------------------------------------------------------
// InputStream
// ---------------------------------------------------------------------------

/// Cursor over a byte slice with Ice decoders. Tracks the encoding of the
/// current encapsulation and the per-encapsulation type-id table used by
/// class/exception slices.
#[derive(Debug)]
pub struct InputStream<'a> {
    buf: &'a [u8],
    pos: usize,
    encoding: Encoding,
    /// Type ids seen in this encapsulation, index = position+1.
    type_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct EncapsHandle {
    end: usize,
    prev_encoding: Encoding,
}

impl<'a> InputStream<'a> {
    pub fn new(buf: &'a [u8]) -> Self {
        Self {
            buf,
            pos: 0,
            encoding: ENCODING_1_1,
            type_ids: Vec::new(),
        }
    }

    pub fn with_encoding(buf: &'a [u8], encoding: Encoding) -> Self {
        Self {
            buf,
            pos: 0,
            encoding,
            type_ids: Vec::new(),
        }
    }

    pub fn encoding(&self) -> Encoding {
        self.encoding
    }

    pub fn position(&self) -> usize {
        self.pos
    }

    pub fn remaining(&self) -> usize {
        self.buf.len() - self.pos
    }

    pub fn rest(&self) -> &'a [u8] {
        &self.buf[self.pos..]
    }

    fn need(&self, n: usize) -> Result<()> {
        if self.remaining() < n {
            Err(IceError::protocol(format!(
                "unexpected end of data: need {n} bytes at offset {}, have {}",
                self.pos,
                self.remaining()
            )))
        } else {
            Ok(())
        }
    }

    pub fn read_raw(&mut self, n: usize) -> Result<&'a [u8]> {
        self.need(n)?;
        let s = &self.buf[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }

    pub fn skip(&mut self, n: usize) -> Result<()> {
        self.need(n)?;
        self.pos += n;
        Ok(())
    }

    pub fn read_u8(&mut self) -> Result<u8> {
        self.need(1)?;
        let v = self.buf[self.pos];
        self.pos += 1;
        Ok(v)
    }

    pub fn read_bool(&mut self) -> Result<bool> {
        Ok(self.read_u8()? != 0)
    }

    pub fn read_i16(&mut self) -> Result<i16> {
        let b = self.read_raw(2)?;
        Ok(i16::from_le_bytes([b[0], b[1]]))
    }

    pub fn read_i32(&mut self) -> Result<i32> {
        let b = self.read_raw(4)?;
        Ok(i32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    pub fn read_i64(&mut self) -> Result<i64> {
        let b = self.read_raw(8)?;
        Ok(i64::from_le_bytes(b.try_into().unwrap()))
    }

    pub fn read_f32(&mut self) -> Result<f32> {
        let b = self.read_raw(4)?;
        Ok(f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    pub fn read_f64(&mut self) -> Result<f64> {
        let b = self.read_raw(8)?;
        Ok(f64::from_le_bytes(b.try_into().unwrap()))
    }

    pub fn read_size(&mut self) -> Result<usize> {
        let b = self.read_u8()?;
        if b < 255 {
            Ok(b as usize)
        } else {
            let n = self.read_i32()?;
            if n < 0 {
                return Err(IceError::protocol("negative size"));
            }
            Ok(n as usize)
        }
    }

    /// Read a size and check that at least `min_bytes_per_item * n` bytes
    /// remain, to reject absurd sizes before allocating.
    fn read_size_checked(&mut self, min_bytes_per_item: usize) -> Result<usize> {
        let n = self.read_size()?;
        if n.saturating_mul(min_bytes_per_item) > self.remaining() {
            return Err(IceError::protocol(format!(
                "sequence size {n} exceeds remaining data ({})",
                self.remaining()
            )));
        }
        Ok(n)
    }

    pub fn read_string(&mut self) -> Result<String> {
        let n = self.read_size_checked(1)?;
        let b = self.read_raw(n)?;
        String::from_utf8(b.to_vec())
            .map_err(|_| IceError::protocol("invalid UTF-8 in string"))
    }

    pub fn read_byte_seq(&mut self) -> Result<Vec<u8>> {
        let n = self.read_size_checked(1)?;
        Ok(self.read_raw(n)?.to_vec())
    }

    pub fn read_seq<T>(
        &mut self,
        min_bytes_per_item: usize,
        mut f: impl FnMut(&mut Self) -> Result<T>,
    ) -> Result<Vec<T>> {
        let n = self.read_size_checked(min_bytes_per_item)?;
        // Never trust a peer's count for pre-allocation.
        let mut v = Vec::with_capacity(n.min(PREALLOC_CAP));
        for _ in 0..n {
            v.push(f(self)?);
        }
        Ok(v)
    }

    pub fn read_i32_seq(&mut self) -> Result<Vec<i32>> {
        self.read_seq(4, |i| i.read_i32())
    }

    pub fn read_string_seq(&mut self) -> Result<Vec<String>> {
        self.read_seq(1, |i| i.read_string())
    }

    pub fn read_dict<K, V>(
        &mut self,
        min_bytes_per_item: usize,
        mut fk: impl FnMut(&mut Self) -> Result<K>,
        mut fv: impl FnMut(&mut Self) -> Result<V>,
    ) -> Result<Vec<(K, V)>> {
        let n = self.read_size_checked(min_bytes_per_item)?;
        let mut v = Vec::with_capacity(n.min(PREALLOC_CAP));
        for _ in 0..n {
            let k = fk(self)?;
            let val = fv(self)?;
            v.push((k, val));
        }
        Ok(v)
    }

    pub fn read_string_dict(&mut self) -> Result<HashMap<String, String>> {
        Ok(self
            .read_dict(2, |i| i.read_string(), |i| i.read_string())?
            .into_iter()
            .collect())
    }

    /// Read an enum value. `max_value` is the largest enumerator value, which
    /// decides the width under encoding 1.0.
    pub fn read_enum(&mut self, max_value: i32) -> Result<i32> {
        if self.encoding == ENCODING_1_0 {
            if max_value < 127 {
                Ok(self.read_u8()? as i32)
            } else if max_value < 32767 {
                Ok(self.read_i16()? as i32)
            } else {
                self.read_i32()
            }
        } else {
            let v = self.read_size()?;
            Ok(v as i32)
        }
    }

    /// Enter an encapsulation. Sets the encoding for the enclosed data and
    /// resets the type-id table. Call `end_encaps` with the handle to leave
    /// (skipping any unread trailing data).
    pub fn start_encaps(&mut self) -> Result<EncapsHandle> {
        let start = self.pos;
        let size = self.read_i32()?;
        if size < 6 {
            return Err(IceError::protocol(format!("bad encapsulation size {size}")));
        }
        let end = start + size as usize;
        if end > self.buf.len() {
            return Err(IceError::protocol("encapsulation exceeds buffer"));
        }
        let major = self.read_u8()?;
        let minor = self.read_u8()?;
        if major != 1 || minor > 1 {
            return Err(IceError::protocol(format!(
                "unsupported encoding {major}.{minor}"
            )));
        }
        let prev = self.encoding;
        self.encoding = (major, minor);
        self.type_ids.clear();
        Ok(EncapsHandle {
            end,
            prev_encoding: prev,
        })
    }

    pub fn end_encaps(&mut self, h: EncapsHandle) -> Result<()> {
        if self.pos > h.end {
            return Err(IceError::protocol("read past end of encapsulation"));
        }
        self.pos = h.end;
        self.encoding = h.prev_encoding;
        self.type_ids.clear();
        Ok(())
    }

    /// Skip an encapsulation without decoding it.
    pub fn skip_encaps(&mut self) -> Result<()> {
        let h = self.start_encaps()?;
        self.end_encaps(h)
    }

    pub fn read_identity(&mut self) -> Result<Identity> {
        let name = self.read_string()?;
        let category = self.read_string()?;
        Ok(Identity { name, category })
    }

    /// Decode a proxy. `Ok(None)` is the nil proxy.
    pub fn read_proxy(&mut self) -> Result<Option<ProxyData>> {
        let identity = self.read_identity()?;
        if identity.name.is_empty() {
            return Ok(None);
        }
        let facet = self.read_string_seq()?;
        let mode = self.read_u8()?;
        let secure = self.read_bool()?;
        let (protocol, encoding) = if self.encoding == ENCODING_1_0 {
            ((1, 0), ENCODING_1_0)
        } else {
            let p = (self.read_u8()?, self.read_u8()?);
            let e = (self.read_u8()?, self.read_u8()?);
            (p, e)
        };
        let n = self.read_size_checked(2)?;
        let mut endpoints = Vec::with_capacity(n.min(PREALLOC_CAP));
        for _ in 0..n {
            endpoints.push(self.read_endpoint()?);
        }
        let adapter_id = if n == 0 {
            self.read_string()?
        } else {
            String::new()
        };
        Ok(Some(ProxyData {
            identity,
            facet,
            mode,
            secure,
            protocol,
            encoding,
            endpoints,
            adapter_id,
        }))
    }

    fn read_endpoint(&mut self) -> Result<Endpoint> {
        let kind = self.read_i16()?;
        if kind == ENDPOINT_TCP {
            let h = self.start_encaps()?;
            let host = self.read_string()?;
            let port = self.read_i32()?;
            let timeout = self.read_i32()?;
            let compress = self.read_bool()?;
            self.end_encaps(h)?;
            Ok(Endpoint::Tcp {
                host,
                port,
                timeout,
                compress,
            })
        } else {
            // Keep the raw encapsulation so the proxy can be re-encoded.
            let start = self.pos;
            self.skip_encaps()?;
            Ok(Endpoint::Other {
                kind,
                raw: self.buf[start..self.pos].to_vec(),
            })
        }
    }

    // --- class and exception slices (encoding 1.1) -----------------------

    /// Read a class-instance marker. Returns `None` for nil, `Some(())` when
    /// an instance follows inline. References to earlier instances and
    /// indirection tables (sliced format) are not supported: Mumble never
    /// shares instances and uses the compact format.
    pub fn read_class_marker(&mut self) -> Result<Option<()>> {
        if self.encoding == ENCODING_1_0 {
            return Err(IceError::protocol(
                "class instances under encoding 1.0 are not supported",
            ));
        }
        let marker = self.read_size()?;
        match marker {
            0 => Ok(None),
            1 => Ok(Some(())),
            _ => Err(IceError::protocol(
                "shared class instances are not supported",
            )),
        }
    }

    /// Read a slice header (1.1). The caller then reads the slice's members
    /// and calls `end_slice` with the header.
    pub fn read_slice_header(&mut self) -> Result<SliceHeader> {
        let flags = self.read_u8()?;
        let type_id = match flags & 0x03 {
            FLAG_HAS_TYPE_ID_STRING => {
                let s = self.read_string()?;
                self.type_ids.push(s.clone());
                s
            }
            FLAG_HAS_TYPE_ID_INDEX => {
                let idx = self.read_size()?;
                self.type_ids
                    .get(idx.wrapping_sub(1))
                    .cloned()
                    .ok_or_else(|| IceError::protocol(format!("bad type id index {idx}")))?
            }
            FLAG_HAS_TYPE_ID_COMPACT => {
                let id = self.read_size()?;
                format!("compact:{id}")
            }
            _ => {
                return Err(IceError::protocol("slice without type id"));
            }
        };
        let has_optional = flags & FLAG_HAS_OPTIONAL_MEMBERS != 0;
        let has_indirection = flags & FLAG_HAS_INDIRECTION_TABLE != 0;
        let size = if flags & FLAG_HAS_SLICE_SIZE != 0 {
            let s = self.read_i32()?;
            if s < 4 {
                return Err(IceError::protocol("bad slice size"));
            }
            Some(s as usize)
        } else {
            None
        };
        let last = flags & FLAG_IS_LAST_SLICE != 0;
        Ok(SliceHeader {
            type_id,
            has_optional,
            has_indirection,
            size,
            start: self.pos,
            last,
        })
    }

    /// Finish a slice after its known members have been read: skip optional
    /// members and verify the slice size if present.
    pub fn end_slice(&mut self, h: &SliceHeader) -> Result<()> {
        if h.has_optional {
            self.skip_optionals()?;
        }
        if h.has_indirection {
            return Err(IceError::protocol(
                "sliced-format indirection tables are not supported",
            ));
        }
        if let Some(size) = h.size {
            // size counts from the size field itself (4 bytes before start)
            let expected_end = h.start - 4 + size;
            if self.pos != expected_end {
                return Err(IceError::protocol(format!(
                    "slice {} size mismatch: at {}, expected {}",
                    h.type_id, self.pos, expected_end
                )));
            }
        }
        Ok(())
    }

    /// Skip a slice whose members we don't know. Only possible when the
    /// slice carries its size.
    pub fn skip_slice(&mut self, h: &SliceHeader) -> Result<()> {
        match h.size {
            Some(size) => {
                let end = h.start - 4 + size;
                if end < self.pos || end > self.buf.len() {
                    return Err(IceError::protocol("bad slice size"));
                }
                self.pos = end;
                Ok(())
            }
            None => Err(IceError::protocol(format!(
                "cannot skip unknown slice {} (no slice size)",
                h.type_id
            ))),
        }
    }

    fn skip_optionals(&mut self) -> Result<()> {
        loop {
            let b = self.read_u8()?;
            if b == OPTIONAL_END_MARKER {
                return Ok(());
            }
            let format = b & 0x07;
            let mut tag = (b >> 3) as usize;
            if tag == 30 {
                tag = self.read_size()?;
            }
            let _ = tag;
            match format {
                0 => self.skip(1)?,
                1 => self.skip(2)?,
                2 => self.skip(4)?,
                3 => self.skip(8)?,
                4 => {
                    self.read_size()?;
                }
                5 => {
                    let n = self.read_size()?;
                    self.skip(n)?;
                }
                6 => {
                    let n = self.read_i32()?;
                    if n < 0 {
                        return Err(IceError::protocol("negative optional size"));
                    }
                    self.skip(n as usize)?;
                }
                _ => {
                    return Err(IceError::protocol(
                        "optional class members are not supported",
                    ))
                }
            }
        }
    }

    /// Decode a user exception payload (the contents of a reply
    /// encapsulation with status `UserException`), assuming every slice is
    /// member-less or carries a slice size. Returns the type-id chain.
    pub fn read_exception_chain(&mut self) -> Result<UserException> {
        if self.encoding == ENCODING_1_0 {
            // 1.0: bool usesClasses, then slices of (string typeId, int size, members)
            let _uses_classes = self.read_bool()?;
            let mut ids = Vec::new();
            while self.remaining() > 0 {
                let tid = self.read_string()?;
                let size = self.read_i32()?;
                if size < 4 {
                    return Err(IceError::protocol("bad 1.0 slice size"));
                }
                self.skip(size as usize - 4)?;
                ids.push(tid);
            }
            return Ok(UserException { type_ids: ids });
        }
        let mut ids = Vec::new();
        loop {
            let h = self.read_exception_slice_header()?;
            ids.push(h.type_id.clone());
            if h.size.is_some() {
                self.skip_slice(&h)?;
            } else if h.has_optional {
                self.skip_optionals()?;
            }
            if h.last {
                break;
            }
        }
        Ok(UserException { type_ids: ids })
    }

    /// Exception slices differ from class slices: the type id is always a
    /// bare string and the type-id flag bits are left clear.
    pub fn read_exception_slice_header(&mut self) -> Result<SliceHeader> {
        let flags = self.read_u8()?;
        let type_id = self.read_string()?;
        let has_optional = flags & FLAG_HAS_OPTIONAL_MEMBERS != 0;
        let has_indirection = flags & FLAG_HAS_INDIRECTION_TABLE != 0;
        let size = if flags & FLAG_HAS_SLICE_SIZE != 0 {
            let s = self.read_i32()?;
            if s < 4 {
                return Err(IceError::protocol("bad slice size"));
            }
            Some(s as usize)
        } else {
            None
        };
        Ok(SliceHeader {
            type_id,
            has_optional,
            has_indirection,
            size,
            start: self.pos,
            last: flags & FLAG_IS_LAST_SLICE != 0,
        })
    }
}

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

/// Upper bound on speculative pre-allocation from a peer-supplied count.
const PREALLOC_CAP: usize = 1024;

pub const FLAG_HAS_TYPE_ID_STRING: u8 = 1;
pub const FLAG_HAS_TYPE_ID_INDEX: u8 = 2;
pub const FLAG_HAS_TYPE_ID_COMPACT: u8 = 3;
pub const FLAG_HAS_OPTIONAL_MEMBERS: u8 = 4;
pub const FLAG_HAS_INDIRECTION_TABLE: u8 = 8;
pub const FLAG_HAS_SLICE_SIZE: u8 = 16;
pub const FLAG_IS_LAST_SLICE: u8 = 32;
pub const OPTIONAL_END_MARKER: u8 = 0xFF;

pub const ENDPOINT_TCP: i16 = 1;
pub const ENDPOINT_SSL: i16 = 2;

#[derive(Debug, Clone)]
pub struct SliceHeader {
    pub type_id: String,
    pub has_optional: bool,
    pub has_indirection: bool,
    /// Slice size including its own 4-byte field, if present.
    pub size: Option<usize>,
    /// Offset of the first member byte.
    pub start: usize,
    pub last: bool,
}

/// Proxy mode byte.
pub const MODE_TWOWAY: u8 = 0;
pub const MODE_ONEWAY: u8 = 1;
pub const MODE_BATCH_ONEWAY: u8 = 2;
pub const MODE_DATAGRAM: u8 = 3;
pub const MODE_BATCH_DATAGRAM: u8 = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Endpoint {
    Tcp {
        host: String,
        port: i32,
        timeout: i32,
        compress: bool,
    },
    /// Any other endpoint type, kept as its raw encapsulation bytes.
    Other { kind: i16, raw: Vec<u8> },
}

/// The wire representation of a proxy: identity plus addressing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProxyData {
    pub identity: Identity,
    pub facet: Vec<String>,
    pub mode: u8,
    pub secure: bool,
    pub protocol: (u8, u8),
    pub encoding: Encoding,
    pub endpoints: Vec<Endpoint>,
    pub adapter_id: String,
}

impl ProxyData {
    /// A direct TCP proxy to `identity` at `host:port`.
    pub fn tcp(identity: Identity, host: impl Into<String>, port: u16) -> Self {
        Self {
            identity,
            facet: Vec::new(),
            mode: MODE_TWOWAY,
            secure: false,
            protocol: (1, 0),
            encoding: ENCODING_1_1,
            endpoints: vec![Endpoint::Tcp {
                host: host.into(),
                port: port as i32,
                timeout: -1,
                compress: false,
            }],
            adapter_id: String::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn size_roundtrip() {
        let mut o = OutputStream::new();
        o.write_size(5);
        o.write_size(254);
        o.write_size(255);
        o.write_size(70000);
        assert_eq!(o.as_slice(), &[5, 254, 255, 255, 0, 0, 0, 255, 112, 17, 1, 0]);
        let mut i = InputStream::new(o.as_slice());
        assert_eq!(i.read_size().unwrap(), 5);
        assert_eq!(i.read_size().unwrap(), 254);
        assert_eq!(i.read_size().unwrap(), 255);
        assert_eq!(i.read_size().unwrap(), 70000);
        assert_eq!(i.remaining(), 0);
    }

    #[test]
    fn string_dict_encaps_roundtrip() {
        let mut o = OutputStream::new();
        let h = o.start_encaps();
        o.write_string("héllo");
        let mut m = HashMap::new();
        m.insert("secret".to_string(), "x".to_string());
        o.write_string_dict(&m);
        o.write_i32_seq(&[1, -2, 3]);
        o.write_enum(6);
        o.end_encaps(h);
        assert_eq!(
            i32::from_le_bytes(o.as_slice()[0..4].try_into().unwrap()) as usize,
            o.len()
        );
        let mut i = InputStream::new(o.as_slice());
        let h = i.start_encaps().unwrap();
        assert_eq!(i.encoding(), ENCODING_1_1);
        assert_eq!(i.read_string().unwrap(), "héllo");
        assert_eq!(i.read_string_dict().unwrap(), m);
        assert_eq!(i.read_i32_seq().unwrap(), vec![1, -2, 3]);
        assert_eq!(i.read_enum(6).unwrap(), 6);
        i.end_encaps(h).unwrap();
        assert_eq!(i.remaining(), 0);
    }

    #[test]
    fn proxy_roundtrip() {
        let p = ProxyData::tcp(Identity::new("callback-1", ""), "10.0.0.1", 40000);
        let mut o = OutputStream::new();
        o.write_proxy(Some(&p));
        o.write_proxy(None);
        let mut i = InputStream::new(o.as_slice());
        assert_eq!(i.read_proxy().unwrap(), Some(p));
        assert_eq!(i.read_proxy().unwrap(), None);
        assert_eq!(i.remaining(), 0);
    }

    #[test]
    fn exception_chain_roundtrip() {
        let mut o = OutputStream::new();
        o.write_exception_chain(&["::M::Derived", "::M::Base"]);
        let mut i = InputStream::new(o.as_slice());
        let e = i.read_exception_chain().unwrap();
        assert_eq!(e.type_ids, vec!["::M::Derived", "::M::Base"]);
        assert!(e.is_a("::M::Base"));
        assert_eq!(i.remaining(), 0);
    }

    #[test]
    fn exception_chain_without_slice_sizes() {
        // Compact format as murmur sends it: flags = string type id | last.
        let mut o = OutputStream::new();
        o.write_u8(0);
        o.write_string("::MumbleServer::InvalidSecretException");
        o.write_u8(FLAG_IS_LAST_SLICE);
        o.write_string("::MumbleServer::MurmurException");
        let mut i = InputStream::new(o.as_slice());
        let e = i.read_exception_chain().unwrap();
        assert_eq!(e.most_derived(), "::MumbleServer::InvalidSecretException");
        assert_eq!(e.type_ids.len(), 2);
    }

    #[test]
    fn class_slices_with_type_id_index() {
        // Two inline instances of the same class: second uses a type-id index.
        let mut o = OutputStream::new();
        o.write_size(1);
        o.write_u8(FLAG_HAS_TYPE_ID_STRING | FLAG_IS_LAST_SLICE);
        o.write_string("::M::Node");
        o.write_i32(7);
        o.write_size(1);
        o.write_u8(FLAG_HAS_TYPE_ID_INDEX | FLAG_IS_LAST_SLICE);
        o.write_size(1);
        o.write_i32(8);
        o.write_size(0);
        let mut i = InputStream::new(o.as_slice());
        assert!(i.read_class_marker().unwrap().is_some());
        let h = i.read_slice_header().unwrap();
        assert_eq!(h.type_id, "::M::Node");
        assert_eq!(i.read_i32().unwrap(), 7);
        i.end_slice(&h).unwrap();
        assert!(i.read_class_marker().unwrap().is_some());
        let h = i.read_slice_header().unwrap();
        assert_eq!(h.type_id, "::M::Node");
        assert!(h.last);
        assert_eq!(i.read_i32().unwrap(), 8);
        i.end_slice(&h).unwrap();
        assert!(i.read_class_marker().unwrap().is_none());
        assert_eq!(i.remaining(), 0);
    }

    #[test]
    fn rejects_oversized_sequence() {
        let mut o = OutputStream::new();
        o.write_size(1_000_000);
        let mut i = InputStream::new(o.as_slice());
        assert!(i.read_i32_seq().is_err());
    }
}
