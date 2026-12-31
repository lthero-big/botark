//! BotArk Standalone Rust Hub CLI & Daemon (`botark-hub`).
//!
//! Subcommands:
//! - `serve` (default): starts the Tokio + Axum Rust Hub server (strict loopback bind by default,
//!   optional `--web-dist <dir>` same-origin static SPA mount, AES-256-GCM + HKDF TZ2B storage).
//! - `migrate`: idempotently migrates a synthetic TS 5-file encrypted directory into a Rust
//!   storage backend (`encrypted-files` or `sqlite`) with digest & decryption verification.
//! - `export`: exports a Rust storage backend back to a TS-compatible 5-file encrypted directory
//!   for lossless rollback.

use botark_hub::crypto::decode_master_key;
use botark_hub::delegation::DelegationEngine;
use botark_hub::hub_state::{HubConfig, HubEngine, DEFAULT_ACCESS_TTL_MS};
use botark_hub::manage::{admin, ManageConfig};
use botark_hub::models::CookieRefreshMode;
use botark_hub::security::BindPolicy;
use botark_hub::server::{build_router, AppState, LocalListenPort};
use botark_hub::storage::{
    export_backend_to_ts_dir, migrate_ts_dir_to_backend, EncryptedFileStorageBackend,
    SqliteStorageBackend, StorageBackend,
};
use clap::{Parser, Subcommand};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::net::TcpListener;

#[derive(Parser, Debug)]
#[command(name = "botark-hub", version, about = "BotArk Standalone Rust Hub Core Server")]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,

    /// Optional KEY=VALUE environment file (loaded without overriding existing env vars)
    #[arg(long)]
    env_file: Option<PathBuf>,

    /// Bind host (default 127.0.0.1)
    #[arg(long)]
    host: Option<String>,

    /// Bind port (default 18851; 0 for ephemeral)
    #[arg(long)]
    port: Option<u16>,

    /// Optional secondary same-origin bind port (e.g. 18852) serving the identical Axum router
    #[arg(long, alias = "proxy-port")]
    web_port: Option<u16>,

    /// Data directory for encrypted state persistence
    #[arg(long)]
    data_dir: Option<PathBuf>,

    /// Optional built Web dist directory to mount same-origin with SPA fallback
    #[arg(long)]
    web_dist: Option<PathBuf>,

    /// Controlled canonical public origin (e.g. https://bots.example.test) for message permalinks
    #[arg(long)]
    public_origin: Option<String>,

    /// Storage backend: encrypted-files (default) | sqlite
    #[arg(long)]
    storage_backend: Option<String>,

    /// Legacy alias for --bind-policy all
    #[arg(long, global = true, conflicts_with = "bind_policy")]
    allow_non_loopback: bool,

    /// Restrict bind and peer addresses (default loopback)
    #[arg(long, global = true, value_enum)]
    bind_policy: Option<BindPolicy>,

    /// Accept single X-Forwarded-For and X-Forwarded-Proto from an overwriting loopback proxy
    #[arg(long, global = true)]
    trust_proxy: bool,
    #[arg(long, global = true)]
    allow_unsafe_self_register: bool,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Offline operations only. Stop the Hub first. Bootstrap reads password from stdin.
    Admin {
        #[arg(value_parser=["bootstrap","init-token","promote","reset-password","list-users"])]
        operation: String,
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long, default_value = "encrypted-files")]
        storage_backend: String,
        #[arg(long, env = "BOTARK_HUB_ID", default_value = "hub-rust-lab")]
        hub_id: String,
        #[arg(long, default_value = "default")]
        tenant_id: String,
        #[arg(long)]
        user_id: Option<String>,
        #[arg(long)]
        username: Option<String>,
        #[arg(long)]
        email: Option<String>,
    },
    /// Operator commands for remote management. `reset`, `release-damaged` and `purge` need the
    /// Hub to be stopped, `confirm-boot` has to run as root.
    Manage {
        #[arg(value_parser=["reset","confirm-boot","release-damaged","purge"])]
        operation: String,
        /// The same file the service uses
        #[arg(long)]
        env_file: Option<PathBuf>,
        #[arg(long)]
        data_dir: Option<PathBuf>,
    },
    /// Start the Rust Hub HTTP/WS server
    Serve {
        #[arg(long)]
        env_file: Option<PathBuf>,
        #[arg(long)]
        host: Option<String>,
        #[arg(long)]
        port: Option<u16>,
        #[arg(long, alias = "proxy-port")]
        web_port: Option<u16>,
        #[arg(long)]
        data_dir: Option<PathBuf>,
        #[arg(long)]
        web_dist: Option<PathBuf>,
        #[arg(long)]
        public_origin: Option<String>,
        #[arg(long)]
        storage_backend: Option<String>,
    },
    /// Idempotently migrate a synthetic TS 5-file encrypted data directory into Rust Hub storage
    Migrate {
        #[arg(long)]
        from_ts_dir: PathBuf,
        #[arg(long)]
        to_dir: PathBuf,
        #[arg(long, default_value = "sqlite")]
        to_backend: String,
        #[arg(long, env = "BOTARK_HUB_MASTER_KEY")]
        master_key: String,
        #[arg(long, env = "BOTARK_HUB_ID", default_value = "hub-152-lab")]
        hub_id: String,
    },
    /// Lossless rollback export from Rust Hub storage back to TS 5-file encrypted format
    Export {
        #[arg(long)]
        from_dir: PathBuf,
        #[arg(long, default_value = "sqlite")]
        from_backend: String,
        #[arg(long)]
        to_ts_dir: PathBuf,
        #[arg(long, env = "BOTARK_HUB_MASTER_KEY")]
        master_key: String,
        #[arg(long, env = "BOTARK_HUB_ID", default_value = "hub-152-lab")]
        hub_id: String,
    },
}

fn load_env_file(path: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Ok(raw) = std::fs::read_to_string(path) else {
        return map;
    };
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            let key = k.trim().to_string();
            let mut val = v.trim().to_string();
            if (val.starts_with('"') && val.ends_with('"') && val.len() >= 2)
                || (val.starts_with('\'') && val.ends_with('\'') && val.len() >= 2)
            {
                val = val[1..val.len() - 1].to_string();
            }
            if !key.is_empty() {
                map.insert(key, val);
            }
        }
    }
    map
}

fn env_or(file_env: &HashMap<String, String>, key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| file_env.get(key).cloned().filter(|s| !s.is_empty()))
}

fn build_backend(
    backend_kind: &str,
    dir: &Path,
    master_key: &str,
    hub_id: &str,
) -> Result<Arc<dyn StorageBackend>, String> {
    match backend_kind.trim().to_ascii_lowercase().as_str() {
        "encrypted-files" | "files" => {
            let b = EncryptedFileStorageBackend::new(dir, master_key, hub_id)
                .map_err(|e| e.to_string())?;
            Ok(Arc::new(b))
        }
        "sqlite" => {
            let b = SqliteStorageBackend::new(dir, master_key, hub_id)
                .map_err(|e| e.to_string())?;
            Ok(Arc::new(b))
        }
        other => Err(format!(
            "Unsupported storage backend '{}' (expected encrypted-files | sqlite)",
            other
        )),
    }
}

fn main() {
    // Bound per-thread arena retention and disable glibc's adaptive mmap
    // threshold before any Tokio worker can allocate snapshot buffers.
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    for (option, value) in [
        (libc::M_ARENA_MAX, 2),
        (libc::M_MMAP_THRESHOLD, 128 * 1024),
    ] {
        // SAFETY: single-threaded startup, valid glibc options and positive values.
        if unsafe { libc::mallopt(option, value) } == 0 {
            eprintln!("glibc rejected allocator option {option}");
            std::process::exit(1);
        }
    }
    // TasksMax=64: main + up to 6 async workers + 16 blocking threads
    // leaves at least 41 slots for system/library threads and headroom.
    let workers = std::thread::available_parallelism().map_or(2, |n| n.get().min(6));
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(workers)
        .max_blocking_threads(16)
        .enable_all()
        .build()
        .expect("initialize bounded Hub runtime")
        .block_on(run());
}

async fn run() {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let cli = Cli::parse();

    let policy = cli.bind_policy.unwrap_or(if cli.allow_non_loopback {
        BindPolicy::All
    } else {
        BindPolicy::Loopback
    });
    match cli.command {
        Some(Commands::Admin {
            operation,
            data_dir,
            storage_backend,
            hub_id,
            tenant_id,
            user_id,
            username,
            email,
        }) => {
            let run = || -> Result<serde_json::Value, String> {
                let key = std::env::var("BOTARK_HUB_MASTER_KEY")
                    .map_err(|_| "Missing BOTARK_HUB_MASTER_KEY")?;
                let storage = build_backend(&storage_backend, &data_dir, &key, &hub_id)?;
                let hub = HubEngine::new(
                    HubConfig {
                        hub_id,
                        master_key_base64url: key,
                        ..Default::default()
                    },
                    storage,
                )
                .map_err(|e| e.to_string())?;
                match operation.as_str() {
                    "init-token" => Ok(
                        serde_json::json!({"bootstrapToken":hub.issue_bootstrap().map_err(|e|e.to_string())?}),
                    ),
                    "bootstrap" => {
                        if std::io::IsTerminal::is_terminal(&std::io::stdin()) {
                            return Err(
                                "Use a protected stdin pipe for the initial password".to_string()
                            );
                        }
                        let mut pw = zeroize::Zeroizing::new(String::new());
                        std::io::stdin()
                            .read_line(&mut pw)
                            .map_err(|e| e.to_string())?;
                        let token = hub.issue_bootstrap().map_err(|e| e.to_string())?;
                        let body = serde_json::json!({
                            "username":username,
                            "email":email,
                            "password":pw.trim_end_matches(['\r','\n']),
                            "bootstrapToken":token
                        });
                        let user = hub
                            .register_governed(&body, true)
                            .map_err(|e| e.to_string())?;
                        Ok(serde_json::json!(user))
                    }
                    _ => hub
                        .offline_admin(
                            &operation,
                            &tenant_id,
                            user_id.as_deref().unwrap_or_default(),
                        )
                        .map_err(|e| e.to_string()),
                }
            };
            match run() {
                Ok(v) => println!("{v}"),
                Err(e) => {
                    eprintln!("{e}");
                    std::process::exit(1)
                }
            }
        }
        Some(Commands::Manage {
            operation,
            env_file,
            data_dir,
        }) => match run_manage(&operation, env_file, data_dir) {
            Ok(message) => println!("{message}"),
            Err(e) => {
                eprintln!("[botark-hub manage] {e}");
                std::process::exit(1);
            }
        },
        Some(Commands::Migrate {
            from_ts_dir,
            to_dir,
            to_backend,
            master_key,
            hub_id,
        }) => {
            let target = match build_backend(&to_backend, &to_dir, &master_key, &hub_id) {
                Ok(b) => b,
                Err(e) => {
                    eprintln!("[botark-hub migrate] FATAL: {}", e);
                    std::process::exit(1);
                }
            };
            match migrate_ts_dir_to_backend(&from_ts_dir, target.as_ref(), &master_key, &hub_id) {
                Ok(report) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&report).unwrap_or_default()
                    );
                }
                Err(e) => {
                    eprintln!("[botark-hub migrate] FAILED: {}", e);
                    std::process::exit(1);
                }
            }
        }
        Some(Commands::Export {
            from_dir,
            from_backend,
            to_ts_dir,
            master_key,
            hub_id,
        }) => {
            let source = match build_backend(&from_backend, &from_dir, &master_key, &hub_id) {
                Ok(b) => b,
                Err(e) => {
                    eprintln!("[botark-hub export] FATAL: {}", e);
                    std::process::exit(1);
                }
            };
            match export_backend_to_ts_dir(source.as_ref(), &to_ts_dir, &master_key, &hub_id) {
                Ok(report) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&report).unwrap_or_default()
                    );
                }
                Err(e) => {
                    eprintln!("[botark-hub export] FAILED: {}", e);
                    std::process::exit(1);
                }
            }
        }
        Some(Commands::Serve {
            env_file,
            host,
            port,
            web_port,
            data_dir,
            web_dist,
            public_origin,
            storage_backend,
        }) => {
            run_serve(
                env_file,
                host,
                port,
                web_port,
                data_dir,
                web_dist,
                public_origin,
                storage_backend,
                policy,
                cli.trust_proxy,
                cli.allow_unsafe_self_register,
            )
            .await;
        }
        None => {
            run_serve(
                cli.env_file,
                cli.host,
                cli.port,
                cli.web_port,
                cli.data_dir,
                cli.web_dist,
                cli.public_origin,
                cli.storage_backend,
                policy,
                cli.trust_proxy,
                cli.allow_unsafe_self_register,
            )
            .await;
        }
    }
}

fn run_manage(
    operation: &str,
    env_file: Option<PathBuf>,
    data_dir: Option<PathBuf>,
) -> Result<String, String> {
    let file_env = env_file
        .as_deref()
        .map(load_env_file)
        .unwrap_or_default();
    let key = env_or(&file_env, "BOTARK_HUB_MASTER_KEY").ok_or("Missing BOTARK_HUB_MASTER_KEY")?;
    let hub_id = env_or(&file_env, "BOTARK_HUB_ID").unwrap_or_else(|| "hub-rust-lab".to_string());
    let data_dir = data_dir
        .or_else(|| env_or(&file_env, "BOTARK_HUB_DATA_DIR").map(PathBuf::from))
        .ok_or("Missing BOTARK_HUB_DATA_DIR or --data-dir")?;
    // The directories have to be cleared before a downgrade also when the feature is off.
    let cfg = ManageConfig::from_lookup(data_dir.clone(), |k| match k {
        "BOTARK_HUB_MANAGE_ENABLED" => Some("true".to_string()),
        _ => env_or(&file_env, k),
    })?
    .ok_or("Management is not configured")?;
    let fence = || -> Result<u64, String> {
        let kind = env_or(&file_env, "BOTARK_HUB_STORAGE_BACKEND")
            .unwrap_or_else(|| "encrypted-files".to_string());
        let state = build_backend(&kind, &data_dir, &key, &hub_id)?.load_security_state();
        Ok(state.map_err(|e| e.code)?.map_or(0, |s| s.manage_fence))
    };
    match operation {
        "reset" => {
            let kept = admin::reset(cfg, &key, &hub_id, fence()?)?;
            Ok(format!(
                "Reset done. Unfinished operations kept locked: {kept}. Start the Hub, then run \
                 confirm-boot."
            ))
        }
        "confirm-boot" => admin::confirm_boot(cfg, &key, &hub_id, fence()?)
            .map(|_| "Management is open until the next reboot.".to_string()),
        "release-damaged" => admin::release_damaged(cfg, &key, &hub_id)
            .map(|n| format!("Damaged operations released: {n}")),
        _ => admin::purge(cfg, &key, &hub_id).map(|_| "Management state removed.".to_string()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_serve(
    env_file: Option<PathBuf>,
    host_arg: Option<String>,
    port_arg: Option<u16>,
    proxy_port_arg: Option<u16>,
    data_dir_arg: Option<PathBuf>,
    web_dist_arg: Option<PathBuf>,
    public_origin_arg: Option<String>,
    storage_backend_arg: Option<String>,
    bind_policy: BindPolicy,
    trust_proxy: bool,
    allow_unsafe_self_register: bool,
) {
    let file_env = env_file
        .as_deref()
        .map(load_env_file)
        .unwrap_or_default();

    let host = host_arg
        .or_else(|| env_or(&file_env, "BOTARK_HUB_HOST"))
        .unwrap_or_else(|| "127.0.0.1".to_string());
    let port = port_arg.unwrap_or_else(|| {
        env_or(&file_env, "BOTARK_HUB_PORT")
            .and_then(|s| s.parse().ok())
            .unwrap_or(18851)
    });
    let proxy_port = proxy_port_arg
        .or_else(|| env_or(&file_env, "BOTARK_WEB_PORT").and_then(|s| s.parse().ok()))
        .or_else(|| env_or(&file_env, "BOTARK_PROXY_PORT").and_then(|s| s.parse().ok()));

    let host = bind_policy.bind_host(&host).unwrap_or_else(|e| {
        eprintln!("[botark-hub] FATAL: {}", e.message);
        std::process::exit(1);
    });
    if !allow_unsafe_self_register
        && !host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
        && env_or(&file_env, "BOTARK_HUB_ALLOW_SELF_REGISTER").as_deref() == Some("true")
    {
        eprintln!("Refusing unsafe self-registration on a non-loopback bind");
        std::process::exit(1)
    }
    let trust_proxy = trust_proxy
        || env_or(&file_env, "BOTARK_HUB_TRUST_PROXY").as_deref() == Some("true");
    // Opt-in only: BOTARK_HUB_COOKIE_REFRESH_MODE MUST strictly default to `disabled`.
    let cookie_refresh_mode = match env_or(&file_env, "BOTARK_HUB_COOKIE_REFRESH_MODE") {
        None => CookieRefreshMode::Disabled,
        Some(raw) => CookieRefreshMode::parse(&raw).unwrap_or_else(|e| {
            eprintln!("[botark-hub] FATAL: {}", e);
            std::process::exit(1);
        }),
    };

    let master_key = match env_or(&file_env, "BOTARK_HUB_MASTER_KEY") {
        Some(k) if decode_master_key(&k).is_ok() => k,
        _ => {
            eprintln!("[botark-hub] FATAL: BOTARK_HUB_MASTER_KEY must be set to a 32-byte base64url AES-256-GCM key");
            std::process::exit(1);
        }
    };
    let hub_id = env_or(&file_env, "BOTARK_HUB_ID").unwrap_or_else(|| "hub-rust-lab".to_string());
    let data_dir = data_dir_arg
        .or_else(|| env_or(&file_env, "BOTARK_HUB_DATA_DIR").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("./botark-rust-hub-data"));
    let web_dist_dir = web_dist_arg
        .or_else(|| env_or(&file_env, "BOTARK_WEB_DIST").map(PathBuf::from));
    let public_origin = public_origin_arg
        .or_else(|| env_or(&file_env, "BOTARK_HUB_PUBLIC_ORIGIN"));
    let backend_kind = storage_backend_arg
        .or_else(|| env_or(&file_env, "BOTARK_HUB_STORAGE_BACKEND"))
        .unwrap_or_else(|| "encrypted-files".to_string());

    let storage = match build_backend(&backend_kind, &data_dir, &master_key, &hub_id) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[botark-hub] FATAL: {}", e);
            std::process::exit(1);
        }
    };

    let build_commit = env_or(&file_env, "BOTARK_BUILD_COMMIT")
        .unwrap_or_else(|| option_env!("BOTARK_BUILD_COMMIT").unwrap_or("rust-dev").to_string());
    let built_at = env_or(&file_env, "BOTARK_BUILT_AT").unwrap_or_else(|| {
        option_env!("BOTARK_BUILT_AT")
            .unwrap_or("1970-01-01T00:00:00Z")
            .to_string()
    });
    let updated_at = env_or(&file_env, "BOTARK_HUB_UPDATED_AT").unwrap_or_else(|| built_at.clone());
    let access_ttl_ms = env_or(&file_env, "BOTARK_HUB_ACCESS_TTL_MS")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(DEFAULT_ACCESS_TTL_MS)
        .clamp(60_000, DEFAULT_ACCESS_TTL_MS);

    let bind_addr = format!("{}:{}", host, port);
    let listener = match TcpListener::bind(&bind_addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("[botark-hub] FATAL: failed to bind {}: {}", bind_addr, e);
            std::process::exit(1);
        }
    };
    let actual_addr = listener.local_addr().unwrap();
    let secondary_listener = if let Some(pp) = proxy_port.filter(|p| *p != actual_addr.port()) {
        Some(TcpListener::bind(format!("{}:{}", host, pp)).await.unwrap_or_else(|e| {
            eprintln!("[botark-hub] FATAL: failed to bind secondary port {}: {}", pp, e);
            std::process::exit(1);
        }))
    } else {
        None
    };
    let mut allowed_origins = Vec::new();
    for socket in std::iter::once(&listener).chain(secondary_listener.iter()) {
        let addr = socket.local_addr().unwrap();
        for name in [host.as_str(), "localhost", "127.0.0.1", "[::1]"] {
            let origin = format!("http://{}:{}", name, addr.port());
            if let Ok(url) = url::Url::parse(&origin) {
                allowed_origins.push(url.origin().ascii_serialization());
            }
        }
    }
    if let Some(extra) = env_or(&file_env, "BOTARK_ALLOWED_ORIGINS") {
        for item in extra.split(',') {
            let trimmed = item.trim().trim_end_matches('/');
            if !trimmed.is_empty() && trimmed != "*" && trimmed != "null" {
                allowed_origins.push(trimmed.to_string());
            }
        }
    }

    let is_loopback_bind = host
        .parse::<std::net::IpAddr>()
        .is_ok_and(|ip| ip.is_loopback());
    let oauth = botark_hub::oauth::OAuthConfig::from_env_lookup(
        |k| env_or(&file_env, k),
        is_loopback_bind,
    )
    .unwrap_or_else(|e| {
        eprintln!("[botark-hub] FATAL: invalid OAuth configuration: {}", e.message);
        std::process::exit(1);
    });

    let manage = ManageConfig::from_lookup(data_dir.clone(), |k| env_or(&file_env, k))
        .unwrap_or_else(|e| {
            eprintln!("[botark-hub] FATAL: {e}");
            std::process::exit(1);
        });

    let config = HubConfig {
        bind_policy,
        trust_proxy,
        cookie_refresh_mode,
        hub_id: hub_id.clone(),
        master_key_base64url: master_key,
        build_commit: build_commit.clone(),
        built_at,
        updated_at,
        deployment_mode: env_or(&file_env, "BOTARK_DEPLOYMENT_MODE")
            .unwrap_or_else(|| "152_isolated_rust_hub_lab".to_string()),
        access_ttl_ms,
        allow_self_registration: env_or(&file_env, "BOTARK_HUB_ALLOW_SELF_REGISTER").as_deref()
            == Some("true"),
        require_replay_headers: env_or(&file_env, "BOTARK_HUB_REQUIRE_REPLAY").as_deref()
            != Some("false"),
        allow_loopback_connectors: env_or(&file_env, "BOTARK_HUB_ALLOW_LOOPBACK_CONNECTORS")
            .as_deref()
            == Some("true"),
        allow_synthetic_relay: env_or(&file_env, "BOTARK_HUB_ALLOW_SYNTHETIC_RELAY").as_deref()
            == Some("true"),
        allowed_origins,
        public_origin,
        web_dist_dir,
        oauth,
        manage,
        ..HubConfig::default()
    };

    let hub = match HubEngine::new(config, storage) {
        Ok(h) => h,
        Err(e) => {
            eprintln!("[botark-hub] FATAL: failed to initialize HubEngine: {}", e);
            std::process::exit(1);
        }
    };

    // Idempotent synthetic lab seeding (only when BOTARK_SEED_USERNAME + BOTARK_SEED_PASSWORD are set)
    if let (Some(u), Some(p)) = (
        env_or(&file_env, "BOTARK_SEED_USERNAME"),
        env_or(&file_env, "BOTARK_SEED_PASSWORD"),
    ) {
        let tenant = env_or(&file_env, "BOTARK_SEED_TENANT_ID").unwrap_or_else(|| "default".into());
        let uid = env_or(&file_env, "BOTARK_SEED_USER_ID").unwrap_or_else(|| "usr_lab_tester".into());
        let acc = env_or(&file_env, "BOTARK_SEED_ACCOUNT_ID").unwrap_or_else(|| "acct_lab_main".into());
        let dname = env_or(&file_env, "BOTARK_SEED_DISPLAY_NAME")
            .unwrap_or_else(|| "BotArk Lab Tester".into());
        match hub.seed_synthetic_lab_fixtures(&u, &p, &tenant, &uid, &acc, &dname) {
            Ok(created) => {
                if created {
                    tracing::info!(username = %u, user_id = %uid, "Seeded synthetic test user & fixtures");
                }
            }
            Err(e) => {
                eprintln!("[botark-hub] FATAL: synthetic fixture seeding failed: {}", e);
                std::process::exit(1);
            }
        }
    }

    if hub.manage_enabled() {
        let hub = Arc::clone(&hub);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                let hub = Arc::clone(&hub);
                let _ = tokio::task::spawn_blocking(move || hub.manage_tick()).await;
            }
        });
    }

    let state = AppState {
        hub: Arc::clone(&hub),
        delegation: DelegationEngine::new(),
    };
    let app = build_router(state);

    let primary_port = actual_addr.port();
    tracing::info!(
        listen = %actual_addr,
        hub_id = %hub_id,
        build_commit = %build_commit,
        backend = %backend_kind,
        cookie_refresh_mode = %cookie_refresh_mode.as_str(),
        web_dist_mounted = hub.web_dist_mounted(),
        "BotArk Rust Hub listening"
    );

    let secondary = secondary_listener.map(|p_listener| {
        let secondary_addr = p_listener.local_addr().unwrap();
        let secondary_port = secondary_addr.port();
        tracing::info!(listen = %secondary_addr, "BotArk Rust Hub secondary same-origin listener active");
        let app_clone = app
            .clone()
            .layer(axum::Extension(LocalListenPort(secondary_port)));
        tokio::spawn(async move {
            let _ = axum::serve(
                p_listener,
                app_clone.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .with_graceful_shutdown(shutdown_signal())
            .await;
        })
    });

    let primary_app = app.layer(axum::Extension(LocalListenPort(primary_port)));
    if let Err(e) = axum::serve(
        listener,
        primary_app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    {
        eprintln!("[botark-hub] server error: {}", e);
    }

    if let Some(handle) = secondary {
        handle.abort();
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
