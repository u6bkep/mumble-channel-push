//! Servants for the callback interfaces murmur invokes on us:
//! `ServerCallback` (per virtual server) and `MetaCallback` (process-wide).
//! Events are forwarded to a channel; nothing blocks the Ice dispatch.

use ice::{Current, DispatchError, InputStream, OutputStream, Servant};
use tokio::sync::mpsc;

use crate::types::{Channel, IceDecode, TextMessage, User};

pub const SERVER_CALLBACK_TYPE_ID: &str = "::MumbleServer::ServerCallback";
pub const META_CALLBACK_TYPE_ID: &str = "::MumbleServer::MetaCallback";

#[derive(Debug, Clone, PartialEq)]
pub enum ServerEvent {
    UserConnected(User),
    UserDisconnected(User),
    UserStateChanged(User),
    UserTextMessage { user: User, message: TextMessage },
    /// Only fired for channels created by clients, not by Ice `addChannel`.
    ChannelCreated(Channel),
    ChannelRemoved(Channel),
    ChannelStateChanged(Channel),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MetaEvent {
    /// A virtual server was started. Callbacks must be (re-)registered.
    Started(i32),
    /// A virtual server was stopped. Its callbacks were dropped by murmur.
    Stopped(i32),
}

/// Something that happened on the daemon, tagged with the virtual server.
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Server { server_id: i32, event: ServerEvent },
    Meta(MetaEvent),
}

pub struct ServerCallbackServant {
    server_id: i32,
    tx: mpsc::UnboundedSender<Event>,
}

impl ServerCallbackServant {
    pub fn new(server_id: i32, tx: mpsc::UnboundedSender<Event>) -> Self {
        Self { server_id, tx }
    }
}

impl Servant for ServerCallbackServant {
    fn ice_ids(&self) -> Vec<String> {
        vec![SERVER_CALLBACK_TYPE_ID.to_owned()]
    }

    fn dispatch(
        &self,
        current: &Current,
        input: &mut InputStream<'_>,
    ) -> Result<OutputStream, DispatchError> {
        let event = match current.operation.as_str() {
            "userConnected" => ServerEvent::UserConnected(User::decode(input)?),
            "userDisconnected" => ServerEvent::UserDisconnected(User::decode(input)?),
            "userStateChanged" => ServerEvent::UserStateChanged(User::decode(input)?),
            "userTextMessage" => {
                let user = User::decode(input)?;
                let message = decode_text_message(input)?;
                ServerEvent::UserTextMessage { user, message }
            }
            "channelCreated" => ServerEvent::ChannelCreated(Channel::decode(input)?),
            "channelRemoved" => ServerEvent::ChannelRemoved(Channel::decode(input)?),
            "channelStateChanged" => ServerEvent::ChannelStateChanged(Channel::decode(input)?),
            _ => return Err(DispatchError::OperationNotExist),
        };
        let _ = self.tx.send(Event::Server {
            server_id: self.server_id,
            event,
        });
        Ok(OutputStream::new())
    }
}

fn decode_text_message(i: &mut InputStream<'_>) -> Result<TextMessage, ice::IceError> {
    Ok(TextMessage {
        sessions: i.read_i32_seq()?,
        channels: i.read_i32_seq()?,
        trees: i.read_i32_seq()?,
        text: i.read_string()?,
    })
}

pub struct MetaCallbackServant {
    tx: mpsc::UnboundedSender<Event>,
}

impl MetaCallbackServant {
    pub fn new(tx: mpsc::UnboundedSender<Event>) -> Self {
        Self { tx }
    }
}

impl Servant for MetaCallbackServant {
    fn ice_ids(&self) -> Vec<String> {
        vec![META_CALLBACK_TYPE_ID.to_owned()]
    }

    fn dispatch(
        &self,
        current: &Current,
        input: &mut InputStream<'_>,
    ) -> Result<OutputStream, DispatchError> {
        let server_id = |input: &mut InputStream<'_>| -> Result<i32, DispatchError> {
            let p = input
                .read_proxy()?
                .ok_or_else(|| DispatchError::Unknown("nil server proxy".into()))?;
            p.identity
                .name
                .parse::<i32>()
                .map_err(|_| DispatchError::Unknown(format!("bad server identity {}", p.identity)))
        };
        let ev = match current.operation.as_str() {
            "started" => MetaEvent::Started(server_id(input)?),
            "stopped" => MetaEvent::Stopped(server_id(input)?),
            _ => return Err(DispatchError::OperationNotExist),
        };
        let _ = self.tx.send(Event::Meta(ev));
        Ok(OutputStream::new())
    }
}
