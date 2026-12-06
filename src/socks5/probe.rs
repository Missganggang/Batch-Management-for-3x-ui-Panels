use super::{address, load};
use crate::{upstream::parse_socks, ApiError, ApiResult, Shared};
use anyhow::{ensure, Context, Result};
use axum::{
    extract::{Path, State},
    Json,
};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};

async fn handshake(proxy: &Value) -> Result<()> {
    let host = proxy["address"].as_str().context("缺少代理地址")?;
    let port = proxy["port"].as_u64().context("缺少代理端口")? as u16;
    let mut stream = TcpStream::connect((host, port))
        .await
        .context("无法连接该 SOCKS5 地址")?;
    let account = proxy["users"].as_array().and_then(|a| a.first());
    let method = if account.is_some() { 2 } else { 0 };
    stream
        .write_all(&[5, 1, method])
        .await
        .context("发送 SOCKS5 握手失败")?;
    let mut reply = [0; 2];
    stream
        .read_exact(&mut reply)
        .await
        .context("未收到 SOCKS5 握手响应")?;
    ensure!(reply[0] == 5, "目标未返回 SOCKS5 协议响应");
    ensure!(reply[1] == method, "服务端不接受此认证方式，请核对账号密码");
    if let Some(account) = account {
        let user = account["user"].as_str().context("缺少用户名")?.as_bytes();
        let pass = account["pass"].as_str().context("缺少密码")?.as_bytes();
        // parse_socks enforces the single-octet limits in RFC 1929.
        let mut credentials =
            zeroize::Zeroizing::new(Vec::with_capacity(3 + user.len() + pass.len()));
        credentials.extend_from_slice(&[1, user.len() as u8]);
        credentials.extend_from_slice(user);
        credentials.push(pass.len() as u8);
        credentials.extend_from_slice(pass);
        stream
            .write_all(&credentials)
            .await
            .context("发送 SOCKS5 认证失败")?;
        stream
            .read_exact(&mut reply)
            .await
            .context("未收到 SOCKS5 认证响应")?;
        ensure!(reply == [1, 0], "账号或密码验证失败");
    }
    Ok(())
}

pub(super) async fn test(
    State(app): State<Shared>,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    let row = load(&app, &id).await?;
    let proxy = parse_socks(&address(&row)?)?;
    let _slot = app.upstream_slots.acquire().await.expect("open semaphore");
    let start = Instant::now();
    tokio::time::timeout(Duration::from_secs(6), handshake(&proxy))
        .await
        .map_err(|_| ApiError::upstream(anyhow::anyhow!("SOCKS5 握手超时")))?
        .map_err(ApiError::upstream)?;
    Ok(Json(json!({"latencyMs":start.elapsed().as_millis()})))
}
