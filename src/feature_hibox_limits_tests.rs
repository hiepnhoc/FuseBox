//! HiBox: a client's `limits` list from a real request to its refusal, through the
//! proxy, the usage database and the refresh, with the mock provider answering.

use super::*;
use crate::policy::limits::{Limit, Unit};

fn line(usd: Option<f64>, requests: Option<u64>, every: &str, models: &[&str]) -> Limit {
    Limit {
        usd,
        tokens: None,
        requests,
        every: every.parse().unwrap(),
        models: models.iter().map(|m| m.to_string()).collect(),
    }
}

fn named(id: &str, limits: Option<Vec<Limit>>) -> NamedClient {
    NamedClient { id: id.into(), label: id.into(), key: format!("fbx_{id}"), limits, ..Default::default() }
}

#[tokio::test]
async fn a_limits_list_counts_answered_requests_and_refuses_the_one_over() {
    let s = setup(|cfg, _| {
        cfg.usage.database = Some(format!("{}/usage.sqlite3", cfg.auth_dir));
        cfg.named_clients = vec![
            named("paced", Some(vec![line(None, Some(2), "5h", &[]), line(Some(50.0), None, "week", &[])])),
            named("astra", Some(vec![line(None, Some(1), "day", &["gpt-6-astra"])])),
            named("free", None),
        ];
    })
    .await;
    let used = |id: &str| {
        let cfg = s.app.cfg();
        let client = cfg.named_clients.iter().find(|c| c.id == id).unwrap();
        s.app.clients.windows(client).iter().map(|w| (w.unit, w.used, w.reached)).collect::<Vec<_>>()
    };
    // Until the use is read, nobody can say a key is under its limits. A key without
    // limits is not held up.
    assert_eq!(ask(&s, "fbx_paced", "gpt-6-astra", &[]).await.0, 503);
    assert_eq!(ask(&s, "fbx_free", "gpt-6-astra", &[]).await.0, 200);
    crate::policy::refresh(&s.app).await;

    assert_eq!(ask(&s, "fbx_paced", "gpt-6-astra", &[]).await.0, 200);
    assert_eq!(ask(&s, "fbx_paced", "gpt-6-astra", &[]).await.0, 200);
    // The second answer spent the limit: the third is refused at once, with no refresh
    // in between, and never reaches the provider.
    let asked = s.mock.calls.lock().len();
    let (status, body) = ask(&s, "fbx_paced", "gpt-6-astra", &[]).await;
    assert_eq!(status, 429, "{body}");
    assert_eq!(s.mock.calls.lock().len(), asked);
    let paced = used("paced");
    assert_eq!((paced[0].0, paced[0].1, paced[0].2), (Unit::Requests, 2.0, true));
    assert!(paced[1].0 == Unit::Usd && paced[1].1 > 0.0 && !paced[1].2, "{paced:?}");

    // Once written and read back, the count is the same, however often it is read.
    s.app.usage.as_ref().unwrap().flush().await.unwrap();
    for _ in 0..3 {
        crate::policy::refresh(&s.app).await;
        assert_eq!(used("paced"), paced);
    }
    assert_eq!(ask(&s, "fbx_paced", "gpt-6-astra", &[]).await.0, 429);

    // A line for one model: that model is refused once spent, the key's others are not.
    assert_eq!(ask(&s, "fbx_astra", "gpt-6-astra", &[]).await.0, 200);
    let (status, body) = ask(&s, "fbx_astra", "gpt-6-astra", &[]).await;
    assert_eq!(status, 429, "{body}");
    assert!(body.contains("on gpt-6-astra") && body.contains("usage_limit_reached"), "{body}");
    assert_eq!(used("astra"), [(Unit::Requests, 1.0, true)]);
    // Nobody else's use counts against a key.
    assert_eq!(ask(&s, "fbx_free", "gpt-6-astra", &[]).await.0, 200);
    assert!(used("free").is_empty());

    // Raising the limit in the config lets the key in again without a restart.
    let mut cfg = (*s.app.cfg()).clone();
    cfg.named_clients[0].limits = Some(vec![line(None, Some(3), "5h", &[])]);
    s.app.set_config(cfg);
    assert_eq!(ask(&s, "fbx_paced", "gpt-6-astra", &[]).await.0, 200);
    assert_eq!(ask(&s, "fbx_paced", "gpt-6-astra", &[]).await.0, 429);
}
