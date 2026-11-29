use gozar_core::{transition, State};

fn host(now_ms: u64) -> serde_json::Value {
    let mut host = serde_json::to_value(State::default()).unwrap()["host"].clone();
    host["nowMs"] = json!(now_ms);
    host
}
use serde_json::json;

#[test]
fn stale_start_probe_becomes_unverified() {
    let issued = transition(&json!({
        "host": host(100),
        "adapters": [{
            "id": "fixture",
            "audience": "public",
            "ownership": "external-owned",
            "endpoint": "https://fixture.example",
            "capabilities": {"https": true}
        }],
        "command": {"type": "start", "adapterId": "fixture", "consent": true}
    }).to_string()).expect("start fixture");
    assert_eq!(issued.state.phase, "validating");
    let probe = issued.effects.iter().find(|effect| effect.operation == "probe").unwrap();
    let before = transition(&json!({
        "state": issued.state,
        "host": host(5099),
        "command": {"type": "status"}
    }).to_string()).expect("status before deadline");
    assert_eq!(before.state.phase, "validating");
    let expired = transition(&json!({
        "state": before.state,
        "host": host(5101),
        "command": {"type": "status"}
    }).to_string()).expect("status after deadline");
    assert_eq!(expired.state.phase, "failed");
    assert!(expired.events.iter().any(|event| event["type"] == "startup-probe-timeout"));
    assert!(expired.state.limitations.iter().any(|limit| limit.contains("Startup probe timed out")));
    assert!(expired.state.published.is_none());
    let late = transition(&json!({
        "state": expired.state,
        "host": host(5102),
        "command": {
            "type": "effect-result",
            "effectId": probe.id,
            "sessionId": probe.session_id,
            "generation": probe.generation,
            "ok": true,
            "result": {"status": 200, "vantage": "public"}
        }
    }).to_string()).expect("ignore late result");
    assert_eq!(late.state.phase, "failed");
    assert!(late.state.published.is_none());
    assert!(late.action.is_none());
}
