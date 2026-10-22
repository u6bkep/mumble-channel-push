//! Handlers for the `registrations` endpoint group (design D). Filled in separately;
//! the router below is merged into `api::router()`.

use axum::Router;

use crate::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
}
