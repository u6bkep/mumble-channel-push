# phpMumbleAdmin (PMA) survey — spec input for a Rust replacement

Produced 2026-10-21 by an Opus subagent, read-only, from code reading (not runtime).
App root R = gecko-mumble/phpMumbleAdmin-docker/phpMumbleAdmin. Upstream PMA 0.4.5 "WORK"
(Dadon David, 2010-2016), ~29k lines PHP. Fork by u6bkep 2023-2025: only change is renaming
\Murmur\ -> \MumbleServer\ in 2 files (commit 006df9e).

## A. Deployment / architecture
- Docker: ubuntu:24.04 + apache2 + mod-php (PHP 8.3) + php-zeroc-ice from the ubuntu22.04 ZeroC
  repo. Builder stage runs slice2php on slices/MumbleServerv1.5.735.ice -> /var/www/html/slicesPhp/ice37/.
  chmod 777 on cache/, config/, logs/, program/cache/. VOLUME /var/www/html (code lives in
  volume; image rebuilds don't update it). TZ=Americas/Detroit (invalid). Port 80, no TLS.
- Transport: PHP Ice extension. Proxy "Meta -e 1.0 :tcp -h host -p port -t timeout*500ms".
  Plain TCP. Connection class per Ice version (PMA_MurmurConnectionIce{,34,35,36,37}.php).
  Secret sent as Ice context "secret" on Meta and every Server proxy. No read/write split; in
  practice needs the write secret. Connect sequence: getDefaultConf() (secret check) then
  getVersion(); version = intval("1"."5"."735") = 15735 (gates like >=124 happen to work).
- "ICE profiles": host/port/timeout/secret/slice/public/http-addr; tab bar if >=2 daemons.
- No SQL DB. State = PHP array files written to disk (PMA_db.php, PMA_arrayToFile.php).
  PHP file sessions in program/cache/sessions/. Cookie phpMumbleAdmin_conf (unserialize!)
  holds UI prefs. Optional php-openssl (cert parsing), hand-rolled SMTP (no AUTH/TLS) for
  password reset, http:// update check to sourceforge.
- Auth (cmd_auth.php): login form = login, password, optional server id.
  - Server empty: panel accounts. SuperAdmin (config/config.php) or RootAdmin/Admin
    (config/admins.php); bcrypt $2a$08$ via crypt(), MD5-crypt fallback.
  - Server = vserver id: Server.verifyPassword(name,pw). uid 0 -> SuperUser; registered user
    with user-specific root ACL granting Write+applyHere+applySubs -> SuperUser_ru; else plain
    registered user. Gated by SU_auth, RU_auth, SU_ru_active, and per-vserver custom murmur
    config key PMA_permitConnection=true. allowOfflineAuth starts a stopped server to
    verifyPassword then stops it.
  - Per-IP failed-attempt autoban. Sessions auto-logout 5-30 min.
- Config: no env vars/hand-edited files; all via web UI into config/config.php,
  config/profiles.php (Ice secret plaintext), config/admins.php. First run: install/ wizard,
  operator must delete install/ afterwards. ~60 typed keys (PMA_datas_config.php).

## B. Feature inventory
Routing: program/routes/*.php; pages program/pages/*; popups; widgets. Mutations via
?cmd=<name> (GET or POST) -> program/cmd/cmd_<name>.php, dispatcher cmd/process.php.

### B1 Overview (Admin+)
Table: status, id, registername, host:port, uptime, online/max gauge, mumble:// link,
web-access lock, reset, delete. Info panel: murmur version, Meta uptime, booted/total,
total online. Ice: getAllServers, getBootedServers, Meta.getUptime; per server getAllConf
(cached), getUsers, getUptime.
Actions: add server (newServer, setConf boot=false, setSuperuserPassword random 16-char shown
once); start/stop (isRunning, start/stop, setConf boot ''/'false'); stop-with-confirm when
users online (broadcast msg, kick all); delete (kick, stop, delete, purge admin access);
toggle web access (setConf PMA_permitConnection); message all booted servers
(sendMessageChannel(0,true)); reset server (RootAdmin: start+kick all, remove top-level
channels, reset root, write hard-coded default ACLs, blank all config, unregister all but uid
0, optional new SU pw, clear bans, stop); view default conf popup; mass settings (one key to
ALL servers); refresh cached dropdown.

### B2 Server config (SuperUser_ru+)
Hard-coded key list frozen at 1.2.4 era. SU-editable: registername password usersperchannel
rememberchannel defaultchannel registerpassword registerhostname registerurl certrequired
suggestpositional suggestpushtotalk. SA (RootAdmin+) only: host port timeout bandwidth users
username channelname textmessagelength imagemessagelength allowhtml bonjour opusthreshold
channelnestinglimit. Form: effective value (custom or default) + input; bools as select;
custom highlighted with per-key reset (setConf key ''); value==default removes custom key;
default port = default+sid-1; validation (ctype_digit, port, registername vs channelname regex,
255 char limit). Not exposed: allowrecording, messagelimit/burst, listeners*, etc.
settingsMore: welcometext (textarea + sandboxed iframe preview); certificate (openssl parse,
upload PEM <=20KB or paste cert+key, key/cert match check, writes setConf key + certificate —
NOT updateCertificate, so restart needed; reset clears both); PEM tab (SuperAdmin) shows raw
cert + private key.

### B3 Channel tree (SuperUser_ru+; read-only for plain users)
Built from getTree (empty on Ice_MemoryLimitException), getChannels, defaultchannel. Status
icons: default, linked, password, temporary, comment, auth, recording, priority, suppress,
mute, deaf, self-mute, self-deaf. Password icon = one getACL PER CHANNEL per render.
Actions: properties (name validated vs channelname, description stripped if !allowhtml,
position, set-as-default, password); channel password = mumble-client token convention (all
deny 908 + #<pw> allow 908, here+subs); add sub-channel (not under temporary); send message
(opt. subtree); move users out/in (getUsers+setState); link/unlink/unlink all; move channel
(setChannelState.parent); delete (clears defaultchannel if pointing there); mumble:// link.
Max users not exposed (not in Ice struct).

### B4 ACL / group editor (SuperUser_ru+)
ACL: lists incl. synthetic "default" (allow 782, deny 984305) and inherited; toggle inherit;
add (default all, here+subs); edit (group or uid dropdown from getRegisteredUsers('');
applyHere/Subs; allow/deny checkboxes Write Traverse Enter Speak MuteDeafen Move MakeChannel
LinkChannel Whisper TextMessage MakeTempChannel; root only Kick Ban Register RegisterSelf);
move up/down; delete. Not offered: ResetUserContent, Listen. SU_ru can't edit its own
granting rule. Every change = full getACL -> setACL RMW, selection by ARRAY INDEX in session.
Groups: add (lowercased), delete, toggle inherit/inheritable, add/remove member uid,
exclude/un-exclude inherited member. getACL/setACL only (no addUserToGroup).

### B5 Registered users
Table (SU_ru+): online status, uid, login, email, last activity (UserInfo 5), has-comment,
has-hash, delete; search/paging/sort. Ice: getRegisteredUsers('') + getRegistration(uid) FOR
EVERY USER per page load. Card: login, email, comment (sandboxed), cert hash, last activity,
avatar (getTexture -> cache/avatar_*.jpg or data URI).
Actions: register by name (registerUser); delete (uid 0 protected); edit login (updateRegistration);
edit email/comment (owner+); edit password (Admin+, SU_edit_user_pw, or self with current pw
via verifyPassword); remove avatar (setTexture uid []); delete own account. No avatar upload.

### B6 Connected users (SU_ru+)
Info: IP, uid, session, online, idle, tcponly, bandwidth, pings, release, OS, cert SHA1.
Certificate tab (getCertificateList). Comment tab.
Actions: kick w/ reason; ban (getBans+setBans, opt kick; only if user has cert; prefills
ip/name/hash); rename session (setState name); change comment; private message (sendMessage);
move (setState channel); mute/deafen/priority toggles (getState->setState); register this
session (registerUser {0:name,3:certSha1}); go to registration.

### B7 Bans (SU_ru+)
Table: IP/mask (IPv4 ::ffff, mask+96), name, reason, hash?, start, end. Add (ip, mask, name,
hash, reason, permanent or end date), edit, delete w/ confirm, remove hash. All RMW of whole
list via getBans/setBans keyed by array index.

### B8 Logs
Murmur: RootAdmin+ or vlogs_admins_active. getLog(0, vlogs_size) + getLogLen. Client-side
bitmask noise filters (New connection, Authenticated, Connection closed, speak-state, moved,
voice thread, crypt resync, CELT, client version, not-allowed), text rewrites, highlight
rules, substring search. Timezone hack adds strftime('%z') offset.
PMA own logs: logs/log.txt; subtabs all/PMA/auth/pwGen/autoBan/smtp/action; retention
pmaLogs_keep; admin actions logged as action.info.

### B9 SuperUser password: no dedicated form; random at create/reset, else uid 0 registration
editor (updateRegistration(0,{4:pw})) by Admin+.
### B10 Stats: snapshot only (uptimes, online/max, counts, per-session online/idle/bps/ping).
No graphs/history.
### B11 Public viewer: ?ext_viewer&profile=&server=; needs external_viewer_enable + public
profile; HTML fragment via getTree; no JSON/XML.
### B12 Theming/i18n: skins default/blue/green/grey/empty; languages en_EN, fr_FR; per-browser
cookie options (lang, skin, tz, strftime formats, uptime format, default login for mumble://).
### B13 Panel admin (RootAdmin+): admins CRUD w/ per-profile access matrix ('*' or sid list);
PMA IP bans (read-only, no unban); pending pw requests; who's online; logs.
### B14 Configuration: options (all); RootAdmin+: ICE profile editor; settings subtabs
(general, mumbleUsers, autoban, logs, tables, smtp, extViewer); debug.
### B15 Self-service password reset by email (getRegisteredUsers(login), getRegistration,
mail link, updateRegistration with 16-char pw; starts stopped servers).

Ice ops NEVER used: callbacks/authenticators/context callbacks, effectivePermissions,
hasPermission, getUserNames/Ids, addUserToGroup/removeUserFromGroup, redirectWhisperGroup,
updateCertificate, listener ops, sendWelcomeMessage, getSlice*. Pure poll-on-page-load.

## C. Panel permission model (PMA_user.php; lower = more powerful)
SUPERADMIN(1) single account in config.php; everything; only one seeing PEM/private key.
ROOTADMIN(2) admins.php; all but SA creds/RootAdmin accounts; manages Admins; SA settings.
HEADADMIN(4) unused. ADMIN(16) admins.php; overview/vserver/options; per-profile access
'*' or 'sid;sid'; start/stop/reset/web-access/message within access; SA settings hidden.
SUPERUSER(32) mumble uid 0 via verifyPassword; one profile+vserver; channels, SU settings,
settingsMore, registrations, bans, logs(if flag); start/stop if SU_start_vserver.
SUPERUSER_RU(64) registered user w/ user-specific root ACL Write+here+subs; same minus uid 0
and own grant rule; re-evaluated each page load. MUMBLE(128) any other registered user;
read-only tree + own card. UNAUTH(256), INSTALLATION(512).
Admin record: {id, login, pw(crypt), created, email, name, class, last_conn, access:{profile:'*'|'1;3'}}.

## D. Stored outside murmur
config/config.php (settings, SA creds); config/profiles.php (Ice secret plaintext);
config/admins.php; program/cache/{app,bans,autobanAttempts,pwRequests,vservers,vserversHtEnc,
whosOnline}.php; program/cache/sessions/; cache/ (avatars, sandbox_<sessid>.html);
logs/log.txt; cookie phpMumbleAdmin_conf. Inside murmur config: PMA_permitConnection, boot.

## E. Quality notes
Security: (1) cmd=install resets SuperAdmin creds with no class/installing check
(?cmd=install&setup_SuperAdmin&login=X&new_pw=Y) — code reading, not exploited. (2) .htaccess
likely ignored (AllowOverride None on ubuntu apache default) -> logs/log.txt downloadable;
info.php (phpinfo) shipped. (3) No CSRF; destructive GET links. (4) No session regen on
login; no HttpOnly/Secure/SameSite; session id in public URL. (5) unserialize() on cookie.
(6) srand(microtime)+rand() for tokens/passwords/salts. (7) Unauth users can start stopped
vserver via pw-request flow. (8) include paths from settings/cookie (slice_php,
IcePhpIncludePath, lang cookie). (9) debug_object var_dumps $PMA incl. secret into footer.
(10) plaintext Ice, SMTP, http update check.
Ice 3.7/1.5 breakage: fork renamed 2 spots only. Still `new Murmur\Acl/Ban/Group/Tree/User`
in PMA_MurmurObjectFactory.php -> add ban, add ACL, add group, channel password, server reset
should fatal. Murmur_tree type hints in PMA_MurmurViewerAdmin.php -> move channel TypeError.
catch Murmur_* never match -> generic failures; every exception reported as "invalid slice
file". Missing ResetUserContent/Listen; default ACL mask hard-coded 1.2-era; settings list
frozen at 1.2.4; updateCertificate unused.
PHP 8 rot: strftime everywhere, utf8_encode, dynamic properties, @-suppression.
Correctness: flat-file DB no locking/atomic writes; whosOnline rewritten every request;
ACL/group/ban edits by array index over RMW (concurrent edits hit wrong entry); murmur_* cmd
authz relies on session state set during page render; N+1 Ice calls (getRegistration per
user, getACL per channel, 3 calls per server on overview); last-activity is_int bug on card;
setAuthProfileHost/Port overwrite login; panel IP bans un-removable.
Never finished (TODO.txt): atomic writes, Ice 3.6 timeout, PMA_db rework, avatar cache,
removing SU_ru, JSON/XML viewer, IP-ban mgmt, prev/next, direct mail, SQL backend, HeadAdmin,
admin pw recovery.

## F. Usage judgment
Core daily: overview start/stop + online counts; live tree with kick/ban/move/mute/message;
registered users list/edit (password resets, deletes); ban list; core config keys
(registername, password, users, welcometext, defaultchannel, certrequired); murmur log with
noise filters.
Occasional: channel CRUD + passwords; ACL/group editing (weaker than Mumble client's own);
cert upload; vserver create/delete (multi-tenant).
Rare: multiple profiles; per-server Admin accounts; SU/SU_ru/registered web logins; email pw
reset; external viewer; mass settings; reset; locales/skins/fr; debug pages; update checker;
who's online; IP autoban. Multi-tenant machinery = large share of code and attack surface;
single-operator deployment likely uses none of it.
