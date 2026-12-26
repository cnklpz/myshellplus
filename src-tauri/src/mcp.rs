//! MCP server (Streamable HTTP, JSON responses) so external agents such as Claude Code can
//! operate servers. Loopback binding is the default. Explicit remote bindings require an IP
//! allowlist, Bearer authentication, and still reject browser origins.

use std::net::{IpAddr, SocketAddr};
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, anyhow, bail};
use axum::Router;
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use parking_lot::Mutex;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::async_runtime::JoinHandle;
use tokio::sync::oneshot;

use crate::db::Host;
use crate::guard::{self, Kind};
use crate::ssh::{exec, get_conn};
use crate::state::Ctx;
use crate::{agent_log, batch, monitor, transfer};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSettings {
    pub enabled: bool,
    pub port: u16,
    pub token: String,
    #[serde(default = "default_bind_address")]
    pub bind_address: String,
    #[serde(default)]
    pub allowlist: String,
}

/// Errors when the stored settings are unreadable: a corrupt row must not silently become a
/// fresh token (that would break every configured agent without telling the user).
pub fn settings(ctx: &Ctx) -> Result<McpSettings> {
    if let Some(s) = ctx.db.setting::<McpSettings>("mcp")? {
        return Ok(s);
    }
    let s = defaults();
    if let Err(e) = ctx.db.set_setting("mcp", &s) {
        log::warn!("保存 MCP 设置失败: {e:#}");
    }
    Ok(s)
}

/// Settings for a fresh install (with a new, not yet saved token).
pub fn defaults() -> McpSettings {
    McpSettings {
        enabled: false,
        port: 17890,
        token: new_token(),
        bind_address: default_bind_address(),
        allowlist: String::new(),
    }
}

fn default_bind_address() -> String {
    "127.0.0.1".into()
}

/// Returns the URL an agent should use. Bind addresses are restricted to IP literals, so this
/// cannot accidentally turn a generated config into a DNS request to an unexpected host.
pub fn client_url(s: &McpSettings) -> String {
    let host = if s.bind_address.contains(':') { format!("[{}]", s.bind_address) } else { s.bind_address.clone() };
    format!("http://{host}:{}/mcp", s.port)
}

#[derive(Clone, Copy)]
struct IpCidr {
    network: IpAddr,
    prefix: u8,
}

impl IpCidr {
    fn contains(self, ip: IpAddr) -> bool {
        match (self.network, ip) {
            (IpAddr::V4(network), IpAddr::V4(ip)) => mask_v4(network, self.prefix) == mask_v4(ip, self.prefix),
            (IpAddr::V6(network), IpAddr::V6(ip)) => mask_v6(network, self.prefix) == mask_v6(ip, self.prefix),
            _ => false,
        }
    }
}

fn mask_v4(ip: std::net::Ipv4Addr, prefix: u8) -> std::net::Ipv4Addr {
    let bits = u32::from(ip);
    let mask = if prefix == 0 { 0 } else { u32::MAX << (32 - prefix) };
    std::net::Ipv4Addr::from(bits & mask)
}

fn mask_v6(ip: std::net::Ipv6Addr, prefix: u8) -> std::net::Ipv6Addr {
    let bits = u128::from(ip);
    let mask = if prefix == 0 { 0 } else { u128::MAX << (128 - prefix) };
    std::net::Ipv6Addr::from(bits & mask)
}

fn parse_cidr(raw: &str) -> Result<IpCidr> {
    let value = raw.trim();
    if value.is_empty() {
        bail!("MCP IP 白名单中不能有空项");
    }
    let (ip_text, prefix_text) = value.split_once('/').map_or((value, None), |(ip, prefix)| (ip, Some(prefix)));
    let ip = IpAddr::from_str(ip_text).map_err(|_| anyhow!("MCP IP 白名单地址无效: {value}"))?;
    let max = if ip.is_ipv4() { 32 } else { 128 };
    let prefix = match prefix_text {
        Some(p) => p.parse::<u8>().map_err(|_| anyhow!("MCP IP 白名单前缀无效: {value}"))?,
        None => max,
    };
    if prefix > max {
        bail!("MCP IP 白名单前缀超出范围: {value}");
    }
    if prefix == 0 {
        bail!("MCP IP 白名单不能使用 /0，请限制到具体网段");
    }
    let network = match ip {
        IpAddr::V4(ip) => IpAddr::V4(mask_v4(ip, prefix)),
        IpAddr::V6(ip) => IpAddr::V6(mask_v6(ip, prefix)),
    };
    Ok(IpCidr { network, prefix })
}

fn parsed_allowlist(s: &McpSettings) -> Result<Vec<IpCidr>> {
    s.allowlist
        .split([',', '\n', '\r', ' ', '\t'])
        .filter(|item| !item.trim().is_empty())
        .map(parse_cidr)
        .collect()
}

pub fn validate_settings(s: &McpSettings) -> Result<IpAddr> {
    if s.port == 0 {
        bail!("MCP 端口必须在 1 到 65535 之间");
    }
    if s.token.trim().is_empty() {
        bail!("MCP Token 不能为空");
    }
    let bind = IpAddr::from_str(s.bind_address.trim()).map_err(|_| anyhow!("MCP 绑定地址必须是 IPv4 或 IPv6 地址"))?;
    if bind.is_unspecified() {
        bail!("MCP 不能绑定 0.0.0.0 或 ::，请填写本机的 LAN 或 Tailscale 地址");
    }
    if bind.is_multicast() {
        bail!("MCP 不能绑定组播地址，请填写本机的 LAN 或 Tailscale 地址");
    }
    let _ = parsed_allowlist(s)?;
    if !bind.is_loopback() && parsed_allowlist(s)?.is_empty() {
        bail!("远程 MCP 必须设置 IP 白名单");
    }
    Ok(bind)
}

pub fn new_token() -> String {
    let mut b = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut b);
    format!("msp_{}", hex::encode(b))
}

#[derive(Default)]
pub struct McpServer {
    stop: Mutex<Option<(oneshot::Sender<()>, JoinHandle<()>)>>,
    pub running_port: Mutex<Option<u16>>,
    pub running_bind_address: Mutex<Option<String>>,
    /// Serializes restarts so two of them can't race for the port.
    restart_lock: tokio::sync::Mutex<()>,
}

pub async fn restart(ctx: Arc<Ctx>, server: Arc<McpServer>) -> Result<()> {
    let _g = server.restart_lock.lock().await;
    let old = server.stop.lock().take();
    if let Some((tx, mut task)) = old {
        let _ = tx.send(());
        // Wait for the old listener to be released before binding the port again. Graceful
        // shutdown waits for in-flight requests (which may wait on a user prompt), so cap it.
        if tokio::time::timeout(Duration::from_secs(1), &mut task).await.is_err() {
            task.abort();
            let _ = task.await;
        }
    }
    *server.running_port.lock() = None;
    *server.running_bind_address.lock() = None;
    let s = settings(&ctx)?;
    if !s.enabled {
        return Ok(());
    }
    let bind = validate_settings(&s)?;
    let listener = tokio::net::TcpListener::bind(SocketAddr::new(bind, s.port))
        .await
        .map_err(|e| anyhow!("MCP 地址 {}:{} 绑定失败: {e}", bind, s.port))?;
    let (tx, rx) = oneshot::channel();
    let app = Router::new().route("/mcp", post(handle).get(|| async { StatusCode::METHOD_NOT_ALLOWED })).with_state(ctx);
    let task = tauri::async_runtime::spawn(async move {
        let _ = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
            .with_graceful_shutdown(async {
                let _ = rx.await;
            })
            .await;
    });
    *server.stop.lock() = Some((tx, task));
    *server.running_port.lock() = Some(s.port);
    *server.running_bind_address.lock() = Some(bind.to_string());
    Ok(())
}

fn rpc_error(id: Value, code: i64, msg: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": msg } })
}

async fn handle(ConnectInfo(peer): ConnectInfo<SocketAddr>, State(ctx): State<Arc<Ctx>>, headers: HeaderMap, body: String) -> Response {
    // Browsers always send Origin; agents don't. Blocks DNS-rebinding / web pages.
    if headers.get("origin").is_some_and(|o| o != "null") {
        return (StatusCode::FORBIDDEN, "origin not allowed").into_response();
    }
    let settings = match settings(&ctx) {
        Ok(s) => s,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")).into_response(),
    };
    let bind = match validate_settings(&settings) {
        Ok(bind) => bind,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")).into_response(),
    };
    let allowlist = match parsed_allowlist(&settings) {
        Ok(v) => v,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}")).into_response(),
    };
    if !bind.is_loopback() && !allowlist.iter().any(|cidr| cidr.contains(peer.ip())) {
        return (StatusCode::FORBIDDEN, "client address not allowed").into_response();
    }
    let token = settings.token;
    let ok = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .is_some_and(|t| constant_eq(t.as_bytes(), token.as_bytes()));
    if !ok {
        return (StatusCode::UNAUTHORIZED, "invalid token").into_response();
    }
    let Ok(req) = serde_json::from_str::<Value>(&body) else {
        return axum::Json(rpc_error(Value::Null, -32700, "parse error")).into_response();
    };
    let Some(id) = req.get("id").cloned() else {
        return StatusCode::ACCEPTED.into_response(); // notification
    };
    let method = req["method"].as_str().unwrap_or_default();
    let params = req.get("params").cloned().unwrap_or(json!({}));
    let resp = match method {
        "initialize" => json!({
            "jsonrpc": "2.0", "id": id,
            "result": {
                "protocolVersion": params["protocolVersion"].as_str().unwrap_or("2025-06-18"),
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "myshellplus", "version": env!("CARGO_PKG_VERSION") },
                "instructions": "MyShell+ SSH 管理工具。先用 list_hosts 获取服务器，host 参数可传 id 或名称。部分操作需要用户在 MyShell+ 中确认，被拒绝时不要重试同一操作。"
            }
        }),
        "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        "tools/list" => json!({ "jsonrpc": "2.0", "id": id, "result": { "tools": tools() } }),
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or_default().to_string();
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            let result = match call_tool(&ctx, &name, &args).await {
                Ok(v) => json!({ "content": [{ "type": "text", "text": to_text(&v) }], "isError": false }),
                Err(e) => json!({ "content": [{ "type": "text", "text": format!("{e:#}") }], "isError": true }),
            };
            json!({ "jsonrpc": "2.0", "id": id, "result": result })
        }
        _ => rpc_error(id, -32601, "method not found"),
    };
    axum::Json(resp).into_response()
}

fn constant_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn to_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        _ => serde_json::to_string_pretty(v).unwrap_or_default(),
    }
}

fn tools() -> Value {
    let host = json!({ "type": "string", "description": "服务器 id 或名称" });
    json!([
        { "name": "list_hosts", "description": "列出可用的服务器（含分组、地址、Agent 权限、是否已连接）",
          "inputSchema": { "type": "object", "properties": { "group": { "type": "string" } } } },
        { "name": "run_command", "description": "在服务器上执行非交互命令，返回 stdout/stderr/退出码。根据服务器权限可能需要用户确认。",
          "inputSchema": { "type": "object", "required": ["host", "command"], "properties": {
              "host": host, "command": { "type": "string" }, "timeout_secs": { "type": "integer", "default": 60 } } } },
        { "name": "batch_run", "description": "在多台服务器上并发执行同一命令",
          "inputSchema": { "type": "object", "required": ["hosts", "command"], "properties": {
              "hosts": { "type": "array", "items": { "type": "string" } }, "command": { "type": "string" },
              "timeout_secs": { "type": "integer", "default": 60 } } } },
        { "name": "host_status", "description": "获取服务器实时状态：CPU、内存、负载、网络、磁盘、进程",
          "inputSchema": { "type": "object", "required": ["host"], "properties": { "host": host } } },
        { "name": "list_dir", "description": "列出远程目录",
          "inputSchema": { "type": "object", "required": ["host", "path"], "properties": { "host": host, "path": { "type": "string" } } } },
        { "name": "read_file", "description": "读取远程文本文件（≤5MB）",
          "inputSchema": { "type": "object", "required": ["host", "path"], "properties": { "host": host, "path": { "type": "string" } } } },
        { "name": "write_file", "description": "写入远程文本文件（覆盖）",
          "inputSchema": { "type": "object", "required": ["host", "path", "content"], "properties": {
              "host": host, "path": { "type": "string" }, "content": { "type": "string" } } } },
        { "name": "list_terminals", "description": "列出用户当前打开的终端会话",
          "inputSchema": { "type": "object", "properties": {} } },
        { "name": "read_terminal", "description": "读取终端会话最近的输出（纯文本）",
          "inputSchema": { "type": "object", "required": ["session_id"], "properties": {
              "session_id": { "type": "string" }, "lines": { "type": "integer", "default": 100 } } } },
        { "name": "send_terminal", "description": "向用户可见的终端会话输入文本（用于交互式程序）",
          "inputSchema": { "type": "object", "required": ["session_id", "input"], "properties": {
              "session_id": { "type": "string" }, "input": { "type": "string" }, "press_enter": { "type": "boolean", "default": true } } } }
    ])
}

fn resolve_host(ctx: &Ctx, key: &str) -> Result<Host> {
    let hosts = ctx.db.list_hosts()?;
    let h = hosts
        .iter()
        .find(|h| h.id == key)
        .or_else(|| hosts.iter().find(|h| h.name == key))
        .or_else(|| hosts.iter().find(|h| h.name.eq_ignore_ascii_case(key) || h.host == key))
        .cloned()
        .ok_or_else(|| anyhow!("找不到服务器: {key}"))?;
    if h.agent_policy == "deny" {
        bail!("找不到服务器: {key}");
    }
    Ok(h)
}

fn arg_str<'a>(args: &'a Value, k: &str) -> Result<&'a str> {
    args[k].as_str().ok_or_else(|| anyhow!("缺少参数 {k}"))
}

async fn call_tool(ctx: &Arc<Ctx>, name: &str, args: &Value) -> Result<Value> {
    let timeout = Duration::from_secs(args["timeout_secs"].as_u64().unwrap_or(60).clamp(1, 1800));
    match name {
        "list_hosts" => {
            let connected = ctx.pool.connected_ids();
            let group = args["group"].as_str();
            let list: Vec<Value> = ctx
                .db
                .list_hosts()?
                .into_iter()
                .filter(|h| h.agent_policy != "deny")
                .filter(|h| group.is_none_or(|g| h.group_name == g))
                .map(|h| {
                    json!({ "id": h.id, "name": h.name, "group": h.group_name, "address": format!("{}@{}:{}", h.username, h.host, h.port),
                            "policy": h.agent_policy, "connected": connected.contains(&h.id), "tags": h.tags, "notes": h.notes })
                })
                .collect();
            Ok(json!(list))
        }
        "run_command" => {
            let h = resolve_host(ctx, arg_str(args, "host")?)?;
            let cmd = arg_str(args, "command")?;
            guard::authorize(ctx, &h, Kind::Command(cmd)).await?;
            let logged = agent_log::start(ctx, &h.id, cmd);
            let res = async {
                let c = get_conn(ctx.clone(), h.id.clone()).await?;
                exec::run(&c, cmd, timeout).await
            }
            .await;
            let outcome = match &res {
                Ok(r) => agent_log::Outcome {
                    stdout: r.stdout.clone(),
                    stderr: r.stderr.clone(),
                    exit_code: r.exit_code,
                    error: r.timed_out.then(|| "执行超时".to_string()),
                    truncated: r.truncated,
                },
                Err(e) => agent_log::Outcome {
                    stdout: String::new(),
                    stderr: String::new(),
                    exit_code: None,
                    error: Some(format!("{e:#}")),
                    truncated: false,
                },
            };
            logged.finish(outcome);
            Ok(serde_json::to_value(res?)?)
        }
        "batch_run" => {
            let cmd = arg_str(args, "command")?;
            let mut ids = Vec::new();
            for k in args["hosts"].as_array().cloned().unwrap_or_default() {
                let h = resolve_host(ctx, k.as_str().unwrap_or_default())?;
                guard::authorize(ctx, &h, Kind::Command(cmd)).await?;
                ids.push(h.id);
            }
            let logged: Vec<(String, agent_log::Running)> = ids.iter().map(|id| (id.clone(), agent_log::start(ctx, id, cmd))).collect();
            let res = batch::run_many(ctx.clone(), crate::util::new_id(), ids, cmd.into(), timeout).await;
            for (host_id, run) in logged {
                let Some(r) = res.iter().find(|r| r.host_id == host_id) else { continue };
                run.finish(agent_log::Outcome {
                        stdout: r.stdout.clone(),
                        stderr: r.stderr.clone(),
                        exit_code: r.exit_code,
                        error: r.error.clone(),
                    truncated: false,
                });
            }
            Ok(serde_json::to_value(res)?)
        }
        "host_status" => {
            let h = resolve_host(ctx, arg_str(args, "host")?)?;
            if ctx.monitors.latest(&h.id).is_none() {
                // Monitors only sample live connections.
                get_conn(ctx.clone(), h.id.clone()).await?;
                monitor::subscribe(ctx.clone(), h.id.clone(), false);
                for _ in 0..20 {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    if ctx.monitors.latest(&h.id).is_some() {
                        break;
                    }
                }
                let (c2, id2) = (ctx.clone(), h.id.clone());
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    monitor::unsubscribe(&c2, &id2, false);
                });
            }
            let snap = ctx.monitors.snapshot(&h.id);
            if let Some(e) = snap.error {
                bail!(e);
            }
            Ok(json!({ "info": snap.info, "latest": snap.history.last() }))
        }
        "list_dir" => {
            let h = resolve_host(ctx, arg_str(args, "host")?)?;
            let path = arg_str(args, "path")?;
            guard::authorize(ctx, &h, Kind::ReadFile(path)).await?;
            let (real, entries) = transfer::list_dir(ctx.clone(), h.id, path.into()).await?;
            Ok(json!({ "path": real, "entries": entries }))
        }
        "read_file" => {
            let h = resolve_host(ctx, arg_str(args, "host")?)?;
            let path = arg_str(args, "path")?;
            guard::authorize(ctx, &h, Kind::ReadFile(path)).await?;
            Ok(json!(transfer::read_text(ctx.clone(), h.id, path.into()).await?))
        }
        "write_file" => {
            let h = resolve_host(ctx, arg_str(args, "host")?)?;
            let path = arg_str(args, "path")?;
            let content = arg_str(args, "content")?;
            guard::authorize(ctx, &h, Kind::WriteFile(path)).await?;
            transfer::write_text(ctx.clone(), h.id, path.into(), content.into()).await?;
            Ok(json!("ok"))
        }
        "list_terminals" => {
            let hosts = ctx.db.list_hosts()?;
            let list: Vec<Value> = ctx
                .terms
                .list()
                .into_iter()
                .filter_map(|t| {
                    let h = hosts.iter().find(|h| h.id == t.host_id && h.agent_policy != "deny")?;
                    Some(json!({ "sessionId": t.id, "host": h.name, "hostId": h.id, "alive": t.alive }))
                })
                .collect();
            Ok(json!(list))
        }
        "read_terminal" => {
            let s = ctx.terms.get(arg_str(args, "session_id")?)?;
            let h = resolve_host(ctx, &s.host_id)?;
            guard::authorize(ctx, &h, Kind::ReadFile("<terminal>")).await?;
            Ok(json!(s.tail_text(args["lines"].as_u64().unwrap_or(100).clamp(1, 2000) as usize)))
        }
        "send_terminal" => {
            let s = ctx.terms.get(arg_str(args, "session_id")?)?;
            let h = resolve_host(ctx, &s.host_id)?;
            let mut input = arg_str(args, "input")?.to_string();
            guard::authorize(ctx, &h, Kind::TerminalInput(&input)).await?;
            if args["press_enter"].as_bool().unwrap_or(true) {
                input.push('\r');
            }
            s.write(input.as_bytes()).await?;
            Ok(json!("ok"))
        }
        _ => bail!("未知工具: {name}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(bind_address: &str, allowed_ips: Vec<&str>) -> McpSettings {
        McpSettings {
            enabled: true,
            port: 17890,
            token: "token".into(),
            bind_address: bind_address.into(),
            allowlist: allowed_ips.join(","),
        }
    }

    #[test]
    fn defaults_to_loopback_without_allowlist() {
        let s = defaults();
        assert_eq!(s.bind_address, "127.0.0.1");
        assert!(s.allowlist.is_empty());
        assert!(validate_settings(&s).is_ok());
    }

    #[test]
    fn old_settings_get_safe_remote_defaults() {
        let s: McpSettings = serde_json::from_str(r#"{"enabled":true,"port":17890,"token":"token"}"#).unwrap();
        assert_eq!(s.bind_address, "127.0.0.1");
        assert!(s.allowlist.is_empty());
        assert!(validate_settings(&s).is_ok());
    }

    #[test]
    fn remote_binding_requires_allowlist() {
        assert!(validate_settings(&settings("192.168.31.201", vec![])).is_err());
        assert!(validate_settings(&settings("192.168.31.201", vec!["192.168.31.173"])).is_ok());
    }

    #[test]
    fn allowlist_supports_ipv4_and_ipv6_cidr() {
        let v4 = parse_cidr("192.168.31.0/24").unwrap();
        assert!(v4.contains("192.168.31.173".parse().unwrap()));
        assert!(!v4.contains("192.168.32.173".parse().unwrap()));
        let v6 = parse_cidr("fd00::/8").unwrap();
        assert!(v6.contains("fd12::1".parse().unwrap()));
        assert!(!v6.contains("fe12::1".parse().unwrap()));
        assert!(parse_cidr("0.0.0.0/0").is_err());
    }

    #[test]
    fn client_url_brackets_ipv6() {
        let s = settings("::1", vec![]);
        assert_eq!(client_url(&s), "http://[::1]:17890/mcp");
    }
}
