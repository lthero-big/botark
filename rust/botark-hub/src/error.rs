use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};
use std::fmt;

pub const MESSAGE_UNAVAILABLE_CODE: &str = "MESSAGE_UNAVAILABLE";
pub const MESSAGE_UNAVAILABLE_MESSAGE: &str =
    "Message is unavailable or you do not have permission to view it";

#[derive(Debug, Clone)]
pub struct HubError {
    pub code: String,
    pub message: String,
    pub status: StatusCode,
    pub details: Option<Value>,
}

impl HubError {
    pub fn new(
        code: impl Into<String>,
        message: impl Into<String>,
        status: StatusCode,
    ) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            status,
            details: None,
        }
    }

    pub fn with_details(
        code: impl Into<String>,
        message: impl Into<String>,
        status: StatusCode,
        details: Value,
    ) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            status,
            details: Some(details),
        }
    }

    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::new("UNAUTHORIZED", message, StatusCode::UNAUTHORIZED)
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new("FORBIDDEN", message, StatusCode::FORBIDDEN)
    }

    pub fn invalid_input(message: impl Into<String>) -> Self {
        Self::new("INVALID_INPUT", message, StatusCode::BAD_REQUEST)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("NOT_FOUND", message, StatusCode::NOT_FOUND)
    }

    /// Uniform anti-enumeration error envelope for RHEA-736 permalink/context/reference access
    /// (zero metadata, zero `details`, byte-identical across E1-E8).
    pub fn message_unavailable() -> Self {
        Self::new(
            MESSAGE_UNAVAILABLE_CODE,
            MESSAGE_UNAVAILABLE_MESSAGE,
            StatusCode::NOT_FOUND,
        )
    }

    pub fn conflict(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(code, message, StatusCode::CONFLICT)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new("INTERNAL_ERROR", message, StatusCode::INTERNAL_SERVER_ERROR)
    }

    /// Formats the wire JSON payload, enforcing uniform opaque 401 UNAUTHORIZED
    /// on authentication failures (matching TS `httpServer.ts` / `userAuth.ts`)
    /// while preserving explicit `URL_TOKEN_FORBIDDEN`, `REPLAY_DETECTED`,
    /// `SIGNATURE_INVALID`, `UPSTREAM_HTTP_401`, and `REFRESH_COOKIE_MISSING`
    /// contract codes.
    pub fn to_wire_json(&self) -> (StatusCode, Value) {
        if self.status == StatusCode::UNAUTHORIZED
            && self.code != "URL_TOKEN_FORBIDDEN"
            && self.code != "REPLAY_DETECTED"
            && self.code != "SIGNATURE_INVALID"
            && self.code != "UPSTREAM_HTTP_401"
            && self.code != "REFRESH_COOKIE_MISSING"
            && self.code != "OAUTH_PKCE_MISMATCH"
            && self.code != "OAUTH_STATE_INVALID"
        {
            return (
                StatusCode::UNAUTHORIZED,
                json!({
                    "ok": false,
                    "code": "UNAUTHORIZED",
                    "message": "Authentication failed",
                    "error": {
                        "code": "UNAUTHORIZED",
                        "message": "Authentication failed"
                    }
                }),
            );
        }

        let mut err_obj = serde_json::Map::new();
        err_obj.insert("code".to_string(), Value::String(self.code.clone()));
        err_obj.insert("message".to_string(), Value::String(self.message.clone()));
        if let Some(ref d) = self.details {
            err_obj.insert("details".to_string(), d.clone());
        }

        let mut obj = serde_json::Map::new();
        obj.insert("ok".to_string(), Value::Bool(false));
        obj.insert("code".to_string(), Value::String(self.code.clone()));
        obj.insert("message".to_string(), Value::String(self.message.clone()));
        if let Some(ref d) = self.details {
            obj.insert("details".to_string(), d.clone());
        }
        obj.insert("error".to_string(), Value::Object(err_obj));
        (self.status, Value::Object(obj))
    }
}

impl fmt::Display for HubError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{} {}] {}", self.status.as_u16(), self.code, self.message)
    }
}

impl std::error::Error for HubError {}

impl IntoResponse for HubError {
    fn into_response(self) -> Response {
        let (status, body) = self.to_wire_json();
        let payload = serde_json::to_string(&body).unwrap_or_else(|_| {
            r#"{"ok":false,"code":"INTERNAL_ERROR","message":"Serialization error"}"#.to_string()
        });
        let mut resp = (status, payload).into_response();
        resp.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        resp.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-store"),
        );
        resp.headers_mut().insert(
            header::HeaderName::from_static("x-content-type-options"),
            HeaderValue::from_static("nosniff"),
        );
        if status == StatusCode::TOO_MANY_REQUESTS {
            let retry_after_secs = self
                .details
                .as_ref()
                .and_then(|d| d.get("retryAfterMs"))
                .and_then(|v| v.as_i64())
                .map(|ms| ((ms.max(1) + 999) / 1000).max(1))
                .unwrap_or(1);
            if let Ok(hv) = HeaderValue::from_str(&retry_after_secs.to_string()) {
                resp.headers_mut().insert(header::RETRY_AFTER, hv);
            }
        }
        resp
    }
}

impl HubError {
    /// Converts this error into an HTTP response and optionally attaches a `Set-Cookie` header
    /// (ONLY permitted for verified device revocation / disabled-mode / replay / expiry clearing,
    /// NEVER on `403`, `400`, or unverified MAC-failure `401`).
    pub fn into_response_with_set_cookie(self, set_cookie: Option<&str>) -> Response {
        let mut resp = self.into_response();
        if let Some(cookie) = set_cookie {
            if let Ok(hv) = HeaderValue::from_str(cookie) {
                resp.headers_mut().append(header::SET_COOKIE, hv);
            }
        }
        resp
    }
}

pub type HubResult<T> = Result<T, HubError>;
