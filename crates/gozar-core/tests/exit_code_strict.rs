use gozar_core::transition;
use serde_json::{json, Value};

fn detection(parser: Option<Value>, result: Value) -> String {
    let mut recipe = json!({"kind": "read-file", "path": "fixture.txt"});
    if let Some(parser) = parser {
        recipe["parser"] = parser;
    }
    let detected = transition(&json!({
        "adapters": [{"id":"fixture","audience":"local","ownership":"external-owned",
                      "recipes":{"detect":recipe}}],
        "command": {"type":"detect"}
    }).to_string()).expect("issue fixture detection");
    let effect = &detected.effects[0];
    transition(&json!({
        "state": detected.state,
        "command": {"type":"effect-result","effectId":effect.id,
                    "sessionId":effect.session_id,"generation":effect.generation,
                    "ok":true,"result":result}
    }).to_string()).expect("complete fixture detection").state.observations["fixture"].clone()
}

#[test]
fn an_explicit_exit_code_requires_an_integer_zero() {
    for result in [json!({}), json!({"exitCode":null}), json!({"exitCode":"0"}), json!({"exitCode":1})] {
        assert_eq!(detection(Some(json!({"kind":"exit-code"})), result), "unknown");
    }
    assert_eq!(detection(Some(json!({"kind":"exit-code"})), json!({"exitCode":0})), "present");
}

#[test]
fn blank_or_omitted_parser_keeps_non_process_behavior() {
    assert_eq!(detection(Some(json!({"kind":""})), json!({})), "present");
    assert_eq!(detection(None, json!({})), "present");
    assert_eq!(detection(None, json!({"exitCode":1})), "unknown");
}
