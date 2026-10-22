//! Typed client for the Mumble server (murmur) ZeroC Ice control interface.
//!
//! - [`types`]: slice structs and their codecs.
//! - [`error`]: [`MumbleError`], mapped from Ice user exceptions.
//! - [`meta`]: the [`Meta`] handle (daemon-wide).
//! - [`server`]: the [`Server`] handle (one virtual server).
//! - [`callbacks`]: servants that turn murmur's callbacks into [`Event`]s.
//! - [`client`]: [`MumbleClient`], which owns the connection, the callback
//!   adapter, reconnection, and callback re-registration.
//!
//! Targets Mumble 1.5+. Where 1.6 changed semantics, `Server` consults its
//! [`Version`].

pub mod callbacks;
pub mod client;
pub mod error;
pub mod meta;
pub mod server;
pub mod types;

pub use callbacks::{Event, MetaCallbackServant, MetaEvent, ServerCallbackServant, ServerEvent};
pub use client::{ClientConfig, ClientEvent, MumbleClient};
pub use error::MumbleError;
pub use meta::{Meta, Version};
pub use server::Server;
pub use types::*;
