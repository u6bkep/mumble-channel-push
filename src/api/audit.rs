//! `GET /api/v1/audit`: the panel's own action log, admins only.
//! Query: `limit` (default 100, max 500), `before` (row id cursor), `sid`.

use axum::{
    extract::{Query, State},
    Json,
};
use rusqlite::params;
use serde::Deserialize;
use serde_json::{json, Value};

use super::ApiResult;
use crate::auth::Principal;
use crate::AppState;

#[derive(Deserialize)]
pub struct AuditQuery {
    limit: Option<u32>,
    before: Option<i64>,
    sid: Option<i32>,
}

pub async fn list(State(state): State<AppState>, who: Principal, Query(q): Query<AuditQuery>) -> ApiResult<Json<Value>> {
    who.require_admin()?;
    let limit = q.limit.unwrap_or(100).clamp(1, 500) as i64;
    let before = q.before.unwrap_or(i64::MAX);
    let scope = who.scope.clone();
    let sid = q.sid;
    let rows = state
        .db
        .call(move |c| {
            let mut st = c.prepare(
                "SELECT id, ts, principal, action, sid, detail FROM audit
                 WHERE id < ?1 AND (?2 IS NULL OR sid = ?2)
                 ORDER BY id DESC LIMIT ?3",
            )?;
            let rows = st
                .query_map(params![before, sid, limit], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<i32>>(4)?,
                        r.get::<_, String>(5)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await?;
    let entries: Vec<Value> = rows
        .iter()
        .filter(|(_, _, _, _, sid, _)| sid.map(|s| scope.contains(s)).unwrap_or(true))
        .map(|(id, ts, principal, action, sid, detail)| {
            json!({ "id": id, "ts": ts, "principal": principal, "action": action, "sid": sid, "detail": detail })
        })
        .collect();
    let next = if rows.len() as i64 == limit {
        rows.last().map(|r| r.0)
    } else {
        None
    };
    Ok(Json(json!({ "entries": entries, "next_before": next })))
}
