//! Live tests against a running murmur (Mumble 1.5+) Ice endpoint.
//!
//! Skipped unless `MUMBLE_ICE_TEST_ADDR` (e.g. `127.0.0.1:16502`) is set.
//! - `MUMBLE_ICE_TEST_SECRET`: write secret (default `writesecret`).
//! - `MUMBLE_ICE_TEST_CALLBACK_HOST`: address murmur can reach this host at
//!   for callbacks (default `172.17.0.1`, the docker bridge).
//!
//! The server's data is treated as disposable, but every test restores or
//! removes what it creates so the suite is re-runnable. Tests share one
//! server, so they are serialized with a global lock.
//!
//! Run: `MUMBLE_ICE_TEST_ADDR=127.0.0.1:16502 cargo test -p mumble-ice --test live -- --nocapture`

use std::sync::Arc;
use std::time::Duration;

use ice::{Current, DispatchError, Identity, InputStream, ObjectAdapter, OutputStream, Servant};
use mumble_ice::*;
use tokio::sync::{mpsc, Mutex};

static LOCK: Mutex<()> = Mutex::const_new(());

/// SuperUser password the test environment uses. `superuser_password`
/// re-sets it to this value, so the environment is unchanged afterwards.
const SUPERUSER_PW: &str = "supertest";

async fn connect() -> Option<(Meta, Server)> {
    let addr = match std::env::var("MUMBLE_ICE_TEST_ADDR") {
        Ok(a) => a,
        Err(_) => {
            eprintln!("MUMBLE_ICE_TEST_ADDR not set; skipping live test");
            return None;
        }
    };
    let secret = std::env::var("MUMBLE_ICE_TEST_SECRET").unwrap_or_else(|_| "writesecret".into());
    let (host, port) = addr
        .rsplit_once(':')
        .expect("MUMBLE_ICE_TEST_ADDR is host:port");
    let conn = ice::Connection::connect(host, port.parse().expect("port"))
        .await
        .expect("connect");
    let meta = Meta::new(conn, Some(&secret)).await.expect("Meta::new");
    let booted = meta.get_booted_servers().await.expect("getBootedServers");
    let sid = *booted.first().expect("no booted virtual server");
    let server = meta.server(sid);
    Some((meta, server))
}

fn callback_host() -> String {
    std::env::var("MUMBLE_ICE_TEST_CALLBACK_HOST").unwrap_or_else(|_| "172.17.0.1".into())
}

macro_rules! assert_err {
    ($e:expr, $pat:pat) => {
        match $e {
            Err($pat) => {}
            other => panic!(
                "{}: expected {}, got {:?}",
                stringify!($e),
                stringify!($pat),
                other
            ),
        }
    };
}

fn info(pairs: &[(UserInfo, &str)]) -> UserInfoMap {
    pairs.iter().map(|(k, v)| (*k, v.to_string())).collect()
}

/// Unregister any leftover users with these exact names (earlier aborted run).
async fn purge_users(server: &Server, names: &[&str]) {
    for n in names {
        for (id, name) in server.get_registered_users(n).await.unwrap() {
            if name.eq_ignore_ascii_case(n) {
                server.unregister_user(id).await.unwrap();
            }
        }
    }
}

#[tokio::test]
async fn meta_and_lifecycle() {
    let _g = LOCK.lock().await;
    let Some((meta, server)) = connect().await else {
        return;
    };

    let v = meta.get_version().await.unwrap();
    println!("daemon version {v}");
    assert!(v.at_least(1, 5));
    assert!(meta.get_uptime().await.unwrap() >= 0);
    assert!(meta
        .get_slice()
        .await
        .unwrap()
        .contains("module MumbleServer"));
    let sums = meta.get_slice_checksums().await.unwrap();
    assert!(sums.contains_key("::MumbleServer::Server"), "{sums:?}");
    assert!(!meta.get_default_conf().await.unwrap().is_empty());

    assert_eq!(server.id().await.unwrap(), server.server_id());
    assert!(server.is_running().await.unwrap());
    assert!(server.get_uptime().await.unwrap() >= 0);
    // Already running.
    assert_err!(server.start().await, MumbleError::ServerBooted);

    // Full lifecycle on a throwaway virtual server.
    let tmp = meta.new_server().await.unwrap();
    println!("created virtual server {}", tmp.server_id());
    assert!(meta
        .get_all_servers()
        .await
        .unwrap()
        .contains(&tmp.server_id()));
    assert!(!tmp.is_running().await.unwrap());
    // Stopped server: NEED_SERVER ops say ServerBooted.
    assert_err!(tmp.get_uptime().await, MumbleError::ServerBooted);
    assert_err!(tmp.stop().await, MumbleError::ServerBooted);
    tmp.start().await.unwrap();
    assert!(tmp.is_running().await.unwrap());
    assert!(meta
        .get_booted_servers()
        .await
        .unwrap()
        .contains(&tmp.server_id()));
    assert!(tmp.get_uptime().await.unwrap() >= 0);
    // Must be stopped before delete.
    assert_err!(tmp.delete().await, MumbleError::ServerBooted);
    tmp.stop().await.unwrap();
    assert!(!tmp.is_running().await.unwrap());
    tmp.delete().await.unwrap();
    assert!(meta.get_server(tmp.server_id()).await.unwrap().is_none());
    assert_err!(tmp.id().await, MumbleError::NoSuchServer);
}

#[tokio::test]
async fn config() {
    let _g = LOCK.lock().await;
    let Some((_meta, server)) = connect().await else {
        return;
    };

    let key = "registerlocation";
    let orig = server.get_conf(key).await.unwrap();
    server.set_conf(key, "mumble-ice live test").await.unwrap();
    assert_eq!(server.get_conf(key).await.unwrap(), "mumble-ice live test");
    assert_eq!(
        server
            .get_all_conf()
            .await
            .unwrap()
            .get(key)
            .map(String::as_str),
        Some("mumble-ice live test")
    );
    // Empty value deletes the override.
    server.set_conf(key, "").await.unwrap();
    assert_eq!(server.get_conf(key).await.unwrap(), "");
    assert!(!server.get_all_conf().await.unwrap().contains_key(key));
    if !orig.is_empty() {
        server.set_conf(key, &orig).await.unwrap();
    }

    assert_err!(server.get_conf("key").await, MumbleError::WriteOnly);
    assert_err!(server.get_conf("passphrase").await, MumbleError::WriteOnly);

    // updateCertificate: garbage must be rejected with InvalidInputData and
    // leave the server running (we do not replace the real certificate).
    assert_err!(
        server
            .update_certificate("not a cert", "not a key", "")
            .await,
        MumbleError::InvalidInputData
    );
    assert!(server.is_running().await.unwrap());
}

#[tokio::test]
async fn superuser_password() {
    let _g = LOCK.lock().await;
    let Some((_meta, server)) = connect().await else {
        return;
    };

    server.set_superuser_password(SUPERUSER_PW).await.unwrap();
    assert_eq!(
        server
            .verify_password("SuperUser", SUPERUSER_PW)
            .await
            .unwrap(),
        PasswordCheck::Ok(0)
    );
    assert_eq!(
        server
            .verify_password("SuperUser", "definitely wrong")
            .await
            .unwrap(),
        PasswordCheck::BadPassword
    );
    assert_eq!(
        server
            .verify_password("no-such-user-mumble-ice", "x")
            .await
            .unwrap(),
        PasswordCheck::UnknownUser
    );
}

#[tokio::test]
async fn registration_and_texture() {
    let _g = LOCK.lock().await;
    let Some((_meta, server)) = connect().await else {
        return;
    };

    let name = "icetest-reg";
    // Names for the LIKE-wildcard check: '_' must be literal in search.
    let wild = "icetest_w";
    let decoy = "icetestxw";
    purge_users(&server, &[name, wild, decoy]).await;

    let id = server
        .register_user(&info(&[
            (UserInfo::Name, name),
            (UserInfo::Password, "pw-one"),
            (UserInfo::Email, "one@example.org"),
        ]))
        .await
        .unwrap();
    println!("registered {name} as {id}");
    assert!(id > 0);
    // Duplicate (case-insensitive) name.
    assert_err!(
        server
            .register_user(&info(&[(UserInfo::Name, "ICETEST-REG")]))
            .await,
        MumbleError::InvalidUser
    );

    let reg = server.get_registration(id).await.unwrap();
    println!("getRegistration: {reg:?}");
    assert_eq!(reg.get(&UserInfo::Name).map(String::as_str), Some(name));
    assert_eq!(
        reg.get(&UserInfo::Email).map(String::as_str),
        Some("one@example.org")
    );
    assert!(
        !reg.contains_key(&UserInfo::Password),
        "password must not be returned"
    );

    server
        .update_registration(
            id,
            &info(&[
                (UserInfo::Email, "two@example.org"),
                (UserInfo::Password, "pw-two"),
            ]),
        )
        .await
        .unwrap();
    let reg = server.get_registration(id).await.unwrap();
    assert_eq!(
        reg.get(&UserInfo::Email).map(String::as_str),
        Some("two@example.org")
    );
    assert_eq!(
        reg.get(&UserInfo::Name).map(String::as_str),
        Some(name),
        "merge keeps name"
    );

    assert_eq!(
        server.verify_password(name, "pw-two").await.unwrap(),
        PasswordCheck::Ok(id)
    );
    assert_eq!(
        server.verify_password(name, "pw-one").await.unwrap(),
        PasswordCheck::BadPassword
    );

    let names = server.get_user_names(&[id, 999_999]).await.unwrap();
    assert_eq!(names.get(&id).map(String::as_str), Some(name));
    assert_eq!(names.get(&999_999).map(String::as_str), Some(""));

    let ids = server
        .get_user_ids(&[
            "ICETEST-REG".to_string(),
            "no-such-user-mumble-ice".to_string(),
        ])
        .await
        .unwrap();
    println!("getUserIds: {ids:?}");
    assert_eq!(ids.get("ICETEST-REG"), Some(&id), "case-insensitive");
    assert_eq!(
        ids.get("no-such-user-mumble-ice"),
        Some(&-2),
        "unknown is -2"
    );

    // Raw filter: exact match, '%' wildcard, "" = all.
    let exact = server.get_registered_users(name).await.unwrap();
    assert_eq!(exact.get(&id).map(String::as_str), Some(name));
    let prefix = server.get_registered_users("icetest-r%").await.unwrap();
    assert!(prefix.contains_key(&id));
    let all = server.get_registered_users("").await.unwrap();
    assert!(all.contains_key(&id) && all.contains_key(&0), "{all:?}");
    assert!(server
        .get_registered_users("cetest-re")
        .await
        .unwrap()
        .is_empty());

    // Substring search with literal wildcard characters.
    let wid = server
        .register_user(&info(&[(UserInfo::Name, wild)]))
        .await
        .unwrap();
    let did = server
        .register_user(&info(&[(UserInfo::Name, decoy)]))
        .await
        .unwrap();
    let raw = server.get_registered_users(wild).await.unwrap();
    println!("raw LIKE {wild:?}: {raw:?}");
    assert!(
        raw.contains_key(&wid) && raw.contains_key(&did),
        "raw '_' is a wildcard"
    );
    // SQLite LIKE has no default escape character: backslash is literal.
    assert!(server
        .get_registered_users("%test\\_%")
        .await
        .unwrap()
        .is_empty());
    let found = server.search_registered_users("test_").await.unwrap();
    println!("search \"test_\": {found:?}");
    assert_eq!(found.keys().copied().collect::<Vec<_>>(), vec![wid]);
    let found = server.search_registered_users("TEST-R").await.unwrap();
    assert_eq!(found.keys().copied().collect::<Vec<_>>(), vec![id]);
    let found = server.search_registered_users("%").await.unwrap();
    assert!(found.is_empty(), "'%' must be literal: {found:?}");
    server.unregister_user(wid).await.unwrap();
    server.unregister_user(did).await.unwrap();

    // Texture round trip.
    assert!(server.get_texture(id).await.unwrap().0.is_empty());
    let blob: Vec<u8> = b"\x89PNG\r\n\x1a\nnot-really-a-png"
        .iter()
        .copied()
        .chain(0..=255u8)
        .collect();
    server.set_texture(id, &blob).await.unwrap();
    assert_eq!(server.get_texture(id).await.unwrap().0, blob);
    server.set_texture(id, &[]).await.unwrap();
    assert!(server.get_texture(id).await.unwrap().0.is_empty());
    assert_err!(
        server.set_texture(0, &blob).await,
        MumbleError::InvalidTexture
    );
    assert_err!(server.get_texture(999_999).await, MumbleError::InvalidUser);

    assert_err!(
        server.get_registration(999_999).await,
        MumbleError::InvalidUser
    );
    assert_err!(server.unregister_user(0).await, MumbleError::InvalidUser);
    server.unregister_user(id).await.unwrap();
    assert_err!(server.get_registration(id).await, MumbleError::InvalidUser);
    assert_eq!(
        server.verify_password(name, "pw-two").await.unwrap(),
        PasswordCheck::UnknownUser
    );
}

#[tokio::test]
async fn channels_and_acl() {
    let _g = LOCK.lock().await;
    let Some((_meta, server)) = connect().await else {
        return;
    };

    // Leftovers from an aborted run. Removal is recursive, so a child may
    // already be gone by the time we get to it.
    for (id, c) in server.get_channels().await.unwrap() {
        if c.name.starts_with("icetest-") {
            match server.remove_channel(id).await {
                Ok(()) | Err(MumbleError::InvalidChannel) => {}
                Err(e) => panic!("cleanup of channel {id}: {e}"),
            }
        }
    }

    // Callback registration: setChannelState must produce an event.
    let adapter = ObjectAdapter::bind("0.0.0.0:0").await.unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let cb_id = Identity::new("icetest-server-cb", "");
    adapter.add(
        cb_id.clone(),
        Arc::new(ServerCallbackServant::new(server.server_id(), tx)),
    );
    let cb = adapter.proxy_for(cb_id, &callback_host());
    server.add_callback(&cb).await.unwrap();

    let cid = server.add_channel("icetest-chan", 0).await.unwrap();
    let sub = server.add_channel("icetest-sub", cid).await.unwrap();
    let mut st = server.get_channel_state(cid).await.unwrap();
    assert_eq!(st.name, "icetest-chan");
    assert_eq!(st.parent, 0);
    st.name = "icetest-renamed".into();
    st.description = "<b>desc</b>".into();
    st.position = 7;
    server.set_channel_state(&st).await.unwrap();
    let st2 = server.get_channel_state(cid).await.unwrap();
    assert_eq!(st2.name, "icetest-renamed");
    assert_eq!(st2.description, "<b>desc</b>");
    assert_eq!(st2.position, 7);
    assert!(server.get_channels().await.unwrap().contains_key(&cid));
    let tree = server.get_tree().await.unwrap();
    let node = tree
        .children
        .iter()
        .find(|t| t.channel.id == cid)
        .expect("channel in tree");
    assert_eq!(
        node.children
            .iter()
            .map(|t| t.channel.id)
            .collect::<Vec<_>>(),
        vec![sub]
    );

    let ev = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match rx.recv().await {
                Some(Event::Server {
                    event: ServerEvent::ChannelStateChanged(c),
                    ..
                }) if c.id == cid => return c,
                Some(_) => continue,
                None => panic!("callback channel closed"),
            }
        }
    })
    .await
    .expect("channelStateChanged callback");
    assert_eq!(ev.name, "icetest-renamed");
    server.remove_callback(&cb).await.unwrap();

    // Server text to a channel with nobody in it is accepted.
    server
        .send_message_channel(cid, true, "hello from mumble-ice")
        .await
        .unwrap();
    assert_err!(
        server.send_message_channel(999_999, false, "x").await,
        MumbleError::InvalidChannel
    );

    // --- ACL ---
    let before = server.get_acl(sub).await.unwrap();
    println!("initial ACL of sub: {before:?}");
    assert!(before.inherit);
    assert!(
        before.acls.iter().all(|a| a.inherited),
        "fresh channel has no own ACLs"
    );
    let inherited_acls = before.acls.len();
    assert!(inherited_acls > 0, "root's default ACLs apply to subs");
    assert!(before.groups.iter().all(|g| g.inherited));

    let mut acls = before.acls.clone();
    acls.push(Acl {
        apply_here: true,
        apply_subs: false,
        inherited: false,
        userid: -1,
        group: "icetestgrp".into(),
        allow: perm::SPEAK | perm::LISTEN,
        deny: perm::MAKE_CHANNEL,
    });
    let mut groups = before.groups.clone();
    groups.push(Group {
        name: "icetestgrp".into(),
        inherited: false,
        inherit: true,
        inheritable: true,
        add: vec![0],
        remove: vec![],
        members: vec![],
    });
    // Sends inherited entries back too; set_acl must strip them.
    server.set_acl(sub, &acls, &groups, true).await.unwrap();
    let after = server.get_acl(sub).await.unwrap();
    println!("ACL after set: {after:?}");
    assert!(after.inherit);
    assert_eq!(
        after.acls.iter().filter(|a| a.inherited).count(),
        inherited_acls
    );
    let own: Vec<&Acl> = after.acls.iter().filter(|a| !a.inherited).collect();
    assert_eq!(own.len(), 1, "inherited ACLs were not duplicated as own");
    assert_eq!(own[0].group, "icetestgrp");
    assert_eq!(own[0].allow, perm::SPEAK | perm::LISTEN);
    assert_eq!(own[0].deny, perm::MAKE_CHANNEL);
    let g = after
        .groups
        .iter()
        .find(|g| g.name == "icetestgrp")
        .expect("group");
    assert!(!g.inherited);
    assert_eq!(g.add, vec![0]);
    assert_eq!(g.members, vec![0]);
    assert_eq!(
        after.groups.iter().filter(|g| !g.inherited).count(),
        1,
        "inherited groups were not copied into the channel"
    );

    // The quirk set_acl guards against: sent raw, inherited entries are
    // stored as the channel's own.
    server
        .proxy()
        .invoke_void("setACL", ice::OpMode::Idempotent, |o| {
            o.write_i32(sub);
            after.acls.encode(o);
            Vec::<Group>::new().encode(o);
            o.write_bool(true);
        })
        .await
        .unwrap();
    let raw = server.get_acl(sub).await.unwrap();
    assert_eq!(
        raw.acls.iter().filter(|a| !a.inherited).count(),
        inherited_acls + 1,
        "raw setACL keeps inherited entries: {raw:?}"
    );

    // Stop inheriting. Murmur still lists the ancestors' ACLs as
    // inherited (they no longer apply); our own ACL is unchanged.
    server
        .set_acl(sub, &after.acls, &after.groups, false)
        .await
        .unwrap();
    let noinh = server.get_acl(sub).await.unwrap();
    println!("ACL with inherit=false: {noinh:?}");
    assert!(!noinh.inherit);
    assert_eq!(
        noinh.acls.iter().filter(|a| a.inherited).count(),
        inherited_acls
    );
    let own: Vec<&Acl> = noinh.acls.iter().filter(|a| !a.inherited).collect();
    assert_eq!(own.len(), 1);
    assert_eq!(own[0].group, "icetestgrp");

    // Clear.
    server.set_acl(sub, &[], &[], true).await.unwrap();
    let cleared = server.get_acl(sub).await.unwrap();
    assert_eq!(cleared, before);

    assert_err!(server.get_acl(999_999).await, MumbleError::InvalidChannel);

    // --- removal ---
    assert_err!(server.remove_channel(0).await, MumbleError::InvalidChannel);
    server.remove_channel(cid).await.unwrap();
    assert_err!(
        server.get_channel_state(cid).await,
        MumbleError::InvalidChannel
    );
    assert_err!(
        server.get_channel_state(sub).await,
        MumbleError::InvalidChannel
    );
}

#[tokio::test]
async fn bans() {
    let _g = LOCK.lock().await;
    let Some((_meta, server)) = connect().await else {
        return;
    };

    let orig: Vec<Ban> = server
        .get_bans()
        .await
        .unwrap()
        .into_iter()
        .filter(|b| !b.reason.starts_with("icetest"))
        .collect();
    let v4 = Ban {
        name: "icetest-v4".into(),
        reason: "icetest v4".into(),
        duration: 3600,
        ..Ban::new("203.0.113.0".parse().unwrap(), 24)
    };
    let v6 = Ban {
        hash: "0123456789abcdef0123456789abcdef01234567".into(),
        reason: "icetest v6".into(),
        ..Ban::new("2001:db8::".parse().unwrap(), 32)
    };
    let mut list = orig.clone();
    list.push(v4.clone());
    list.push(v6.clone());
    server.set_bans(&list).await.unwrap();
    let got = server.get_bans().await.unwrap();
    println!("bans: {got:?}");
    let g4 = got
        .iter()
        .find(|b| b.reason == "icetest v4")
        .expect("v4 ban");
    assert_eq!(g4, &v4);
    assert_eq!(g4.ip(), Some("203.0.113.0".parse().unwrap()));
    assert_eq!(g4.bits, 120);
    let g6 = got
        .iter()
        .find(|b| b.reason == "icetest v6")
        .expect("v6 ban");
    assert_eq!(g6, &v6);
    assert_eq!(got.len(), orig.len() + 2);

    // Whole-list replace.
    server.set_bans(&orig).await.unwrap();
    assert_eq!(server.get_bans().await.unwrap(), orig);
}

#[tokio::test]
async fn logs() {
    let _g = LOCK.lock().await;
    let Some((_meta, server)) = connect().await else {
        return;
    };

    let len = server.get_log_len().await.unwrap();
    println!("log length {len}");
    assert!(len >= 4, "need a few log lines (server boot logs some)");
    let first5 = server.get_log(0, 5).await.unwrap();
    assert_eq!(first5.len(), 5.min(len as usize));
    assert!(
        first5.windows(2).all(|w| w[0].timestamp >= w[1].timestamp),
        "newest first"
    );
    for e in &first5 {
        println!("  {} {}", e.timestamp, e.txt);
    }
    // offset/count semantics (the 1.5 quirk: `last` is a count).
    let mid = server.get_log(1, 2).await.unwrap();
    assert_eq!(mid.len(), 2);
    let first3 = server.get_log(0, 3).await.unwrap();
    assert_eq!(&mid[..], &first3[1..3]);
    let tail = server.get_log(len - 1, 10).await.unwrap();
    assert_eq!(tail.len(), 1);
    assert!(server.get_log(len, 10).await.unwrap().is_empty());
}

/// Operations that need a connected user. No client is connected in the
/// test environment, so each must fail with `InvalidSession`. For the
/// listener ops and `sendWelcomeMessage` (no throws clause in the 1.5
/// slice) this also checks the undeclared exceptions are mapped. Observed
/// on 1.5.735: they arrive as ordinary user-exception replies, not as
/// UnknownUserException.
#[tokio::test]
async fn session_ops_invalid_session() {
    let _g = LOCK.lock().await;
    let Some((_meta, server)) = connect().await else {
        return;
    };

    let users = server.get_users().await.unwrap();
    let s = (1..).find(|s| !users.contains_key(s)).unwrap() + 1000;

    use MumbleError::InvalidSession as IS;
    assert_err!(server.get_state(s).await, IS);
    let u = User {
        session: s,
        ..Default::default()
    };
    assert_err!(server.set_state(&u).await, IS);
    assert_err!(server.kick_user(s, "bye").await, IS);
    assert_err!(server.send_message(s, "hi").await, IS);
    assert_err!(server.get_certificate_list(s).await, IS);
    assert_err!(server.has_permission(s, 0, perm::SPEAK).await, IS);
    assert_err!(server.effective_permissions(s, 0).await, IS);
    assert_err!(server.add_user_to_group(0, s, "g").await, IS);
    assert_err!(server.remove_user_from_group(0, s, "g").await, IS);
    assert_err!(server.redirect_whisper_group(s, "a", "b").await, IS);

    // Undeclared in the 1.5 slice. Pin down what murmur actually sends.
    let raw = server
        .proxy()
        .invoke_void("startListening", ice::OpMode::Idempotent, |o| {
            o.write_i32(s);
            o.write_i32(0);
        })
        .await;
    println!("raw startListening(bad session): {raw:?}");
    match raw {
        Err(ice::IceError::User(u)) => {
            assert_eq!(u.most_derived(), "::MumbleServer::InvalidSessionException")
        }
        other => panic!("expected a user-exception reply, got {other:?}"),
    }
    assert_err!(server.start_listening(s, 0).await, IS);
    assert_err!(server.stop_listening(s, 0).await, IS);
    assert_err!(server.is_listening(s, 0).await, IS);
    assert_err!(server.get_listening_channels(s).await, IS);
    assert_err!(server.get_listener_volume_adjustment(0, s).await, IS);
    assert_err!(server.set_listener_volume_adjustment(0, s, 0.5).await, IS);
    assert_err!(server.send_welcome_message(&[s]).await, IS);
    // Undeclared InvalidChannel too (channel is checked before session).
    assert_err!(
        server.start_listening(s, 999_999).await,
        MumbleError::InvalidChannel
    );
    assert_err!(
        server.get_listening_users(999_999).await,
        MumbleError::InvalidChannel
    );
    // Needs no session.
    assert!(server.get_listening_users(0).await.unwrap().is_empty());
    server.send_welcome_message(&[]).await.unwrap();
}

struct ProbeContextCallback;

impl Servant for ProbeContextCallback {
    fn ice_ids(&self) -> Vec<String> {
        vec!["::MumbleServer::ServerContextCallback".into()]
    }
    fn dispatch(
        &self,
        _: &Current,
        _: &mut InputStream<'_>,
    ) -> std::result::Result<OutputStream, DispatchError> {
        Ok(OutputStream::new())
    }
}

/// Minimal `ServerAuthenticator`: rejects the password of `PROBE_USER`
/// (-1) and falls through (-2) for everyone else.
struct ProbeAuthenticator {
    calls: mpsc::UnboundedSender<String>,
}

const PROBE_USER: &str = "icetest-auth-probe";

impl Servant for ProbeAuthenticator {
    fn ice_ids(&self) -> Vec<String> {
        vec!["::MumbleServer::ServerAuthenticator".into()]
    }
    fn dispatch(
        &self,
        current: &Current,
        i: &mut InputStream<'_>,
    ) -> std::result::Result<OutputStream, DispatchError> {
        let mut o = OutputStream::new();
        match current.operation.as_str() {
            "authenticate" => {
                let name = i.read_string()?;
                let _pw = i.read_string()?;
                let _certs = Vec::<Bytes>::decode(i)?;
                let _certhash = i.read_string()?;
                let _strong = i.read_bool()?;
                let _ = self.calls.send(name.clone());
                o.write_string(""); // out newname
                o.write_size(0); // out groups
                o.write_i32(if name == PROBE_USER { -1 } else { -2 });
            }
            "nameToId" => {
                let _ = i.read_string()?;
                o.write_i32(-2);
            }
            "idToName" => {
                let _ = i.read_i32()?;
                o.write_string("");
            }
            "idToTexture" => {
                let _ = i.read_i32()?;
                o.write_size(0);
            }
            "getInfo" => {
                let _ = i.read_i32()?;
                o.write_size(0); // out info
                o.write_bool(false);
            }
            _ => return Err(DispatchError::OperationNotExist),
        }
        Ok(o)
    }
}

#[tokio::test]
async fn context_callbacks_and_authenticator() {
    let _g = LOCK.lock().await;
    let Some((_meta, server)) = connect().await else {
        return;
    };

    let adapter = ObjectAdapter::bind("0.0.0.0:0").await.unwrap();
    let host = callback_host();

    let ctx_id = Identity::new("icetest-ctx", "");
    adapter.add(ctx_id.clone(), Arc::new(ProbeContextCallback));
    let ctx_cb = adapter.proxy_for(ctx_id, &host);
    assert_err!(
        server
            .add_context_callback(999_999, "icetest", "Ice test", &ctx_cb, perm::CONTEXT_USER)
            .await,
        MumbleError::InvalidSession
    );
    server.remove_context_callback(&ctx_cb).await.unwrap();

    // Authenticator: wired in, it turns UnknownUser into BadPassword for
    // the probe name.
    assert_eq!(
        server.verify_password(PROBE_USER, "x").await.unwrap(),
        PasswordCheck::UnknownUser
    );
    let (tx, mut rx) = mpsc::unbounded_channel();
    let auth_id = Identity::new("icetest-auth", "");
    adapter.add(auth_id.clone(), Arc::new(ProbeAuthenticator { calls: tx }));
    let auth = adapter.proxy_for(auth_id, &host);
    server.set_authenticator(&auth).await.unwrap();
    let r = server.verify_password(PROBE_USER, "x").await.unwrap();
    assert_eq!(
        rx.try_recv().ok().as_deref(),
        Some(PROBE_USER),
        "authenticator was called"
    );
    assert_eq!(r, PasswordCheck::BadPassword);
    // Falls through to the database for others.
    assert_eq!(
        server
            .verify_password("SuperUser", SUPERUSER_PW)
            .await
            .unwrap(),
        PasswordCheck::Ok(0)
    );

    // Murmur has no "unset": installing an unreachable authenticator
    // disconnects the old one first, then fails the checkedCast.
    let dead = adapter.proxy_for(Identity::new("icetest-nobody", ""), &host);
    assert_err!(
        server.set_authenticator(&dead).await,
        MumbleError::InvalidCallback
    );
    while rx.try_recv().is_ok() {}
    assert_eq!(
        server.verify_password(PROBE_USER, "x").await.unwrap(),
        PasswordCheck::UnknownUser
    );
    assert!(
        rx.try_recv().is_err(),
        "old authenticator no longer consulted"
    );
}
