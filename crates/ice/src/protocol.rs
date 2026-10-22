//! Ice protocol 1.0 message framing: the 14-byte header and the request and
//! reply message bodies.

use std::collections::HashMap;
use std::fmt;

use crate::encoding::{InputStream, OutputStream};
use crate::error::IceError;

pub const MAGIC: [u8; 4] = *b"IceP";
pub const HEADER_LEN: usize = 14;

/// Hard cap on a single message. Murmur's default `Ice.MessageSizeMax` is
/// 1 MiB; we allow more so large trees and textures can come through, but
/// still bound what a peer can make us allocate.
pub const DEFAULT_MAX_MESSAGE_SIZE: usize = 64 * 1024 * 1024;

/// Requests carrying more context entries than this are rejected.
pub const MAX_CONTEXT_ENTRIES: usize = 64;

pub const MSG_REQUEST: u8 = 0;
pub const MSG_BATCH_REQUEST: u8 = 1;
pub const MSG_REPLY: u8 = 2;
pub const MSG_VALIDATE_CONNECTION: u8 = 3;
pub const MSG_CLOSE_CONNECTION: u8 = 4;

/// Operation mode byte in a request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum OpMode {
    Normal = 0,
    Nonmutating = 1,
    Idempotent = 2,
}

impl OpMode {
    pub fn from_u8(b: u8) -> Result<Self, IceError> {
        match b {
            0 => Ok(OpMode::Normal),
            1 => Ok(OpMode::Nonmutating),
            2 => Ok(OpMode::Idempotent),
            _ => Err(IceError::protocol(format!("bad operation mode {b}"))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum ReplyStatus {
    Ok = 0,
    UserException = 1,
    ObjectNotExist = 2,
    FacetNotExist = 3,
    OperationNotExist = 4,
    UnknownLocalException = 5,
    UnknownUserException = 6,
    UnknownException = 7,
}

impl ReplyStatus {
    pub fn from_u8(b: u8) -> Result<Self, IceError> {
        Ok(match b {
            0 => ReplyStatus::Ok,
            1 => ReplyStatus::UserException,
            2 => ReplyStatus::ObjectNotExist,
            3 => ReplyStatus::FacetNotExist,
            4 => ReplyStatus::OperationNotExist,
            5 => ReplyStatus::UnknownLocalException,
            6 => ReplyStatus::UnknownUserException,
            7 => ReplyStatus::UnknownException,
            _ => return Err(IceError::protocol(format!("bad reply status {b}"))),
        })
    }
}

/// Object identity. The nil identity has an empty name.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct Identity {
    pub name: String,
    pub category: String,
}

impl Identity {
    pub fn new(name: impl Into<String>, category: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            category: category.into(),
        }
    }
}

impl fmt::Display for Identity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.category.is_empty() {
            write!(f, "{}", self.name)
        } else {
            write!(f, "{}/{}", self.category, self.name)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Header {
    pub message_type: u8,
    pub compression: u8,
    /// Total message size including the header.
    pub size: usize,
}

impl Header {
    pub fn encode(message_type: u8, size: usize) -> [u8; HEADER_LEN] {
        let mut h = [0u8; HEADER_LEN];
        h[0..4].copy_from_slice(&MAGIC);
        h[4] = 1; // protocol major
        h[5] = 0; // protocol minor
        h[6] = 1; // header encoding major
        h[7] = 0; // header encoding minor
        h[8] = message_type;
        h[9] = 0; // compression: none
        h[10..14].copy_from_slice(&(size as i32).to_le_bytes());
        h
    }

    pub fn decode(b: &[u8; HEADER_LEN], max_size: usize) -> Result<Self, IceError> {
        if b[0..4] != MAGIC {
            return Err(IceError::protocol("bad magic"));
        }
        if b[4] != 1 || b[5] != 0 {
            return Err(IceError::protocol(format!(
                "unsupported protocol version {}.{}",
                b[4], b[5]
            )));
        }
        if b[6] != 1 {
            return Err(IceError::protocol(format!(
                "unsupported header encoding {}.{}",
                b[6], b[7]
            )));
        }
        let message_type = b[8];
        let compression = b[9];
        if compression == 2 {
            return Err(IceError::protocol("compressed messages are not supported"));
        }
        let size = i32::from_le_bytes([b[10], b[11], b[12], b[13]]);
        if size < HEADER_LEN as i32 {
            return Err(IceError::protocol(format!("bad message size {size}")));
        }
        let size = size as usize;
        if size > max_size {
            return Err(IceError::protocol(format!(
                "message size {size} exceeds limit {max_size}"
            )));
        }
        Ok(Header {
            message_type,
            compression,
            size,
        })
    }

    /// A header-only message (validate / close).
    pub fn control(message_type: u8) -> [u8; HEADER_LEN] {
        Self::encode(message_type, HEADER_LEN)
    }
}

/// Everything in a request before the parameter encapsulation.
#[derive(Debug, Clone)]
pub struct RequestHeader {
    /// 0 for oneway requests (no reply expected).
    pub request_id: i32,
    pub identity: Identity,
    pub facet: Vec<String>,
    pub operation: String,
    pub mode: OpMode,
    pub context: HashMap<String, String>,
}

impl RequestHeader {
    pub fn write(&self, out: &mut OutputStream) {
        out.write_i32(self.request_id);
        out.write_identity(&self.identity);
        out.write_string_seq(&self.facet);
        out.write_string(&self.operation);
        out.write_u8(self.mode as u8);
        out.write_string_dict(&self.context);
    }

    pub fn read(input: &mut InputStream<'_>) -> Result<Self, IceError> {
        let request_id = input.read_i32()?;
        let identity = input.read_identity()?;
        let facet = input.read_string_seq()?;
        if facet.len() > 1 {
            return Err(IceError::protocol("facet path longer than one element"));
        }
        let operation = input.read_string()?;
        let mode = OpMode::from_u8(input.read_u8()?)?;
        let context = input.read_string_dict()?;
        if context.len() > MAX_CONTEXT_ENTRIES {
            return Err(IceError::protocol("request context too large"));
        }
        Ok(Self {
            request_id,
            identity,
            facet,
            operation,
            mode,
            context,
        })
    }
}

/// Build a complete request message (header + body). `params` must be a
/// full encapsulation (as produced by `start_encaps`/`end_encaps`).
pub fn encode_request(hdr: &RequestHeader, params_encaps: &[u8]) -> Vec<u8> {
    let mut body = OutputStream::with_capacity(64 + params_encaps.len());
    hdr.write(&mut body);
    body.write_raw(params_encaps);
    frame(MSG_REQUEST, body.as_slice())
}

/// Build a complete reply message for `request_id` with `status` and a body
/// that is either an encapsulation (Ok / UserException) or whatever the
/// status requires, already encoded.
pub fn encode_reply(request_id: i32, status: ReplyStatus, body: &[u8]) -> Vec<u8> {
    let mut out = OutputStream::with_capacity(5 + body.len());
    out.write_i32(request_id);
    out.write_u8(status as u8);
    out.write_raw(body);
    frame(MSG_REPLY, out.as_slice())
}

fn frame(message_type: u8, body: &[u8]) -> Vec<u8> {
    let mut msg = Vec::with_capacity(HEADER_LEN + body.len());
    msg.extend_from_slice(&Header::encode(message_type, HEADER_LEN + body.len()));
    msg.extend_from_slice(body);
    msg
}

/// Interpret a reply body (after the request id) and convert non-Ok statuses
/// into errors. On `Ok`, returns the encapsulation bytes.
pub fn decode_reply_status<'a>(input: &mut InputStream<'a>) -> Result<&'a [u8], IceError> {
    let status = ReplyStatus::from_u8(input.read_u8()?)?;
    match status {
        ReplyStatus::Ok => Ok(input.rest()),
        ReplyStatus::UserException => {
            let h = input.start_encaps()?;
            let e = input.read_exception_chain()?;
            input.end_encaps(h)?;
            Err(IceError::User(e))
        }
        ReplyStatus::ObjectNotExist
        | ReplyStatus::FacetNotExist
        | ReplyStatus::OperationNotExist => {
            let identity = input.read_identity()?;
            let _facet = input.read_string_seq()?;
            let operation = input.read_string()?;
            Err(match status {
                ReplyStatus::ObjectNotExist => IceError::ObjectNotExist {
                    identity,
                    operation,
                },
                ReplyStatus::FacetNotExist => IceError::FacetNotExist {
                    identity,
                    operation,
                },
                _ => IceError::OperationNotExist {
                    identity,
                    operation,
                },
            })
        }
        ReplyStatus::UnknownLocalException => Err(IceError::UnknownLocal(input.read_string()?)),
        ReplyStatus::UnknownUserException => Err(IceError::UnknownUser(input.read_string()?)),
        ReplyStatus::UnknownException => Err(IceError::Unknown(input.read_string()?)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_roundtrip() {
        let h = Header::encode(MSG_REQUEST, 100);
        let d = Header::decode(&h, DEFAULT_MAX_MESSAGE_SIZE).unwrap();
        assert_eq!(d.message_type, MSG_REQUEST);
        assert_eq!(d.size, 100);
        assert!(Header::decode(&Header::encode(MSG_REPLY, 10), 1000).is_err());
    }

    #[test]
    fn request_header_roundtrip() {
        let mut ctx = HashMap::new();
        ctx.insert("secret".into(), "s".into());
        let hdr = RequestHeader {
            request_id: 7,
            identity: Identity::new("1", "s"),
            facet: vec![],
            operation: "getUsers".into(),
            mode: OpMode::Idempotent,
            context: ctx.clone(),
        };
        let mut o = OutputStream::new();
        o.write_empty_encaps();
        let msg = encode_request(&hdr, o.as_slice());
        let h = Header::decode(msg[..HEADER_LEN].try_into().unwrap(), 1 << 20).unwrap();
        assert_eq!(h.size, msg.len());
        let mut i = InputStream::new(&msg[HEADER_LEN..]);
        let r = RequestHeader::read(&mut i).unwrap();
        assert_eq!(r.request_id, 7);
        assert_eq!(r.identity, Identity::new("1", "s"));
        assert_eq!(r.operation, "getUsers");
        assert_eq!(r.mode, OpMode::Idempotent);
        assert_eq!(r.context, ctx);
        i.skip_encaps().unwrap();
        assert_eq!(i.remaining(), 0);
    }

    #[test]
    fn reply_status_errors() {
        let mut o = OutputStream::new();
        o.write_u8(ReplyStatus::ObjectNotExist as u8);
        o.write_identity(&Identity::new("9", "s"));
        o.write_string_seq(&[]);
        o.write_string("id");
        let mut i = InputStream::new(o.as_slice());
        match decode_reply_status(&mut i) {
            Err(IceError::ObjectNotExist {
                identity,
                operation,
            }) => {
                assert_eq!(identity.to_string(), "s/9");
                assert_eq!(operation, "id");
            }
            other => panic!("{other:?}"),
        }
    }
}
