use crate::{storage, upstream::parse_socks, ApiError, ApiResult, Shared};
use anyhow::Context;
use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, FixedOffset, Months};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{sqlite::SqliteRow, Row, SqliteConnection};
use std::collections::HashSet;
use uuid::Uuid;

mod probe;
#[cfg(test)]
mod tests;

const DAY: i64 = 86_400_000;
const MAX_EXPIRY: i64 = 253_402_300_799_999;
const MAX_BATCH: usize = 500;

pub(crate) fn routes() -> Router<Shared> {
    Router::new()
        .route("/api/socks5", get(list).post(create))
        .route("/api/socks5/import", post(import))
        .route("/api/socks5/batch", post(batch))
        .route("/api/socks5/:id", get(detail).put(edit).delete(remove))
        .route("/api/socks5/:id/test", post(probe::test))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Form {
    socks5: String,
    expiry_time: i64,
    #[serde(default)]
    platform: String,
    #[serde(default)]
    note: String,
}

fn validate_expiry(value: i64) -> ApiResult<i64> {
    if !(1..=MAX_EXPIRY).contains(&value) {
        return Err(ApiError::bad("请输入有效的到期日期和时间"));
    }
    Ok(value)
}

fn validate_note(note: &str) -> ApiResult<()> {
    if note.chars().count() > 2048 {
        return Err(ApiError::bad("备注最多 2048 个字符"));
    }
    Ok(())
}

struct ProxyAddress {
    host: String,
    port: u16,
    secret: Vec<u8>,
    fingerprint: Vec<u8>,
}

impl Form {
    fn validate(&self) -> ApiResult<ProxyAddress> {
        validate_expiry(self.expiry_time)?;
        validate_note(&self.note)?;
        if self.platform.trim().chars().count() > 80 {
            return Err(ApiError::bad("购买平台最多 80 个字符"));
        }
        let raw = self.socks5.trim();
        let parsed = parse_socks(raw).map_err(|e| ApiError::bad(e.to_string()))?;
        // Hash the parsed endpoint so equivalent URL and host:port inputs are duplicates.
        let fingerprint =
            Sha256::digest(serde_json::to_vec(&parsed).context("读取代理地址失败")?).to_vec();
        Ok(ProxyAddress {
            host: parsed["address"]
                .as_str()
                .context("缺少代理地址")?
                .to_owned(),
            port: parsed["port"].as_u64().context("缺少代理端口")? as u16,
            secret: storage::protect(raw.as_bytes(), true)?,
            fingerprint,
        })
    }
}

fn item(row: &SqliteRow) -> Value {
    json!({
        "id":row.get::<String,_>("id"), "host":row.get::<String,_>("host"), "port":row.get::<i64,_>("port"),
        "platform":row.get::<String,_>("platform"), "note":row.get::<String,_>("note"),
        "expiryTime":row.get::<i64,_>("expiry"), "revision":row.get::<i64,_>("revision")
    })
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "lowercase")]
enum Status {
    #[default]
    All,
    Active,
    Soon,
    Expired,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Filters {
    q: String,
    platform: String,
    status: Status,
}

async fn list(State(app): State<Shared>, Query(filters): Query<Filters>) -> ApiResult<Json<Value>> {
    let now = storage::now();
    let cutoff = now + 3 * DAY;
    let (min, max) = match filters.status {
        Status::All => (0, MAX_EXPIRY),
        Status::Active => (cutoff, MAX_EXPIRY),
        Status::Soon => (now, cutoff),
        Status::Expired => (0, now),
    };
    let key = filters.q.trim();
    let rows = sqlx::query("SELECT id,host,port,platform,note,expiry,revision FROM purchased_socks5
        WHERE expiry>? AND expiry<=? AND (?='' OR platform=?) AND
        (?='' OR instr(lower(host || ':' || port),lower(?))>0 OR instr(lower(platform),lower(?))>0 OR instr(lower(note),lower(?))>0)
        ORDER BY expiry,host,port,id")
        .bind(min).bind(max).bind(filters.platform.trim()).bind(filters.platform.trim())
        .bind(key).bind(key).bind(key).bind(key)
        .fetch_all(&app.db).await.context("读取第三方 SOCKS5 列表失败")?;
    Ok(Json(
        json!({"items":rows.iter().map(item).collect::<Vec<_>>(),"now":now}),
    ))
}

async fn load(app: &Shared, id: &str) -> ApiResult<SqliteRow> {
    sqlx::query(
        "SELECT id,host,port,platform,note,expiry,revision,secret FROM purchased_socks5 WHERE id=?",
    )
    .bind(id)
    .fetch_optional(&app.db)
    .await
    .context("读取第三方 SOCKS5 失败")?
    .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "此 SOCKS5 已被删除".into()))
}

fn address(row: &SqliteRow) -> anyhow::Result<String> {
    String::from_utf8(storage::protect(row.get("secret"), false)?).context("无法读取 SOCKS5 地址")
}

async fn detail(State(app): State<Shared>, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let row = load(&app, &id).await?;
    let mut data = item(&row);
    data["socks5"] = json!(address(&row)?);
    Ok(Json(json!({"item":data})))
}

fn write_error(error: sqlx::Error) -> ApiError {
    if error
        .as_database_error()
        .is_some_and(|d| d.is_unique_violation())
    {
        ApiError(StatusCode::CONFLICT, "这个 SOCKS5 已经录入".into())
    } else {
        anyhow::Error::from(error)
            .context("保存第三方 SOCKS5 失败")
            .into()
    }
}

fn changed(rows: u64) -> ApiResult<()> {
    if rows != 1 {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "记录已修改或删除，请刷新后重试".into(),
        ));
    }
    Ok(())
}

async fn insert(conn: &mut SqliteConnection, form: &Form) -> ApiResult<String> {
    let p = form.validate()?;
    let id = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO purchased_socks5(id,host,port,fingerprint,secret,platform,note,expiry) VALUES(?,?,?,?,?,?,?,?)")
        .bind(&id).bind(p.host).bind(i64::from(p.port)).bind(p.fingerprint).bind(p.secret)
        .bind(form.platform.trim()).bind(form.note.trim()).bind(form.expiry_time)
        .execute(conn).await.map_err(write_error)?;
    Ok(id)
}

async fn create(State(app): State<Shared>, Json(form): Json<Form>) -> ApiResult<Json<Value>> {
    let mut conn = app.db.acquire().await.context("打开数据库失败")?;
    let id = insert(&mut conn, &form).await?;
    Ok(Json(json!({"id":id})))
}

#[derive(Deserialize)]
struct Import {
    items: Vec<Form>,
}

async fn import(State(app): State<Shared>, Json(input): Json<Import>) -> ApiResult<Json<Value>> {
    if !(1..=MAX_BATCH).contains(&input.items.len()) {
        return Err(ApiError::bad("每批可录入 1 至 500 条 SOCKS5"));
    }
    let mut tx = app.db.begin().await.context("打开批量录入事务失败")?;
    for (index, form) in input.items.iter().enumerate() {
        insert(&mut tx, form)
            .await
            .map_err(|ApiError(code, message)| {
                ApiError(code, format!("第 {} 行：{message}", index + 1))
            })?;
    }
    tx.commit().await.context("提交批量录入失败")?;
    Ok(Json(json!({"count":input.items.len()})))
}

#[derive(Deserialize)]
struct Edit {
    revision: i64,
    #[serde(flatten)]
    form: Form,
}

async fn edit(
    State(app): State<Shared>,
    Path(id): Path<String>,
    Json(input): Json<Edit>,
) -> ApiResult<Json<Value>> {
    let form = input.form;
    let p = form.validate()?;
    let res = sqlx::query("UPDATE purchased_socks5 SET host=?,port=?,fingerprint=?,secret=?,platform=?,note=?,expiry=?,revision=revision+1 WHERE id=? AND revision=?")
        .bind(p.host).bind(i64::from(p.port)).bind(p.fingerprint).bind(p.secret)
        .bind(form.platform.trim()).bind(form.note.trim()).bind(form.expiry_time)
        .bind(id).bind(input.revision).execute(&app.db).await.map_err(write_error)?;
    changed(res.rows_affected())?;
    Ok(Json(json!({"ok":true})))
}

#[derive(Deserialize)]
struct Version {
    revision: i64,
}

async fn remove(
    State(app): State<Shared>,
    Path(id): Path<String>,
    Query(v): Query<Version>,
) -> ApiResult<Json<Value>> {
    let result = sqlx::query("DELETE FROM purchased_socks5 WHERE id=? AND revision=?")
        .bind(id)
        .bind(v.revision)
        .execute(&app.db)
        .await
        .context("删除第三方 SOCKS5 失败")?;
    changed(result.rows_affected())?;
    Ok(Json(json!({"ok":true})))
}

#[derive(Deserialize)]
struct Target {
    id: String,
    revision: i64,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
enum Action {
    Expiry {
        #[serde(rename = "expiryTime")]
        expiry: Option<i64>,
        days: Option<i64>,
        months: Option<u32>,
        #[serde(rename = "offsetMinutes")]
        offset_minutes: Option<i32>,
    },
    Notes {
        note: String,
    },
    Delete,
}

#[derive(Deserialize)]
struct Batch {
    targets: Vec<Target>,
    #[serde(flatten)]
    action: Action,
}

fn new_expiry(
    expiry: Option<i64>,
    days: Option<i64>,
    months: Option<u32>,
    offset_minutes: Option<i32>,
    base: i64,
) -> ApiResult<i64> {
    let value = match (expiry, days, months) {
        (Some(value), None, None) => Some(value),
        (None, Some(days), None) if days > 0 => days
            .checked_mul(DAY)
            .and_then(|delta| base.checked_add(delta)),
        (None, None, Some(months)) if months > 0 => {
            let offset = offset_minutes
                .unwrap_or(480)
                .checked_mul(60)
                .and_then(FixedOffset::east_opt)
                .ok_or_else(|| ApiError::bad("时区偏移无效"))?;
            DateTime::from_timestamp_millis(base)
                .and_then(|date| {
                    date.with_timezone(&offset)
                        .checked_add_months(Months::new(months))
                })
                .map(|date| date.timestamp_millis())
        }
        _ => return Err(ApiError::bad("请指定到期时间，或输入正整数天数或月数")),
    };
    validate_expiry(value.ok_or_else(|| ApiError::bad("续期后的日期超出范围"))?)
}

async fn batch(State(app): State<Shared>, Json(input): Json<Batch>) -> ApiResult<Json<Value>> {
    let mut ids = HashSet::new();
    if !(1..=MAX_BATCH).contains(&input.targets.len())
        || input.targets.iter().any(|t| !ids.insert(&t.id))
    {
        return Err(ApiError::bad("每批请选择 1 至 500 个不同的 SOCKS5"));
    }
    let now = storage::now();
    let mut tx = app
        .db
        .begin_with("BEGIN IMMEDIATE")
        .await
        .context("打开批量修改事务失败")?;
    for t in &input.targets {
        let query = match &input.action {
            Action::Notes { note } => {
                validate_note(note)?;
                sqlx::query("UPDATE purchased_socks5 SET note=?,revision=revision+1 WHERE id=? AND revision=?").bind(note.trim())
            }
            Action::Delete => sqlx::query("DELETE FROM purchased_socks5 WHERE id=? AND revision=?"),
            Action::Expiry {
                expiry,
                days,
                months,
                offset_minutes,
            } => {
                let current: Option<i64> = sqlx::query_scalar(
                    "SELECT expiry FROM purchased_socks5 WHERE id=? AND revision=?",
                )
                .bind(&t.id)
                .bind(t.revision)
                .fetch_optional(&mut *tx)
                .await
                .context("读取原到期时间失败")?;
                let current = current.ok_or_else(|| {
                    ApiError(
                        StatusCode::CONFLICT,
                        "记录已修改或删除，请刷新后重试".into(),
                    )
                })?;
                let expiry =
                    new_expiry(*expiry, *days, *months, *offset_minutes, current.max(now))?;
                sqlx::query("UPDATE purchased_socks5 SET expiry=?,revision=revision+1 WHERE id=? AND revision=?").bind(expiry)
            }
        };
        let result = query
            .bind(&t.id)
            .bind(t.revision)
            .execute(&mut *tx)
            .await
            .context("批量修改第三方 SOCKS5 失败")?;
        changed(result.rows_affected())?;
    }
    tx.commit().await.context("提交批量修改失败")?;
    Ok(Json(json!({"count":input.targets.len()})))
}
