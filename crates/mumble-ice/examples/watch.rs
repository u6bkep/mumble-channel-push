//! Connect to a murmur daemon and print every client event until Ctrl-C.
//! Restart the daemon while this runs to see reconnection and callback
//! re-registration.
//!
//! Usage: watch <host> <port> <secret> <callback-host>

use mumble_ice::{ClientConfig, ClientEvent, MumbleClient};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,ice=debug,mumble_ice=debug".into()),
        )
        .init();
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 5 {
        eprintln!("usage: watch <host> <port> <secret> <callback-host>");
        std::process::exit(2);
    }
    let mut cfg = ClientConfig::new(args[1].clone(), args[2].parse()?);
    cfg.secret = Some(args[3].clone());
    cfg.callback_host = args[4].clone();
    cfg.heartbeat = std::time::Duration::from_secs(5);

    let (client, mut events) = MumbleClient::start(cfg).await?;
    println!("callback adapter port {}", client.callback_port());
    while let Some(ev) = events.recv().await {
        match &ev {
            ClientEvent::Connected { version, booted } => {
                println!("CONNECTED {version} booted={booted:?}");
                for id in booted {
                    if let Some(s) = client.server(*id) {
                        match s.get_channels().await {
                            Ok(ch) => println!("  server {id}: {} channels", ch.len()),
                            Err(e) => println!("  server {id}: {e}"),
                        }
                    }
                }
            }
            other => println!("{other:?}"),
        }
    }
    Ok(())
}
