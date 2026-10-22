//! Live smoke test against a murmur Ice endpoint.
//!
//! Usage: smoke <host> <port> <read-secret> <write-secret> <callback-host>
//!
//! Exercises: ice_isA, Meta.getVersion (out params), getBootedServers,
//! InvalidSecretException decoding, Server.getTree (class decoding), and a
//! ServerCallback registration with a channel create/rename/remove round trip.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use ice::{
    Connection, Current, DispatchError, IceError, Identity, InputStream, ObjectAdapter, OpMode,
    OutputStream, Proxy, Servant,
};
use tokio::sync::mpsc;

fn read_channel(i: &mut InputStream<'_>) -> Result<(i32, String, i32, Vec<i32>, String, bool, i32), IceError> {
    let id = i.read_i32()?;
    let name = i.read_string()?;
    let parent = i.read_i32()?;
    let links = i.read_i32_seq()?;
    let description = i.read_string()?;
    let temporary = i.read_bool()?;
    let position = i.read_i32()?;
    Ok((id, name, parent, links, description, temporary, position))
}

fn read_tree(i: &mut InputStream<'_>, depth: usize, out: &mut Vec<String>) -> Result<(), IceError> {
    if i.read_class_marker()?.is_none() {
        return Ok(());
    }
    let h = i.read_slice_header()?;
    if h.type_id != "::MumbleServer::Tree" {
        return Err(IceError::protocol(format!("unexpected class {}", h.type_id)));
    }
    let (id, name, ..) = read_channel(i)?;
    out.push(format!("{}#{id} {name}", "  ".repeat(depth)));
    let n = i.read_size()?;
    for _ in 0..n {
        read_tree(i, depth + 1, out)?;
    }
    let users = i.read_seq(4, |i| read_user_name(i))?;
    for u in users {
        out.push(format!("{}  @{u}", "  ".repeat(depth)));
    }
    i.end_slice(&h)?;
    if !h.last {
        return Err(IceError::protocol("multi-slice Tree"));
    }
    Ok(())
}

fn read_user_name(i: &mut InputStream<'_>) -> Result<String, IceError> {
    let _session = i.read_i32()?;
    let _userid = i.read_i32()?;
    for _ in 0..7 {
        i.read_bool()?;
    }
    let _channel = i.read_i32()?;
    let name = i.read_string()?;
    let _onlinesecs = i.read_i32()?;
    let _bytespersec = i.read_i32()?;
    let _version = i.read_i32()?;
    let _version2 = i.read_i64()?;
    for _ in 0..6 {
        i.read_string()?; // release os osversion identity context comment
    }
    let _address = i.read_byte_seq()?;
    let _tcponly = i.read_bool()?;
    let _idlesecs = i.read_i32()?;
    let _udp = i.read_f32()?;
    let _tcp = i.read_f32()?;
    Ok(name)
}

struct CallbackServant {
    tx: mpsc::UnboundedSender<String>,
}

impl Servant for CallbackServant {
    fn ice_ids(&self) -> Vec<String> {
        vec!["::MumbleServer::ServerCallback".to_owned()]
    }

    fn dispatch(&self, current: &Current, input: &mut InputStream<'_>) -> Result<OutputStream, DispatchError> {
        let summary = match current.operation.as_str() {
            "channelCreated" | "channelRemoved" | "channelStateChanged" => {
                let (id, name, ..) = read_channel(input)?;
                format!("{} id={id} name={name}", current.operation)
            }
            "userConnected" | "userDisconnected" | "userStateChanged" => {
                let name = read_user_name(input)?;
                format!("{} {name}", current.operation)
            }
            "userTextMessage" => format!("userTextMessage"),
            _ => return Err(DispatchError::OperationNotExist),
        };
        let _ = self.tx.send(format!("[{}oneway={}] {summary}", if current.oneway { "" } else { "twoway " }, current.oneway));
        Ok(OutputStream::new())
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .init();
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 6 {
        eprintln!("usage: smoke <host> <port> <read-secret> <write-secret> <callback-host>");
        std::process::exit(2);
    }
    let (host, port, read_secret, write_secret, cb_host) =
        (&args[1], args[2].parse::<u16>()?, &args[3], &args[4], &args[5]);

    let conn = Connection::connect(host, port).await?;
    println!("connected to {}", conn.peer());

    let mut ctx = HashMap::new();
    ctx.insert("secret".to_owned(), read_secret.clone());
    let meta = Proxy::new(conn.clone(), Identity::new("Meta", "")).with_context(ctx.clone());

    println!("ice_isA Meta: {}", meta.ice_is_a("::MumbleServer::Meta").await?);
    println!("ice_ids: {:?}", meta.ice_ids().await?);

    let (major, minor, patch, text) = meta
        .invoke("getVersion", OpMode::Idempotent, |_| {}, |i| {
            Ok((i.read_i32()?, i.read_i32()?, i.read_i32()?, i.read_string()?))
        })
        .await?;
    println!("getVersion: {major}.{minor}.{patch} {text:?}");

    // ServerList is sequence<Server*>: proxies whose identity is "s/<id>".
    let read_server_ids = |i: &mut InputStream<'_>| -> Result<Vec<i32>, IceError> {
        let proxies = i.read_seq(2, |i| i.read_proxy())?;
        proxies
            .into_iter()
            .flatten()
            .map(|p| {
                p.identity
                    .name
                    .parse::<i32>()
                    .map_err(|_| IceError::protocol(format!("bad server identity {}", p.identity)))
            })
            .collect()
    };
    let booted = meta
        .invoke("getBootedServers", OpMode::Idempotent, |_| {}, read_server_ids)
        .await?;
    println!("getBootedServers: {booted:?}");

    let all = meta
        .invoke("getAllServers", OpMode::Idempotent, |_| {}, read_server_ids)
        .await?;
    println!("getAllServers: {all:?}");

    let srv_proxy = meta
        .invoke("getServer", OpMode::Idempotent, |o| o.write_i32(booted[0]), |i| i.read_proxy())
        .await?;
    println!("getServer({}): {srv_proxy:?}", booted[0]);

    let defaults = meta
        .invoke("getDefaultConf", OpMode::Idempotent, |_| {}, |i| i.read_string_dict())
        .await?;
    println!("getDefaultConf: {} keys, port={:?}", defaults.len(), defaults.get("port"));

    // Wrong secret -> InvalidSecretException
    let bad = meta.with_identity(Identity::new("Meta", "")).with_context({
        let mut c = HashMap::new();
        c.insert("secret".to_owned(), "nope".to_owned());
        c
    });
    match bad.invoke("getBootedServers", OpMode::Idempotent, |_| {}, |i| i.read_i32_seq()).await {
        Err(IceError::User(e)) => println!("wrong secret -> {:?}", e.type_ids),
        other => println!("wrong secret -> UNEXPECTED {other:?}"),
    }

    // Unknown server id -> ObjectNotExist
    let ghost = meta.with_identity(Identity::new("999", "s"));
    match ghost.invoke("id", OpMode::Idempotent, |_| {}, |i| i.read_i32()).await {
        Err(IceError::ObjectNotExist { identity, .. }) => println!("ghost server -> ObjectNotExist {identity}"),
        other => println!("ghost server -> UNEXPECTED {other:?}"),
    }

    let sid = *booted.first().expect("no booted servers");
    let server = meta.with_identity(Identity::new(sid.to_string(), "s"));
    println!("server {sid} id(): {}", server.invoke("id", OpMode::Idempotent, |_| {}, |i| i.read_i32()).await?);
    println!("server {sid} isRunning: {}", server.invoke("isRunning", OpMode::Idempotent, |_| {}, |i| i.read_bool()).await?);
    println!("server {sid} getConf(registername): {:?}", server
        .invoke("getConf", OpMode::Idempotent, |o| o.write_string("registername"), |i| i.read_string())
        .await?);

    let channels = server
        .invoke("getChannels", OpMode::Idempotent, |_| {}, |i| {
            i.read_dict(8, |i| i.read_i32(), |i| read_channel(i))
        })
        .await?;
    println!("getChannels: {:?}", channels.iter().map(|(k, c)| (k, &c.1)).collect::<Vec<_>>());

    let mut lines = Vec::new();
    server
        .invoke("getTree", OpMode::Idempotent, |_| {}, |i| read_tree(i, 0, &mut lines))
        .await?;
    println!("getTree:\n{}", lines.join("\n"));

    // --- callbacks + writes -------------------------------------------------
    let adapter = ObjectAdapter::bind("0.0.0.0:0").await?;
    let (tx, mut rx) = mpsc::unbounded_channel();
    let cb_id = Identity::new(format!("smoke-cb-{sid}"), "");
    adapter.add(cb_id.clone(), Arc::new(CallbackServant { tx }));
    let cb_proxy = adapter.proxy_for(cb_id.clone(), cb_host);
    println!("callback adapter on {} advertised as {cb_host}:{}", adapter.local_addr(), adapter.port());

    let mut wctx = HashMap::new();
    wctx.insert("secret".to_owned(), write_secret.clone());
    let wserver = server.clone().with_context(wctx);

    wserver
        .invoke_void("addCallback", OpMode::Normal, |o| o.write_proxy(Some(&cb_proxy)))
        .await?;
    println!("addCallback ok");

    let new_id = wserver
        .invoke("addChannel", OpMode::Normal, |o| { o.write_string("smoke-test"); o.write_i32(0); }, |i| i.read_i32())
        .await?;
    println!("addChannel -> {new_id}");

    let state = wserver
        .invoke("getChannelState", OpMode::Idempotent, |o| o.write_i32(new_id), |i| read_channel(i))
        .await?;
    wserver
        .invoke_void("setChannelState", OpMode::Idempotent, |o| {
            o.write_i32(state.0);
            o.write_string("smoke-renamed");
            o.write_i32(state.2);
            o.write_i32_seq(&state.3);
            o.write_string("set by ice smoke test");
            o.write_bool(state.5);
            o.write_i32(state.6);
        })
        .await?;
    println!("setChannelState ok");

    wserver
        .invoke_void("removeChannel", OpMode::Normal, |o| o.write_i32(new_id))
        .await?;
    println!("removeChannel ok");

    // Collect callbacks for a moment.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    let mut got = 0;
    while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, rx.recv()).await {
        println!("callback: {ev}");
        got += 1;
    }
    println!("received {got} callback events (expect channelStateChanged + channelRemoved)");

    wserver
        .invoke_void("removeCallback", OpMode::Normal, |o| o.write_proxy(Some(&cb_proxy)))
        .await?;
    println!("removeCallback ok");
    conn.close();
    Ok(())
}
