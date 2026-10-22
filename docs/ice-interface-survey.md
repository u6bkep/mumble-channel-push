# Mumble server Ice interface survey (for a Rust phpMumbleAdmin replacement)

Produced 2026-10-21 by an Opus subagent. Line citations are against the v1.5.735 tag
(extracted copies in scratchpad/v15/). Slice citations are against
mumble-channel-push/slices/MumbleServer_v1_5_735.ice (byte-identical to the tag).

## 0. Corrections to the brief

1. ice.rs is NOT a hand-written Ice client. build.rs runs slice2cpp, compiles ffi/shim.cpp
   against the ZeroC Ice C++11 runtime (libIce++11), bindgen generates bindings. src/ice.rs
   is a safe wrapper over that C ABI. reference/ice-rs (cemoktra/ice-rs, pure Rust) is
   vendored, gitignored, not a dependency.
2. The server source checkout (mumble/) is master (v1.6.870-411-gc7a8993ca). Deployed server
   is ghcr.io/mumble-voip/mumble-server:v1.5.735-3.

## A. Object model

Module `MumbleServer` (renamed from `Murmur` in 1.5). Adapter "Mumble Server":
- Identity `Meta` = singleton Meta servant.
- Category `s`, name `<server_id>` = Server servant, one servant for all ids via ServantLocator.
- Server.ice_ping throws ObjectNotExist for unknown id.

Interfaces: Meta (amd), Server (amd), MetaCallback, ServerCallback, ServerContextCallback,
ServerAuthenticator, ServerUpdatingAuthenticator extends ServerAuthenticator.

Structs:
- User: session, userid(-1 anon), mute, deaf, suppress, prioritySpeaker, selfMute, selfDeaf,
  recording, channel, name, onlinesecs, bytespersec, version, version2(long), release, os,
  osversion, identity, context(base64), comment(full HTML), address(16-byte IPv6,
  IPv4 as ::ffff:a.b.c.d), tcponly, idlesecs, udpPing, tcpPing.
- Channel: id(root 0), name, parent(-1 root), links(IntList), description(HTML), temporary, position.
- Group: name, inherited(ro), inherit, inheritable, add, remove, members(ro, effective).
- ACL: applyHere, applySubs, inherited(ro), userid(-1 = group ACL), group, allow, deny.
- Ban: address(16 bytes), bits(/128 prefix), name, hash(cert sha1 hex), reason, start(unix), duration(0=permanent).
- LogEntry: timestamp, txt. TextMessage: sessions, channels, trees, text.
- class Tree: c, children, users (Slice class, object graph; sorted).
Typedefs: IntList IdList NameList GroupNameList ChannelList UserList GroupList ACLList LogList
BanList ServerList; Texture CertificateDer NetAddress (byte seqs); CertificateList;
UserMap<int,User> ChannelMap NameMap<int,string> IdMap<string,int> ConfigMap<string,string>;
UserInfoMap<UserInfo,string>.
Enums: UserInfo {UserName=0, UserEmail, UserComment, UserHash, UserPassword, UserLastActive,
UserKDFIterations=6}. ChannelInfo {ChannelDescription, ChannelPosition} unused.
Permission constants: Write 0x1 Traverse 0x2 Enter 0x4 Speak 0x8 MuteDeafen 0x10 Move 0x20
MakeChannel 0x40 LinkChannel 0x80 Whisper 0x100 TextMessage 0x200 MakeTempChannel 0x400
Kick 0x10000 Ban 0x20000 Register 0x40000 RegisterSelf 0x80000 ResetUserContent 0x100000.
MISSING from slice: Listen = 0x800 (honoured by setACL). Context flags: Server 1 Channel 2 User 4.
Exceptions (all extend MurmurException in 1.5): InvalidSession, InvalidChannel, InvalidServer
(never thrown), ServerBooted, ServerFailure, InvalidUser, InvalidTexture, InvalidCallback,
InvalidSecret, NestingLimit, WriteOnly (getConf key/passphrase), InvalidInputData
(updateCertificate). Unknown server id -> Ice ObjectNotExistException.

## B. Operations

Access control (scripts/generateIceWrapper.py at tag): ALL / READ / WRITE classes.
ini keys: icesecret (alias of icesecretread), icesecretread, icesecretwrite (defaults to read
secret if unset). READ ops: open if read secret unset, else context "secret" must equal read
or write secret. WRITE ops: open if both unset, else must equal write secret. Empty-string
secret => every op in that class throws InvalidSecretException. Context key is "secret".
Dispatch: all AMD, posted to the Qt main thread (serialized with server event loop).
NEED_SERVER_EXISTS = works on stopped servers; NEED_SERVER = ServerBootedException if not running.

### Meta
| op | sig | access | notes |
| getServer | (int id)->Server* | READ | null proxy for unknown id |
| newServer | ()->Server* | WRITE | DB row id=max+1 (min 1); does NOT boot |
| getBootedServers | ()->ServerList | READ | |
| getAllServers | ()->ServerList | READ | |
| getDefaultConf | ()->ConfigMap | READ | global ini; filters key/passphrase; INCLUDES password, registerpassword, certificate PEM |
| getVersion | (out major,minor,patch,text) | ALL | |
| addCallback | (MetaCallback*) | WRITE | stored oneway, connectionCached(false), timeout 5000 |
| removeCallback | (MetaCallback*) | WRITE | |
| getUptime | ()->int | ALL | process uptime |
| getSlice | ()->string | none | no secret check |
| getSliceChecksums | ()->dict | ALL | |

### Server: lifecycle
| isRunning ()->bool | READ | works stopped |
| start () | WRITE | ServerBooted if running; ServerFailure if boot fails; does NOT persist boot=true |
| stop () | WRITE | Meta::kill: emits MetaCallback.stopped, DROPS all ServerCallbacks + authenticator for that server; does NOT persist boot=false (use setConf("boot","false")) |
| delete () | WRITE | must be stopped; deletes only servers row |
| id ()->int | READ | |
| getUptime ()->int | READ | |

### Server: config
| getConf (key)->string | READ | works stopped; per-server DB override only, "" = unset; key/passphrase -> WriteOnlyException |
| getAllConf ()->ConfigMap | READ | overrides only, minus key/passphrase |
| setConf (key,value) | WRITE | works stopped; empty/whitespace value DELETES key; serverpassword stored as password; if running calls setLiveConf |
| setSuperuserPassword (pw) | WRITE | works stopped; PBKDF2; creates user 0 SuperUser if missing |

### Server: logs
| getLog (first,last)->LogList | READ | works stopped; QUIRK: last is a COUNT (SQL LIMIT first,last, ORDER BY msgtime DESC); getLog(0,50)=newest 50. Master changed to true range |
| getLogLen ()->int | READ | COUNT(*) |
Retention: global logdays; negative disables DB logging.

### Server: connected users
| getUsers ()->UserMap | READ | Authenticated users only |
| getState (session)->User | READ | |
| setState (User) | WRITE | applies only channel, mute, deaf, suppress, prioritySpeaker, name, comment. deaf forces mute; unmute clears deaf. Comment change on registered user persisted via setInfo. name renames live session only. Move bypasses ACLs/limits. Emits userStateChanged |
| kickUser (session,reason) | WRITE | broadcasts UserRemove then disconnects; userDisconnected fires |
| getCertificateList (session)->CertificateList | READ | DER chain |
| hasPermission (session,channelid,perm)->bool | READ | true if ANY bit granted |
| effectivePermissions (session,channelid)->int | READ | |

### Server: text messages
| sendMessage (session,text) | WRITE | no actor (server message); bypasses length/HTML checks; does NOT fire userTextMessage |
| sendMessageChannel (channelid,tree,text) | WRITE | same; broadcast = channel 0 tree=true |
| sendWelcomeMessage (IdList receiverUserIDs) | WRITE | IDs are SESSIONS; sends ServerConfig with welcometext; invalid session -> InvalidSessionException (undeclared in slice -> UnknownUserException) |

### Server: channels
| getChannels ()->ChannelMap | READ | |
| getTree ()->Tree | READ | |
| getChannelState (id)->Channel | READ | |
| setChannelState (Channel) | WRITE | applies name, parent, links, description, position; temporary ignored. Loop/nesting -> InvalidChannel/NestingLimit. NO name regex or sibling-uniqueness check. Emits channelStateChanged |
| removeChannel (id) | WRITE | root -> InvalidChannel. Recursive; users moved to nearest enterable non-full parent (userStateChanged each); channelRemoved per channel |
| addChannel (name,parent)->int | WRITE | permanent; broadcasts ChannelState; does NOT emit channelCreated (only Messages.cpp:1363 for client-created); skips channelcountlimit and channelname regex; checks nesting only |

### Server: ACLs and groups
| getACL (channelid, out acls, out groups, out inherit) | READ | ACLs from ancestor chain while inheritACL, ancestors only if applySubs, inherited=true. Groups = every group visible; inherited-only group has empty add/remove, inherited=true; members computed |
| setACL (channelid,acls,groups,inherit) | WRITE | REPLACES channel's own ACLs+groups. Does NOT filter inherited entries (caller must strip inherited==true). allow/deny masked with ChanACL::All. Temp group memberships preserved. Clears ACL cache, persists. No callback |
| addUserToGroup (channelid,session,group) | WRITE | temporary membership (not persisted), stored as -session; empty group -> InvalidChannel |
| removeUserFromGroup (channelid,session,group) | WRITE | |
| redirectWhisperGroup (session,source,target) | WRITE | empty target removes |

### Server: registration
| getRegisteredUsers (filter)->NameMap | READ | filter goes raw into SQL `name LIKE ?` (add % yourself); "" = all; names+ids only |
| getRegistration (userid)->UserInfoMap | READ | name, UserLastActive (DB datetime string), email, comment, hash, maybe KDF iters; NO password; empty -> InvalidUserException |
| registerUser (UserInfoMap)->int | WRITE | needs UserName; username regex + unique (case-insens) else InvalidUser; id=max+1 (<1e9); UserPassword hashed |
| unregisterUser (userid) | WRITE | id<=0 refused; strips from all ACLs/groups; clears session ACL caches |
| updateRegistration (userid,UserInfoMap) | WRITE | merge; password hashed (PBKDF2, UserKDFIterations or global); UserLastActive ignored; rename unique but NOT regex-checked; comment pushed live; name change NOT pushed live in 1.5.735 |
| verifyPassword (name,pw)->int | READ | full authenticate path; userid / -1 bad pw / -2 unknown / -3 temp failure; may upgrade stored hash |
| getUserNames (IdList)->NameMap | READ | "" for unknown |
| getUserIds (NameList)->IdMap | READ | case-insens; slice says -1 unknown, impl returns -2 |

### Server: textures
| getTexture (userid)->Texture | READ | registered only; raw bytes; legacy 600x60 BGRA returned qCompressed |
| setTexture (userid,Texture) | WRITE | any bytes (PNG/JPEG); exactly 144000 bytes = legacy raw; empty removes; userid<=0 -> InvalidTexture. BUG: broadcast looks up qhUsers by userid but map is session-keyed |
Comments: live via setState.comment; offline via updateRegistration UserComment. No reset-content op.

### Server: certificate
| updateCertificate (certPem,keyPem,passphrase) | WRITE | validates parse/decrypt/match else InvalidInputData; stores certificate/key/passphrase in per-server config; reinit TLS LIVE |

### Server: channel listeners (slice param "userid" is actually SESSION; all WRITE incl. getters; need user connected)
startListening(session,channelid) (no perm/limit checks), stopListening, isListening->bool,
getListeningChannels(session)->IntList, getListeningUsers(channelid)->IntList(sessions),
getListenerVolumeAdjustment(channelid,session)->float, setListenerVolumeAdjustment(channelid,session,factor).

### Server: context menu actions
| addContextCallback (session,action,text,ServerContextCallback*,ctx) | WRITE | per session; ctx must include Server|Channel|User; oneway 5s timeout; cleared on disconnect |
| removeContextCallback (cb) | WRITE | |

### Server: callbacks / authenticators
| addCallback (ServerCallback*) | WRITE | needs running server; checkedCast => server must reach your endpoint at registration or InvalidCallback; stored oneway, connectionCached(false) |
| removeCallback | WRITE | |
| setAuthenticator (ServerAuthenticator*) | WRITE | checkedCast 5s timeout; Updating variant registered if implemented; any failure later removes it |

### Bans
| getBans ()->BanList | READ |
| setBans (BanList) | WRITE | whole-list replace, no validation; applies to new connections only; bits=0 matches everything (hash-only ban => zero address bits=128); IPv4 prefix = 96+n; caller sets start; stale start+duration pruned on next connect. Likely bug: partial-byte mask uses htons on uint8 -> non-byte-aligned prefixes round down to /8 multiples (unverified) |

## C. Callbacks

MetaCallback: started(Server*), stopped(Server*).
ServerCallback (all idempotent): userConnected(User), userDisconnected(User),
userStateChanged(User), userTextMessage(User, TextMessage), channelCreated(Channel),
channelRemoved(Channel), channelStateChanged(Channel).
ServerContextCallback: contextAction(action, User, session(0 if none), channelid(-1 if none)).
ServerAuthenticator (SYNCHRONOUS; never call back into Server/Meta => deadlock):
authenticate(name,pw,certs,certhash,certstrong, out newname, out groups)->int (>=0 id, -1 fail,
-2 fallthrough, -3 temp); getInfo(id, out info)->bool; nameToId(name)->int(-2); idToName(id)->string;
idToTexture(id)->Texture.
ServerUpdatingAuthenticator adds: registerUser(info)->int; unregisterUser(id)->int;
getRegisteredUsers(filter); setInfo(id,info)->int; setTexture(id,tex)->int.

Delivery: from Qt main thread, oneway, connectionCached(false): server opens a NEW outbound
TCP connection to your endpoint per call (no bidir). Any exception removes the callback
silently (logged to server log). Server.stop drops all callbacks => need MetaCallback and
re-register in started().

Which actions fire which events:
- userConnected: client auth only
- userDisconnected: any disconnect incl. kickUser
- userStateChanged: client changes; Ice setState; removeChannel moves; comment via updateRegistration
- channelCreated: CLIENT-created only, not Ice addChannel
- channelStateChanged: client edits; Ice setChannelState
- channelRemoved: any removal
- userTextMessage: client messages only, not Ice sendMessage*
NO events for ACL/group, bans, registrations, config, or log.

## D. Config via Ice

Two layers: global ini defaults (Meta.getDefaultConf) and per-server DB overrides
(getConf/getAllConf/setConf). Effective = override else default; exception: port default is
ini port + server_id - 1. Panel must merge. getConf "" = unset. setConf(k,"") deletes.
Server-side Ice.MessageSizeMax matters for big avatars/logs/trees.

Per-server keys honoured (Server::readParams + Cert.cpp): host password port timeout bandwidth
users usersperchannel textmessagelength imagemessagelength allowhtml defaultchannel
rememberchannel rememberchannelduration welcometext welcometextfile registername
registerpassword registerhostname registerlocation registerurl bonjour allowping certrequired
forceExternalAuth suggestversion suggestpositional suggestpushtotalk opusthreshold
channelnestinglimit channelcountlimit username channelname messagelimit messageburst
pluginmessageburst mpluginessagelimit(typo) broadcastlistenervolumeadjustments certificate
key passphrase sslDHParams. boot read only at process start.

LIVE (setLiveConf): password/serverpassword timeout usersperchannel defaultchannel
rememberchannel rememberchannelduration bandwidth users textmessagelength imagemessagelength
allowhtml welcometext(new conns only) registername(+root rename) registerpassword
registerhostname registerlocation registerurl certrequired forceExternalAuth bonjour allowping
allowrecording(live only; lost on restart) username channelname suggestversion
suggestpositional suggestpushtotalk opusthreshold channelnestinglimit channelcountlimit
messagelimit messageburst broadcastlistenervolumeadjustments.
RESTART: host port welcometextfile pluginmessageburst certificate key passphrase sslDHParams
(or updateCertificate live).
Broken: pluginmessagelimit (only misspelled mpluginessagelimit works, restart only);
allowrecording per-server lost on restart.
GLOBAL ONLY: listenersperchannel listenersperuser kdfiterations legacypasswordhash obfuscate
sendversion sslCiphers logdays database ice/icesecret* autoban*.

## E. Already in the Rust client (via ffi/shim.cpp)

Ice C++11 runtime, Ice.ImplicitContext=Shared, Ice.MessageSizeMax=65535, proxy
"Meta -e 1.0:tcp -h host -p port".
- connect: ice_ping, checkedCast, getBootedServers, id() per server
- version(): Meta.getVersion
- booted_servers(): cached at connect, no re-query
- channels(sid): getChannels (maps id,parent,position,name only)
- users(sid): getUsers (session,userid,channel,onlinesecs,mute/deaf/suppress/selfMute/selfDeaf,name)
- conf(sid,key): getConf
- register_callbacks(sid,sink): adapter on tcp -h callback_host ephemeral port, servant callback-<sid>, addCallback
Secret: set once on shared implicit context. Callbacks: six events via C trampolines on Ice
dispatch threads; userTextMessage dropped.
NOT implemented: MetaCallback, removeCallback, re-registration, server list refresh, any writes.

## F. Surprises / limits

1. Ice addChannel fires no channelCreated; Ice sendMessage* fires no userTextMessage.
2. Listener ops and sendWelcomeMessage have no throws clause in 1.5 slice -> UnknownUserException. Fixed on master.
3. "userid" means session in listener ops and sendWelcomeMessage.
4. getLog last is a count.
5. getRegisteredUsers is raw SQL LIKE.
6. setACL does not strip inherited entries.
7. setBans whole-list replace, no validation (see Bans above).
8. setTexture broadcast bug.
9. Secrets readable with read secret: getConf("password"), getConf("registerpassword"),
   getDefaultConf()["password"]. Server puts WRITE secret in its own implicit context, so every
   callback request murmur sends carries the write secret.
10. Encoding: UTF-8 with NULs stripped; context base64; 16-byte addresses; DER certs; raw
    textures; HTML comments/descriptions; Tree is a Slice class.
11. NOT reachable via Ice: channel max users (uiMaxUsers); temp channel creation; user cert
    hash/email/strong flag (hash the DER chain yourself); per-user packet/crypto stats; registered
    users' last channel and bulk last_active; effective merged config; welcometextfile contents;
    Listen constant; ACL/ban/registration events; live rename of registered user in 1.5.735.
12. ServerAuthenticator blocks the whole server per call (5s timeout); all Ice ops serialize on main thread.
13. gRPC: none (removed b3dd3d3f7, 2022-02-06).
14. DBus: still built in 1.5.735 on Linux; removed on master; impractical in container.
15. Master (1.6+): MurmurException -> ServerException; adds InternalError, InvalidListener,
    ReadOnlyMode exceptions; DBState enum + Meta.get/setAssumedDatabaseState; listener getters
    become READ and declare exceptions; getLog true range; updateRegistration pushes renames live;
    setACL filters invalid user ids; slice checksums differ. Probable master bugs: get/setTexture
    inverted user check; setConf null deref on stopped server.

Key files: slices/MumbleServer_v1_5_735.ice; ffi/shim.{cpp,h}; src/ice.rs; build.rs;
scratchpad/v15/{MumbleServerIce,Meta,Server,ServerDB,RPC,Messages}.cpp;
`git -C mumble show v1.5.735:scripts/generateIceWrapper.py`.
