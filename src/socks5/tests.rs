use super::*;
use crate::App;
use std::{collections::HashMap, sync::Arc};
use tokio::sync::{Mutex, Semaphore};

fn form(socks5: &str) -> Form {
    Form {
        socks5: socks5.into(),
        platform: "示例".into(),
        note: String::new(),
        expiry_time: 2_000_000_000_000,
    }
}

#[tokio::test]
async fn imports_and_versioned_batches_roll_back_the_whole_selection() {
    let dir = tempfile::tempdir().unwrap();
    let app = Arc::new(App {
        db: storage::open(dir.path()).await.unwrap(),
        client: reqwest::Client::new(),
        locks: Mutex::new(HashMap::new()),
        traffic_lock: Mutex::new(()),
        upstream_slots: Semaphore::new(1),
        backup_slot: Semaphore::new(1),
    });
    let original = create(
        State(app.clone()),
        Json(form("socks5://user:fixture@EXAMPLE.org:1080")),
    )
    .await
    .ok()
    .unwrap()
    .0["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let collision = import(
        State(app.clone()),
        Json(Import {
            items: vec![
                form("192.0.2.2:1080"),
                form("example.org:1080:user:fixture"),
            ],
        }),
    )
    .await
    .err()
    .unwrap();
    assert_eq!(collision.0, StatusCode::CONFLICT);
    assert!(collision.1.contains("第 2 行"));
    let stale = Batch {
        targets: vec![
            Target {
                id: original.clone(),
                revision: 0,
            },
            Target {
                id: "removed".into(),
                revision: 0,
            },
        ],
        action: Action::Notes {
            note: "must roll back".into(),
        },
    };
    assert_eq!(
        batch(State(app.clone()), Json(stale))
            .await
            .err()
            .unwrap()
            .0,
        StatusCode::CONFLICT
    );
    let result = list(State(app.clone()), Query(Filters::default()))
        .await
        .ok()
        .unwrap()
        .0;
    let items = result["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["note"], "");
    assert_eq!(items[0]["revision"], 0);
    assert!(!result.to_string().contains("fixture"));
    assert_eq!(
        detail(State(app), Path(original)).await.ok().unwrap().0["item"]["socks5"],
        "socks5://user:fixture@EXAMPLE.org:1080"
    );
}

#[test]
fn renewals_use_the_local_calendar_at_month_end_and_validate_overflow() {
    let local = |date: &str| {
        DateTime::parse_from_rfc3339(date)
            .unwrap()
            .timestamp_millis()
    };
    let base = local("2028-01-31T00:15:00+08:00");
    assert_eq!(
        new_expiry(None, None, Some(1), Some(480), base).ok(),
        Some(local("2028-02-29T00:15:00+08:00"))
    );
    assert!(new_expiry(None, Some(i64::MAX), None, None, base).is_err());
    assert!(new_expiry(Some(1234), Some(1), None, None, base).is_err());
}
