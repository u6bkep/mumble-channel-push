//! The `Meta` interface: process-wide operations.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use ice::{Connection, Identity, OpMode, Proxy, ProxyData};

use crate::error::Result;
use crate::server::Server;
use crate::types::decode_map;

pub const META_TYPE_ID: &str = "::MumbleServer::Meta";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, serde::Serialize)]
pub struct Version {
    pub major: i32,
    pub minor: i32,
    pub patch: i32,
}

impl Version {
    pub fn at_least(&self, major: i32, minor: i32) -> bool {
        (self.major, self.minor) >= (major, minor)
    }
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)
    }
}

/// Handle on the daemon's `Meta` object. Cloneable; shares the connection.
#[derive(Debug, Clone)]
pub struct Meta {
    proxy: Proxy,
    version: Version,
}

impl Meta {
    /// Build a `Meta` on an existing connection. Queries the version once,
    /// which also validates the connection. `secret` goes into the request
    /// context of every call (use the write secret; it satisfies read ops).
    pub async fn new(conn: Arc<Connection>, secret: Option<&str>) -> Result<Self> {
        let mut ctx = HashMap::new();
        if let Some(s) = secret {
            ctx.insert("secret".to_owned(), s.to_owned());
        }
        let proxy = Proxy::new(conn, Identity::new("Meta", "")).with_context(ctx);
        let version = fetch_version(&proxy).await?;
        Ok(Self { proxy, version })
    }

    pub fn version(&self) -> Version {
        self.version
    }

    pub fn proxy(&self) -> &Proxy {
        &self.proxy
    }

    pub fn connection(&self) -> &Arc<Connection> {
        self.proxy.connection()
    }

    /// A handle for virtual server `id`. Does not check existence; the first
    /// call will fail with `NoSuchServer` if it doesn't.
    pub fn server(&self, id: i32) -> Server {
        Server::new(
            self.proxy.with_identity(Identity::new(id.to_string(), "s")),
            id,
            self.version,
        )
    }

    pub async fn get_version(&self) -> Result<Version> {
        fetch_version(&self.proxy).await
    }

    /// Ids of running virtual servers.
    pub async fn get_booted_servers(&self) -> Result<Vec<i32>> {
        Ok(self
            .proxy
            .invoke(
                "getBootedServers",
                OpMode::Idempotent,
                |_| {},
                read_server_ids,
            )
            .await?)
    }

    /// Ids of all virtual servers in the database.
    pub async fn get_all_servers(&self) -> Result<Vec<i32>> {
        Ok(self
            .proxy
            .invoke("getAllServers", OpMode::Idempotent, |_| {}, read_server_ids)
            .await?)
    }

    /// `Some(id)` if the server exists in the database. (Murmur returns a nil
    /// proxy rather than throwing.)
    pub async fn get_server(&self, id: i32) -> Result<Option<Server>> {
        let p = self
            .proxy
            .invoke(
                "getServer",
                OpMode::Idempotent,
                |o| o.write_i32(id),
                |i| i.read_proxy(),
            )
            .await?;
        Ok(p.map(|_| self.server(id)))
    }

    /// Create a new virtual server row (not booted). Returns its id.
    pub async fn new_server(&self) -> Result<Server> {
        let p = self
            .proxy
            .invoke("newServer", OpMode::Normal, |_| {}, |i| i.read_proxy())
            .await?;
        let p = p.ok_or_else(|| ice::IceError::protocol("newServer returned nil proxy"))?;
        let id: i32 = p
            .identity
            .name
            .parse()
            .map_err(|_| ice::IceError::protocol("bad server identity"))?;
        Ok(self.server(id))
    }

    /// Global (ini) configuration, the defaults for every virtual server.
    pub async fn get_default_conf(&self) -> Result<BTreeMap<String, String>> {
        Ok(self
            .proxy
            .invoke("getDefaultConf", OpMode::Idempotent, |_| {}, decode_map)
            .await?)
    }

    /// Process uptime in seconds.
    pub async fn get_uptime(&self) -> Result<i32> {
        Ok(self
            .proxy
            .invoke("getUptime", OpMode::Idempotent, |_| {}, |i| i.read_i32())
            .await?)
    }

    /// The slice definition the server was built with.
    pub async fn get_slice(&self) -> Result<String> {
        Ok(self
            .proxy
            .invoke("getSlice", OpMode::Idempotent, |_| {}, |i| i.read_string())
            .await?)
    }

    /// `Ice::SliceChecksumDict` (type id -> checksum) for the server's slice.
    pub async fn get_slice_checksums(&self) -> Result<BTreeMap<String, String>> {
        Ok(self
            .proxy
            .invoke("getSliceChecksums", OpMode::Idempotent, |_| {}, decode_map)
            .await?)
    }

    pub async fn add_callback(&self, cb: &ProxyData) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("addCallback", OpMode::Normal, |o| o.write_proxy(Some(cb)))
            .await?)
    }

    pub async fn remove_callback(&self, cb: &ProxyData) -> Result<()> {
        Ok(self
            .proxy
            .invoke_void("removeCallback", OpMode::Normal, |o| {
                o.write_proxy(Some(cb))
            })
            .await?)
    }
}

async fn fetch_version(proxy: &Proxy) -> Result<Version> {
    Ok(proxy
        .invoke(
            "getVersion",
            OpMode::Idempotent,
            |_| {},
            |i| {
                let major = i.read_i32()?;
                let minor = i.read_i32()?;
                let patch = i.read_i32()?;
                let _text = i.read_string()?;
                Ok(Version {
                    major,
                    minor,
                    patch,
                })
            },
        )
        .await?)
}

/// `ServerList` is `sequence<Server*>`; the identity name is the id.
fn read_server_ids(i: &mut ice::InputStream<'_>) -> std::result::Result<Vec<i32>, ice::IceError> {
    let proxies = i.read_seq(2, |i| i.read_proxy())?;
    proxies
        .into_iter()
        .flatten()
        .map(|p| {
            p.identity
                .name
                .parse::<i32>()
                .map_err(|_| ice::IceError::protocol(format!("bad server identity {}", p.identity)))
        })
        .collect()
}
