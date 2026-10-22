//! Append-only log of panel actions. Fire-and-forget; a failure to record is
//! logged, never surfaced to the caller.

use rusqlite::params;

use crate::auth::Principal;
use crate::db::{now, Db};

#[derive(Clone)]
pub struct Audit {
    db: Db,
}

impl Audit {
    pub fn new(db: Db) -> Self {
        Self { db }
    }

    pub fn record(&self, who: &Principal, action: &str, sid: Option<i32>, detail: impl Into<String>) {
        let db = self.db.clone();
        let principal = who.audit_label();
        let action = action.to_owned();
        let detail: String = detail.into();
        tokio::spawn(async move {
            let r = db
                .call(move |c| {
                    c.execute(
                        "INSERT INTO audit (ts, principal, action, sid, detail) VALUES (?1, ?2, ?3, ?4, ?5)",
                        params![now(), principal, action, sid, detail],
                    )?;
                    Ok(())
                })
                .await;
            if let Err(e) = r {
                tracing::warn!("audit write failed: {e}");
            }
        });
    }
}
