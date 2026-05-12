//! Safe Rust wrapper around the C ABI defined in ffi/shim.h.
//!
//! Hides the unsafe pointer plumbing and turns the C structs into owned Rust
//! types. The `Communicator` is the only stateful handle; lists are returned
//! as `Vec<Channel>` / `Vec<User>` (owned strings, no FFI lifetime games).

use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_void};
use std::ptr;
use std::sync::Arc;

#[allow(non_upper_case_globals, non_camel_case_types, non_snake_case, dead_code)]
mod ffi {
    include!(concat!(env!("OUT_DIR"), "/bindings.rs"));
}

#[derive(Debug, thiserror::Error)]
pub enum IceError {
    #[error("Ice error ({code}): {message}")]
    Ice { code: u32, message: String },
}

fn last_error_text() -> String {
    unsafe {
        let p = ffi::mcp_last_error();
        if p.is_null() {
            String::new()
        } else {
            CStr::from_ptr(p).to_string_lossy().into_owned()
        }
    }
}

fn check(code: ffi::McpStatus) -> Result<(), IceError> {
    if code == ffi::MCP_OK {
        Ok(())
    } else {
        Err(IceError::Ice {
            code,
            message: last_error_text(),
        })
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct Channel {
    pub id: i32,
    pub parent: i32,
    pub position: i32,
    pub name: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct User {
    pub session: i32,
    pub userid: i32,
    pub channel: i32,
    pub onlinesecs: i32,
    pub mute: bool,
    pub deaf: bool,
    pub suppress: bool,
    #[serde(rename = "selfMute")]
    pub self_mute: bool,
    #[serde(rename = "selfDeaf")]
    pub self_deaf: bool,
    pub name: String,
}

impl From<&ffi::McpChannel> for Channel {
    fn from(c: &ffi::McpChannel) -> Self {
        let name = unsafe {
            if c.name.is_null() {
                String::new()
            } else {
                CStr::from_ptr(c.name).to_string_lossy().into_owned()
            }
        };
        Channel { id: c.id, parent: c.parent, position: c.position, name }
    }
}

impl From<&ffi::McpUser> for User {
    fn from(u: &ffi::McpUser) -> Self {
        let name = unsafe {
            if u.name.is_null() {
                String::new()
            } else {
                CStr::from_ptr(u.name).to_string_lossy().into_owned()
            }
        };
        User {
            session: u.session,
            userid: u.userid,
            channel: u.channel,
            onlinesecs: u.onlinesecs,
            mute: u.mute != 0,
            deaf: u.deaf != 0,
            suppress: u.suppress != 0,
            self_mute: u.self_mute != 0,
            self_deaf: u.self_deaf != 0,
            name,
        }
    }
}

/// Trait implemented by anything that wants to receive ServerCallback events.
/// Methods are invoked on Ice dispatch threads, so implementations must be
/// `Send + Sync` and tolerate concurrent invocation.
pub trait CallbackSink: Send + Sync + 'static {
    fn on_user_connected(&self, _u: User) {}
    fn on_user_disconnected(&self, _u: User) {}
    fn on_user_state_changed(&self, _u: User) {}
    fn on_channel_created(&self, _c: Channel) {}
    fn on_channel_removed(&self, _c: Channel) {}
    fn on_channel_state_changed(&self, _c: Channel) {}
}

/// Wraps a sink so we can pass a thin pointer to C. The boxed value lives in
/// `Communicator::sinks`; C++ only ever sees `&*Box<SinkCtx>` as `void*`.
struct SinkCtx {
    sink: Arc<dyn CallbackSink>,
}

/// Owned wrapper around a `*mut McpCommunicator`. Drop calls `mcp_destroy`.
///
/// The handle is created by `Communicator::connect` and is `Send + Sync` —
/// the underlying C++ owns its own locking, and our extern callbacks don't
/// touch the Communicator handle directly.
pub struct Communicator {
    handle: *mut ffi::McpCommunicator,
    /// Sink contexts kept alive for the lifetime of the Communicator. The
    /// raw pointers handed to C++ alias `&*ctx` for each entry; they stay
    /// valid until Drop, where we destroy the Ice runtime *before* freeing.
    sinks: std::sync::Mutex<Vec<Box<SinkCtx>>>,
}

unsafe impl Send for Communicator {}
unsafe impl Sync for Communicator {}

impl Communicator {
    pub fn connect(
        host: &str,
        port: i32,
        secret: &str,
        callback_host: &str,
    ) -> Result<Self, IceError> {
        let host_c = CString::new(host).unwrap();
        let secret_c = CString::new(secret).unwrap();
        let cb_c = CString::new(callback_host).unwrap();
        let mut handle: *mut ffi::McpCommunicator = ptr::null_mut();
        let st = unsafe {
            ffi::mcp_init(
                host_c.as_ptr(),
                port,
                secret_c.as_ptr(),
                cb_c.as_ptr(),
                &mut handle,
            )
        };
        check(st)?;
        Ok(Communicator { handle, sinks: std::sync::Mutex::new(Vec::new()) })
    }

    pub fn version(&self) -> Result<String, IceError> {
        let mut p: *mut c_char = ptr::null_mut();
        let st = unsafe { ffi::mcp_get_version(self.handle, &mut p) };
        check(st)?;
        let s = unsafe { CStr::from_ptr(p).to_string_lossy().into_owned() };
        unsafe { ffi::mcp_free_string(p) };
        Ok(s)
    }

    pub fn booted_servers(&self) -> Result<Vec<i32>, IceError> {
        let mut list = ffi::McpServerIdList {
            items: ptr::null_mut(),
            count: 0,
            _opaque: ptr::null_mut(),
        };
        let st = unsafe { ffi::mcp_get_booted_servers(self.handle, &mut list) };
        check(st)?;
        let ids = unsafe { std::slice::from_raw_parts(list.items, list.count) }.to_vec();
        unsafe { ffi::mcp_free_server_ids(&mut list) };
        Ok(ids)
    }

    pub fn channels(&self, server_id: i32) -> Result<Vec<Channel>, IceError> {
        let mut list = ffi::McpChannelList {
            items: ptr::null_mut(),
            count: 0,
            _opaque: ptr::null_mut(),
        };
        let st = unsafe { ffi::mcp_get_channels(self.handle, server_id, &mut list) };
        check(st)?;
        let s = unsafe { std::slice::from_raw_parts(list.items, list.count) };
        let out = s.iter().map(Channel::from).collect();
        unsafe { ffi::mcp_free_channels(&mut list) };
        Ok(out)
    }

    pub fn users(&self, server_id: i32) -> Result<Vec<User>, IceError> {
        let mut list = ffi::McpUserList {
            items: ptr::null_mut(),
            count: 0,
            _opaque: ptr::null_mut(),
        };
        let st = unsafe { ffi::mcp_get_users(self.handle, server_id, &mut list) };
        check(st)?;
        let s = unsafe { std::slice::from_raw_parts(list.items, list.count) };
        let out = s.iter().map(User::from).collect();
        unsafe { ffi::mcp_free_users(&mut list) };
        Ok(out)
    }

    pub fn conf(&self, server_id: i32, key: &str) -> Result<String, IceError> {
        let key_c = CString::new(key).unwrap();
        let mut p: *mut c_char = ptr::null_mut();
        let st = unsafe { ffi::mcp_get_conf(self.handle, server_id, key_c.as_ptr(), &mut p) };
        check(st)?;
        let s = unsafe { CStr::from_ptr(p).to_string_lossy().into_owned() };
        unsafe { ffi::mcp_free_string(p) };
        Ok(s)
    }

    /// Register a callback sink for the given server. The sink is held by the
    /// Communicator until drop; the C++ side holds a raw pointer back to the
    /// Arc target.
    pub fn register_callbacks(
        &self,
        server_id: i32,
        sink: Arc<dyn CallbackSink>,
    ) -> Result<(), IceError> {
        // Box the sink so we have a thin pointer to give C. The Box itself
        // lives in `self.sinks` for the Communicator's lifetime.
        let ctx = Box::new(SinkCtx { sink });
        let user_data = (&*ctx as *const SinkCtx) as *mut c_void;

        let vtable = ffi::McpCallbacks {
            on_user_connected: Some(trampoline_user_connected),
            on_user_disconnected: Some(trampoline_user_disconnected),
            on_user_state_changed: Some(trampoline_user_state_changed),
            on_channel_created: Some(trampoline_channel_created),
            on_channel_removed: Some(trampoline_channel_removed),
            on_channel_state_changed: Some(trampoline_channel_state_changed),
        };
        let st = unsafe {
            ffi::mcp_register_callbacks(self.handle, server_id, &vtable, user_data)
        };
        check(st)?;
        self.sinks.lock().unwrap().push(ctx);
        Ok(())
    }
}

impl Drop for Communicator {
    fn drop(&mut self) {
        // Destroy the Ice runtime first (this stops dispatch threads, so no
        // more callbacks can fire), then drop the sinks.
        unsafe { ffi::mcp_destroy(self.handle) };
        self.handle = ptr::null_mut();
    }
}

// --- C trampolines ---------------------------------------------------------
//
// These run on Ice dispatch threads. They reconstruct a `&dyn CallbackSink`
// from the user_data pointer (which is the *const target of an Arc held alive
// by `Communicator::sinks`) and forward.

unsafe fn sink_ref<'a>(user_data: *mut c_void) -> &'a dyn CallbackSink {
    let ctx = &*(user_data as *const SinkCtx);
    ctx.sink.as_ref()
}

extern "C" fn trampoline_user_connected(user_data: *mut c_void, state: *const ffi::McpUser) {
    let _ = std::panic::catch_unwind(|| unsafe {
        sink_ref(user_data).on_user_connected(User::from(&*state));
    });
}
extern "C" fn trampoline_user_disconnected(user_data: *mut c_void, state: *const ffi::McpUser) {
    let _ = std::panic::catch_unwind(|| unsafe {
        sink_ref(user_data).on_user_disconnected(User::from(&*state));
    });
}
extern "C" fn trampoline_user_state_changed(user_data: *mut c_void, state: *const ffi::McpUser) {
    let _ = std::panic::catch_unwind(|| unsafe {
        sink_ref(user_data).on_user_state_changed(User::from(&*state));
    });
}
extern "C" fn trampoline_channel_created(user_data: *mut c_void, state: *const ffi::McpChannel) {
    let _ = std::panic::catch_unwind(|| unsafe {
        sink_ref(user_data).on_channel_created(Channel::from(&*state));
    });
}
extern "C" fn trampoline_channel_removed(user_data: *mut c_void, state: *const ffi::McpChannel) {
    let _ = std::panic::catch_unwind(|| unsafe {
        sink_ref(user_data).on_channel_removed(Channel::from(&*state));
    });
}
extern "C" fn trampoline_channel_state_changed(user_data: *mut c_void, state: *const ffi::McpChannel) {
    let _ = std::panic::catch_unwind(|| unsafe {
        sink_ref(user_data).on_channel_state_changed(Channel::from(&*state));
    });
}
