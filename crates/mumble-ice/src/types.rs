//! Data types of the `MumbleServer` slice and their wire codecs.
//!
//! Field order in each `encode`/`decode` is the slice declaration order and
//! must not be reordered. Source of truth: slices/MumbleServer_v1_5_735.ice.

use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use ice::{IceError, InputStream, OutputStream};
use serde::{Deserialize, Serialize};

pub type Result<T> = std::result::Result<T, IceError>;

/// Encode as Ice in-parameter / struct member.
pub trait IceEncode {
    fn encode(&self, o: &mut OutputStream);
}

/// Decode from Ice out-parameter / struct member.
pub trait IceDecode: Sized {
    fn decode(i: &mut InputStream<'_>) -> Result<Self>;
}

// --- primitives -------------------------------------------------------------

impl IceEncode for i32 {
    fn encode(&self, o: &mut OutputStream) {
        o.write_i32(*self)
    }
}
impl IceDecode for i32 {
    fn decode(i: &mut InputStream<'_>) -> Result<Self> {
        i.read_i32()
    }
}
impl IceEncode for bool {
    fn encode(&self, o: &mut OutputStream) {
        o.write_bool(*self)
    }
}
impl IceDecode for bool {
    fn decode(i: &mut InputStream<'_>) -> Result<Self> {
        i.read_bool()
    }
}
impl IceEncode for String {
    fn encode(&self, o: &mut OutputStream) {
        o.write_string(self)
    }
}
impl IceDecode for String {
    fn decode(i: &mut InputStream<'_>) -> Result<Self> {
        i.read_string()
    }
}
impl IceEncode for f32 {
    fn encode(&self, o: &mut OutputStream) {
        o.write_f32(*self)
    }
}
impl IceDecode for f32 {
    fn decode(i: &mut InputStream<'_>) -> Result<Self> {
        i.read_f32()
    }
}

/// Byte sequences (`Texture`, `NetAddress`, `CertificateDer`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bytes(pub Vec<u8>);

impl IceEncode for Bytes {
    fn encode(&self, o: &mut OutputStream) {
        o.write_byte_seq(&self.0)
    }
}
impl IceDecode for Bytes {
    fn decode(i: &mut InputStream<'_>) -> Result<Self> {
        Ok(Bytes(i.read_byte_seq()?))
    }
}

impl<T: IceEncode> IceEncode for Vec<T> {
    fn encode(&self, o: &mut OutputStream) {
        o.write_size(self.len());
        for v in self {
            v.encode(o);
        }
    }
}
impl<T: IceDecode> IceDecode for Vec<T> {
    fn decode(i: &mut InputStream<'_>) -> Result<Self> {
        i.read_seq(1, |i| T::decode(i))
    }
}

/// Decode an Ice dictionary into a `BTreeMap` (deterministic ordering, which
/// the web layer wants anyway).
pub fn decode_map<K: IceDecode + Ord, V: IceDecode>(
    i: &mut InputStream<'_>,
) -> Result<BTreeMap<K, V>> {
    Ok(i.read_dict(2, |i| K::decode(i), |i| V::decode(i))?
        .into_iter()
        .collect())
}

pub fn encode_map<K: IceEncode, V: IceEncode>(o: &mut OutputStream, m: &BTreeMap<K, V>) {
    o.write_size(m.len());
    for (k, v) in m {
        k.encode(o);
        v.encode(o);
    }
}

// --- network addresses --------------------------------------------------------

/// Convert murmur's 16-byte address (IPv4 arrives as `::ffff:a.b.c.d`) to an
/// `IpAddr`, unmapping IPv4. `None` if the length is wrong.
pub fn net_address_to_ip(bytes: &[u8]) -> Option<IpAddr> {
    if bytes.len() != 16 {
        return None;
    }
    let v6 = Ipv6Addr::from(<[u8; 16]>::try_from(bytes).ok()?);
    Some(match v6.to_ipv4_mapped() {
        Some(v4) => IpAddr::V4(v4),
        None => IpAddr::V6(v6),
    })
}

/// Inverse of [`net_address_to_ip`]: always 16 bytes, IPv4 mapped.
pub fn ip_to_net_address(ip: IpAddr) -> Vec<u8> {
    match ip {
        IpAddr::V4(v4) => v4.to_ipv6_mapped().octets().to_vec(),
        IpAddr::V6(v6) => v6.octets().to_vec(),
    }
}

/// Prefix length as murmur stores it for a ban: IPv4 prefixes are offset by
/// 96 into the mapped IPv6 space.
pub fn ban_bits_for(ip: IpAddr, prefix: u8) -> i32 {
    match ip {
        IpAddr::V4(_) => 96 + prefix as i32,
        IpAddr::V6(_) => prefix as i32,
    }
}

#[allow(dead_code)]
fn _unused(_: Ipv4Addr) {}

// --- structs -------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct User {
    pub session: i32,
    /// -1 for unregistered users.
    pub userid: i32,
    pub mute: bool,
    pub deaf: bool,
    pub suppress: bool,
    pub priority_speaker: bool,
    pub self_mute: bool,
    pub self_deaf: bool,
    pub recording: bool,
    pub channel: i32,
    pub name: String,
    pub onlinesecs: i32,
    pub bytespersec: i32,
    pub version: i32,
    pub version2: i64,
    pub release: String,
    pub os: String,
    pub osversion: String,
    pub identity: String,
    /// Base64 (RFC 2045) plugin context.
    pub context: String,
    /// Full HTML comment.
    pub comment: String,
    /// 16 bytes; IPv4 is v4-mapped. See [`net_address_to_ip`].
    pub address: Bytes,
    pub tcponly: bool,
    pub idlesecs: i32,
    pub udp_ping: f32,
    pub tcp_ping: f32,
}

impl User {
    pub fn ip(&self) -> Option<IpAddr> {
        net_address_to_ip(&self.address.0)
    }
}

impl IceEncode for User {
    fn encode(&self, o: &mut OutputStream) {
        o.write_i32(self.session);
        o.write_i32(self.userid);
        o.write_bool(self.mute);
        o.write_bool(self.deaf);
        o.write_bool(self.suppress);
        o.write_bool(self.priority_speaker);
        o.write_bool(self.self_mute);
        o.write_bool(self.self_deaf);
        o.write_bool(self.recording);
        o.write_i32(self.channel);
        o.write_string(&self.name);
        o.write_i32(self.onlinesecs);
        o.write_i32(self.bytespersec);
        o.write_i32(self.version);
        o.write_i64(self.version2);
        o.write_string(&self.release);
        o.write_string(&self.os);
        o.write_string(&self.osversion);
        o.write_string(&self.identity);
        o.write_string(&self.context);
        o.write_string(&self.comment);
        self.address.encode(o);
        o.write_bool(self.tcponly);
        o.write_i32(self.idlesecs);
        o.write_f32(self.udp_ping);
        o.write_f32(self.tcp_ping);
    }
}

impl IceDecode for User {
    fn decode(i: &mut InputStream<'_>) -> Result<Self> {
        Ok(User {
            session: i.read_i32()?,
            userid: i.read_i32()?,
            mute: i.read_bool()?,
            deaf: i.read_bool()?,
            suppress: i.read_bool()?,
            priority_speaker: i.read_bool()?,
            self_mute: i.read_bool()?,
            self_deaf: i.read_bool()?,
            recording: i.read_bool()?,
            channel: i.read_i32()?,
            name: i.read_string()?,
            onlinesecs: i.read_i32()?,
            bytespersec: i.read_i32()?,
            version: i.read_i32()?,
            version2: i.read_i64()?,
            release: i.read_string()?,
            os: i.read_string()?,
            osversion: i.read_string()?,
            identity: i.read_string()?,
            context: i.read_string()?,
            comment: i.read_string()?,
            address: Bytes::decode(i)?,
            tcponly: i.read_bool()?,
            idlesecs: i.read_i32()?,
            udp_ping: i.read_f32()?,
            tcp_ping: i.read_f32()?,
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Channel {
    /// Root is 0.
    pub id: i32,
    pub name: String,
    /// -1 for root.
    pub parent: i32,
    pub links: Vec<i32>,
    /// Full HTML.
    pub description: String,
    pub temporary: bool,
    pub position: i32,
}

impl IceEncode for Channel {
    fn encode(&self, o: &mut OutputStream) {
        o.write_i32(self.id);
        o.write_string(&self.name);
        o.write_i32(self.parent);
        o.write_i32_seq(&self.links);
        o.write_string(&self.description);
        o.write_bool(self.temporary);
        o.write_i32(self.position);
    }
}

impl IceDecode for Channel {
    fn decode(i: &mut InputStream<'_>) -> Result<Self> {
        Ok(Channel {
            id: i.read_i32()?,
            name: i.read_string()?,
            parent: i.read_i32()?,
            links: i.read_i32_seq()?,
            description: i.read_string()?,
            temporary: i.read_bool()?,
            position: i.read_i32()?,
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Group {
    pub name: String,
    /// Read-only: true if defined in an ancestor channel.
    pub inherited: bool,
    pub inherit: bool,
    pub inheritable: bool,
    pub add: Vec<i32>,
    pub remove: Vec<i32>,
    /// Read-only: effective members including inherited ones.
    pub members: Vec<i32>,
}

impl IceEncode for Group {
    fn encode(&self, o: &mut OutputStream) {
        o.write_string(&self.name);
        o.write_bool(self.inherited);
        o.write_bool(self.inherit);
        o.write_bool(self.inheritable);
        o.write_i32_seq(&self.add);
        o.write_i32_seq(&self.remove);
        o.write_i32_seq(&self.members);
    }
}

impl IceDecode for Group {
    fn decode(i: &mut InputStream<'_>) -> Result<Self> {
        Ok(Group {
            name: i.read_string()?,
            inherited: i.read_bool()?,
            inherit: i.read_bool()?,
            inheritable: i.read_bool()?,
            add: i.read_i32_seq()?,
            remove: i.read_i32_seq()?,
            members: i.read_i32_seq()?,
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Acl {
    pub apply_here: bool,
    pub apply_subs: bool,
    /// Read-only: true if this ACL comes from an ancestor channel.
    pub inherited: bool,
    /// -1 means the ACL applies to `group`.
    pub userid: i32,
    pub group: String,
    pub allow: i32,
    pub deny: i32,
}

impl IceEncode for Acl {
    fn encode(&self, o: &mut OutputStream) {
        o.write_bool(self.apply_here);
        o.write_bool(self.apply_subs);
        o.write_bool(self.inherited);
        o.write_i32(self.userid);
        o.write_string(&self.group);
        o.write_i32(self.allow);
        o.write_i32(self.deny);
    }
}

impl IceDecode for Acl {
    fn decode(i: &mut InputStream<'_>) -> Result<Self> {
        Ok(Acl {
            apply_here: i.read_bool()?,
            apply_subs: i.read_bool()?,
            inherited: i.read_bool()?,
            userid: i.read_i32()?,
            group: i.read_string()?,
            allow: i.read_i32()?,
            deny: i.read_i32()?,
        })
    }
}

/// Result of `Server::get_acl`: the slice's three out-parameters.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AclInfo {
    /// The channel's own ACLs (`inherited == false`) preceded by ACLs
    /// inherited from ancestors (`inherited == true`, only those with
    /// `apply_subs`, only while the chain inherits).
    pub acls: Vec<Acl>,
    /// Every group visible in the channel. A group only defined in an
    /// ancestor appears with `inherited == true` and empty `add`/`remove`;
    /// `members` is always the effective membership.
    pub groups: Vec<Group>,
    /// Whether the channel inherits ACLs from its parent.
    ///
    /// Quirk (1.5.735, confirmed live): when this is `false`, murmur still
    /// lists the ancestors' `apply_subs` ACLs in `acls` (marked
    /// `inherited`), as the Mumble client's ACL editor shows them, although
    /// they no longer grant or deny anything here: permission evaluation
    /// resets to the defaults at a non-inheriting channel.
    pub inherit: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ban {
    /// 16 bytes, IPv4 mapped. See [`net_address_to_ip`].
    pub address: Bytes,
    /// Prefix length out of 128. See [`ban_bits_for`].
    pub bits: i32,
    pub name: String,
    /// Certificate SHA-1 hex, or empty.
    pub hash: String,
    pub reason: String,
    /// Unix seconds.
    pub start: i32,
    /// Seconds; 0 is permanent.
    pub duration: i32,
}

impl Ban {
    /// A permanent ban on `ip/prefix` (prefix in the address family's own
    /// terms, e.g. 24 for an IPv4 /24), starting now. Other fields default;
    /// set them with struct update syntax.
    pub fn new(ip: IpAddr, prefix: u8) -> Self {
        let start = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i32)
            .unwrap_or(0);
        Ban {
            address: Bytes(ip_to_net_address(ip)),
            bits: ban_bits_for(ip, prefix),
            start,
            ..Default::default()
        }
    }

    pub fn ip(&self) -> Option<IpAddr> {
        net_address_to_ip(&self.address.0)
    }
}

impl IceEncode for Ban {
    fn encode(&self, o: &mut OutputStream) {
        self.address.encode(o);
        o.write_i32(self.bits);
        o.write_string(&self.name);
        o.write_string(&self.hash);
        o.write_string(&self.reason);
        o.write_i32(self.start);
        o.write_i32(self.duration);
    }
}

impl IceDecode for Ban {
    fn decode(i: &mut InputStream<'_>) -> Result<Self> {
        Ok(Ban {
            address: Bytes::decode(i)?,
            bits: i.read_i32()?,
            name: i.read_string()?,
            hash: i.read_string()?,
            reason: i.read_string()?,
            start: i.read_i32()?,
            duration: i.read_i32()?,
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogEntry {
    pub timestamp: i32,
    pub txt: String,
}

impl IceEncode for LogEntry {
    fn encode(&self, o: &mut OutputStream) {
        o.write_i32(self.timestamp);
        o.write_string(&self.txt);
    }
}

impl IceDecode for LogEntry {
    fn decode(i: &mut InputStream<'_>) -> Result<Self> {
        Ok(LogEntry {
            timestamp: i.read_i32()?,
            txt: i.read_string()?,
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextMessage {
    pub sessions: Vec<i32>,
    pub channels: Vec<i32>,
    pub trees: Vec<i32>,
    pub text: String,
}

impl IceEncode for TextMessage {
    fn encode(&self, o: &mut OutputStream) {
        o.write_i32_seq(&self.sessions);
        o.write_i32_seq(&self.channels);
        o.write_i32_seq(&self.trees);
        o.write_string(&self.text);
    }
}

impl IceDecode for TextMessage {
    fn decode(i: &mut InputStream<'_>) -> Result<Self> {
        Ok(TextMessage {
            sessions: i.read_i32_seq()?,
            channels: i.read_i32_seq()?,
            trees: i.read_i32_seq()?,
            text: i.read_string()?,
        })
    }
}

/// `class Tree { Channel c; TreeList children; UserList users; }`
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Tree {
    pub channel: Channel,
    pub children: Vec<Tree>,
    pub users: Vec<User>,
}

pub const TREE_TYPE_ID: &str = "::MumbleServer::Tree";

impl Tree {
    /// Decode a `Tree` class instance (compact format). Returns `None` for a
    /// nil reference.
    pub fn decode_opt(i: &mut InputStream<'_>) -> Result<Option<Tree>> {
        if i.read_class_marker()?.is_none() {
            return Ok(None);
        }
        let h = i.read_slice_header()?;
        if h.type_id != TREE_TYPE_ID {
            // A derived or unknown class. Skip if possible (sliced format);
            // otherwise we cannot continue.
            return Err(IceError::protocol(format!(
                "unexpected class {} where {TREE_TYPE_ID} expected",
                h.type_id
            )));
        }
        let channel = Channel::decode(i)?;
        let n = i.read_size()?;
        let mut children = Vec::with_capacity(n.min(4096));
        for _ in 0..n {
            if let Some(t) = Tree::decode_opt(i)? {
                children.push(t);
            }
        }
        let users = Vec::<User>::decode(i)?;
        i.end_slice(&h)?;
        if !h.last {
            return Err(IceError::protocol("Tree with multiple slices"));
        }
        Ok(Some(Tree {
            channel,
            children,
            users,
        }))
    }
}

impl IceDecode for Tree {
    fn decode(i: &mut InputStream<'_>) -> Result<Self> {
        Tree::decode_opt(i)?.ok_or_else(|| IceError::protocol("nil Tree"))
    }
}

// --- enums ---------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum UserInfo {
    Name = 0,
    Email = 1,
    Comment = 2,
    Hash = 3,
    Password = 4,
    LastActive = 5,
    KdfIterations = 6,
}

impl UserInfo {
    pub const MAX: i32 = 6;

    pub fn from_i32(v: i32) -> Option<Self> {
        Some(match v {
            0 => UserInfo::Name,
            1 => UserInfo::Email,
            2 => UserInfo::Comment,
            3 => UserInfo::Hash,
            4 => UserInfo::Password,
            5 => UserInfo::LastActive,
            6 => UserInfo::KdfIterations,
            _ => return None,
        })
    }
}

impl IceEncode for UserInfo {
    fn encode(&self, o: &mut OutputStream) {
        o.write_enum(*self as i32)
    }
}

impl IceDecode for UserInfo {
    fn decode(i: &mut InputStream<'_>) -> Result<Self> {
        let v = i.read_enum(Self::MAX)?;
        UserInfo::from_i32(v).ok_or_else(|| IceError::protocol(format!("bad UserInfo {v}")))
    }
}

pub type UserInfoMap = BTreeMap<UserInfo, String>;

/// Outcome of `Server::verify_password` (murmur's full authentication path,
/// including any registered `ServerAuthenticator`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PasswordCheck {
    /// Correct password; the registered user id.
    Ok(i32),
    /// Wire value -1.
    BadPassword,
    /// Wire value -2: no registered user of that name.
    UnknownUser,
    /// Wire value -3: an external authenticator reported a temporary
    /// failure (also returned when `forceExternalAuth` is set and no
    /// authenticator answers).
    TemporaryFailure,
}

impl PasswordCheck {
    /// Map murmur's integer result. Values below -3 are outside the
    /// documented contract and yield `None`.
    pub fn from_wire(v: i32) -> Option<Self> {
        Some(match v {
            v if v >= 0 => PasswordCheck::Ok(v),
            -1 => PasswordCheck::BadPassword,
            -2 => PasswordCheck::UnknownUser,
            -3 => PasswordCheck::TemporaryFailure,
            _ => return None,
        })
    }
}

// --- permission bits --------------------------------------------------------------

/// Permission bitmask constants. `LISTEN` is missing from the 1.5 slice but
/// honored by the server.
pub mod perm {
    pub const WRITE: i32 = 0x1;
    pub const TRAVERSE: i32 = 0x2;
    pub const ENTER: i32 = 0x4;
    pub const SPEAK: i32 = 0x8;
    pub const MUTE_DEAFEN: i32 = 0x10;
    pub const MOVE: i32 = 0x20;
    pub const MAKE_CHANNEL: i32 = 0x40;
    pub const LINK_CHANNEL: i32 = 0x80;
    pub const WHISPER: i32 = 0x100;
    pub const TEXT_MESSAGE: i32 = 0x200;
    pub const MAKE_TEMP_CHANNEL: i32 = 0x400;
    pub const LISTEN: i32 = 0x800;
    pub const KICK: i32 = 0x10000;
    pub const BAN: i32 = 0x20000;
    pub const REGISTER: i32 = 0x40000;
    pub const REGISTER_SELF: i32 = 0x80000;
    pub const RESET_USER_CONTENT: i32 = 0x100000;

    /// Context-menu action scopes.
    pub const CONTEXT_SERVER: i32 = 0x1;
    pub const CONTEXT_CHANNEL: i32 = 0x2;
    pub const CONTEXT_USER: i32 = 0x4;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn roundtrip<T: IceEncode + IceDecode + PartialEq + std::fmt::Debug>(v: &T) {
        let mut o = OutputStream::new();
        v.encode(&mut o);
        let mut i = InputStream::new(o.as_slice());
        assert_eq!(&T::decode(&mut i).unwrap(), v);
        assert_eq!(i.remaining(), 0);
    }

    #[test]
    fn group_roundtrip() {
        roundtrip(&Group {
            name: "admin".into(),
            inherited: false,
            inherit: true,
            inheritable: true,
            add: vec![1, 7],
            remove: vec![3],
            members: vec![1, 7, 9],
        });
        roundtrip(&vec![
            Group::default(),
            Group {
                name: "x".into(),
                inherited: true,
                ..Default::default()
            },
        ]);
    }

    #[test]
    fn acl_roundtrip() {
        roundtrip(&Acl {
            apply_here: true,
            apply_subs: false,
            inherited: true,
            userid: -1,
            group: "all".into(),
            allow: perm::SPEAK | perm::LISTEN,
            deny: perm::WRITE,
        });
    }

    #[test]
    fn acl_wire_layout() {
        // bools are one byte each, then i32 userid, string, two i32s.
        let a = Acl {
            apply_here: true,
            apply_subs: false,
            inherited: true,
            userid: 5,
            group: "g".into(),
            allow: 0x0102,
            deny: 0,
        };
        let mut o = OutputStream::new();
        a.encode(&mut o);
        assert_eq!(
            o.as_slice(),
            &[1, 0, 1, 5, 0, 0, 0, 1, b'g', 2, 1, 0, 0, 0, 0, 0, 0]
        );
    }

    #[test]
    fn ban_roundtrip() {
        let b = Ban {
            name: "n".into(),
            hash: "abcd".into(),
            reason: "r".into(),
            duration: 60,
            ..Ban::new("192.168.1.0".parse().unwrap(), 24)
        };
        assert_eq!(b.bits, 120);
        assert_eq!(b.address.0.len(), 16);
        assert_eq!(b.ip(), Some("192.168.1.0".parse().unwrap()));
        assert!(b.start > 0);
        roundtrip(&b);
    }

    #[test]
    fn log_entry_roundtrip() {
        roundtrip(&vec![
            LogEntry {
                timestamp: 1_700_000_000,
                txt: "<b>hi</b>".into(),
            },
            LogEntry::default(),
        ]);
    }

    #[test]
    fn text_message_roundtrip() {
        roundtrip(&TextMessage {
            sessions: vec![1, 2],
            channels: vec![],
            trees: vec![0],
            text: "héllo".into(),
        });
    }

    #[test]
    fn password_check_mapping() {
        assert_eq!(PasswordCheck::from_wire(0), Some(PasswordCheck::Ok(0)));
        assert_eq!(PasswordCheck::from_wire(42), Some(PasswordCheck::Ok(42)));
        assert_eq!(
            PasswordCheck::from_wire(-1),
            Some(PasswordCheck::BadPassword)
        );
        assert_eq!(
            PasswordCheck::from_wire(-2),
            Some(PasswordCheck::UnknownUser)
        );
        assert_eq!(
            PasswordCheck::from_wire(-3),
            Some(PasswordCheck::TemporaryFailure)
        );
        assert_eq!(PasswordCheck::from_wire(-4), None);
    }

    #[test]
    fn user_info_map_roundtrip() {
        let mut m = UserInfoMap::new();
        m.insert(UserInfo::Name, "bob".into());
        m.insert(UserInfo::Email, "b@example.org".into());
        let mut o = OutputStream::new();
        encode_map(&mut o, &m);
        let mut i = InputStream::new(o.as_slice());
        assert_eq!(decode_map::<UserInfo, String>(&mut i).unwrap(), m);
        assert_eq!(i.remaining(), 0);
    }

    #[test]
    fn channel_roundtrip() {
        let c = Channel {
            id: 3,
            name: "x".into(),
            parent: 0,
            links: vec![1, 2],
            description: "d".into(),
            temporary: true,
            position: -5,
        };
        let mut o = OutputStream::new();
        c.encode(&mut o);
        let mut i = InputStream::new(o.as_slice());
        assert_eq!(Channel::decode(&mut i).unwrap(), c);
        assert_eq!(i.remaining(), 0);
    }

    #[test]
    fn user_roundtrip() {
        let u = User {
            session: 1,
            userid: -1,
            name: "bob".into(),
            address: Bytes(ip_to_net_address("10.1.2.3".parse().unwrap())),
            udp_ping: 1.5,
            ..Default::default()
        };
        let mut o = OutputStream::new();
        u.encode(&mut o);
        let mut i = InputStream::new(o.as_slice());
        let d = User::decode(&mut i).unwrap();
        assert_eq!(d, u);
        assert_eq!(d.ip(), Some("10.1.2.3".parse().unwrap()));
        assert_eq!(i.remaining(), 0);
    }

    #[test]
    fn address_helpers() {
        let v6: IpAddr = "fd00::1".parse().unwrap();
        assert_eq!(net_address_to_ip(&ip_to_net_address(v6)), Some(v6));
        assert_eq!(ban_bits_for("1.2.3.4".parse().unwrap(), 24), 120);
        assert_eq!(ban_bits_for(v6, 64), 64);
        assert_eq!(net_address_to_ip(&[0; 4]), None);
    }

    #[test]
    fn tree_decode_nested() {
        // Hand-encode a root with one child, compact format, type-id index
        // on the second instance (as murmur does).
        let mut o = OutputStream::new();
        o.write_size(1);
        o.write_u8(ice::encoding::FLAG_HAS_TYPE_ID_STRING);
        o.write_string(TREE_TYPE_ID);
        Channel {
            id: 0,
            name: "Root".into(),
            parent: -1,
            ..Default::default()
        }
        .encode(&mut o);
        o.write_size(1); // one child
        o.write_size(1);
        o.write_u8(ice::encoding::FLAG_HAS_TYPE_ID_INDEX | ice::encoding::FLAG_IS_LAST_SLICE);
        o.write_size(1);
        Channel {
            id: 1,
            name: "Kid".into(),
            parent: 0,
            ..Default::default()
        }
        .encode(&mut o);
        o.write_size(0); // no grandchildren
        o.write_size(0); // no users in kid
        o.write_size(1); // one user in root
        User {
            session: 5,
            name: "u".into(),
            ..Default::default()
        }
        .encode(&mut o);
        // root's slice flags said not-last? We set only TYPE_ID_STRING above;
        // fix: root must be last slice too.
        let mut bytes = o.into_bytes();
        bytes[1] |= ice::encoding::FLAG_IS_LAST_SLICE;
        let mut i = InputStream::new(&bytes);
        let t = Tree::decode(&mut i).unwrap();
        assert_eq!(t.channel.name, "Root");
        assert_eq!(t.children.len(), 1);
        assert_eq!(t.children[0].channel.name, "Kid");
        assert_eq!(t.users[0].session, 5);
        assert_eq!(i.remaining(), 0);
    }
}
