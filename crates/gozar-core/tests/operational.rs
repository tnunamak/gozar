use serde_json::{json, Value};
fn run(input: Value) -> Value {
    let out: Value = serde_json::from_str(&gozar_core::step(&input.to_string())).unwrap();
    assert!(out.get("state").is_some(), "{out}");
    let roundtrip = serde_json::from_value::<gozar_core::State>(out["state"].clone());
    assert!(
        roundtrip.is_ok(),
        "state cannot roundtrip: {}",
        roundtrip.unwrap_err()
    );
    out
}
#[test]
fn public_step_returns_the_same_typed_error_for_missing_or_invalid_json() {
    let expected = json!({"error":{
        "code":"invalid-input",
        "message":"invalid input JSON or protocol shape"
    }});
    for input in ["", "{", "{}"] {
        let output: Value = serde_json::from_str(&gozar_core::step(input)).unwrap();
        assert_eq!(output, expected);
    }
}

#[test]
fn valid_json_primitives_are_not_protocol_envelopes() {
    let expected = json!({"error":{
        "code":"invalid-input",
        "message":"invalid input JSON or protocol shape"
    }});
    for input in ["null", "false", "42", r#""synthetic""#] {
        let output: Value = serde_json::from_str(&gozar_core::step(input)).unwrap();
        assert_eq!(output, expected, "input: {input}");
    }
}

#[test]
fn misspelled_host_clock_fails_without_a_snapshot_or_effect() {
    let input = json!({"command":{"type":"status"},"host":{"nowMillis":25}});
    let result: Value = serde_json::from_str(&gozar_core::step(&input.to_string())).unwrap();

    assert_eq!(
        result,
        json!({"error":{"code":"invalid-input","message":"invalid input JSON or protocol shape"}})
    );
}

#[test]
fn omitting_host_preserves_last_clock_for_following_transitions() {
    let initial = run(json!({"command":{"type":"status"},"host":{"nowMs":25}}));
    let polled = run(json!({"state":initial["state"],"command":{"type":"status"}}));
    assert_eq!(polled["snapshot"], initial["snapshot"]);
    assert_eq!(polled["effects"], json!([]));

    let input = json!({"state":polled["state"],"command":{"type":"status"},"host":{"nowMs":24}});
    let result: Value = serde_json::from_str(&gozar_core::step(&input.to_string())).unwrap();
    assert_eq!(
        result,
        json!({"error":{"code":"invalid-input","message":"host clock moved backwards"}})
    );
}

#[test]
fn repeated_status_preserves_the_same_snapshot_without_effects() {
    let first = run(json!({"command":{"type":"status","sessionId":"inert-status-fixture"}}));
    assert_eq!(first["snapshot"]["sessionId"], "inert-status-fixture");
    assert_eq!(first["effects"], json!([]));
    assert_eq!(first["events"], json!([]));
    assert!(first.get("action").is_none());
    let second = run(json!({"state":first["state"],"command":{"type":"status"}}));
    assert_eq!(second, first);
}

#[test]
fn unsupported_show_help_reports_correlated_event_without_an_effect() {
    let session = "fixture-show-help";
    let out = run(json!({"command":{"type":"show-help","sessionId":session}}));
    let generation = out["snapshot"]["generation"].clone();

    assert_eq!(out["snapshot"]["sessionId"], session);
    assert!(generation.is_u64());
    assert_eq!(
        out["events"],
        json!([{"type":"unsupported-command","sessionId":session,"generation":generation}])
    );
    assert_eq!(out["effects"], json!([]));
    assert!(out.get("action").is_none());
}

#[test]
fn unsupported_help_diagnostic_does_not_repeat_on_later_status() {
    let initial = run(json!({"command":{"type":"status","sessionId":"fixture-help-once"}}));
    let help = run(json!({
        "state": initial["state"],
        "command": {"type":"show-help"}
    }));
    assert_eq!(help["events"].as_array().unwrap().len(), 1);
    assert_eq!(help["events"][0]["type"], "unsupported-command");
    assert_eq!(help["events"][0]["sessionId"], initial["snapshot"]["sessionId"]);
    assert_eq!(help["effects"], json!([]));

    let status = run(json!({"state":help["state"],"command":{"type":"status"}}));
    assert_eq!(status["snapshot"], help["snapshot"]);
    assert_eq!(status["events"], json!([]));
    assert_eq!(status["effects"], json!([]));
}

#[test]
fn invalid_saved_state_reports_only_typed_input_error() {
    let expected = json!({
        "error": {
            "code": "invalid-input",
            "message": "invalid input JSON or protocol shape"
        }
    });
    for state in [json!(false), json!("not-a-snapshot")] {
        let input = json!({"state":state,"command":{"type":"status"}});
        let result: Value =
            serde_json::from_str(&gozar_core::step(&input.to_string())).unwrap();
        assert_eq!(result, expected, "state: {state}");
    }
}

#[test]
fn status_rejects_a_clock_behind_the_preceding_snapshot() {
    let first = run(json!({"command":{"type":"status"},"host":{"nowMs":25}}));
    let next = json!({
        "state": first["state"],
        "command": {"type":"status"},
        "host": {"nowMs":24}
    });
    let failure: Value = serde_json::from_str(&gozar_core::step(&next.to_string())).unwrap();
    assert_eq!(
        failure,
        json!({"error":{"code":"invalid-input","message":"host clock moved backwards"}})
    );
}

#[test]
fn status_at_the_same_explicit_clock_tick_has_no_effects() {
    let first = run(json!({"command":{"type":"status"},"host":{"nowMs":25}}));
    let next = run(json!({
        "state": first["state"],
        "command": {"type":"status"},
        "host": {"nowMs":25}
    }));
    assert_eq!(next["snapshot"], first["snapshot"]);
    assert_eq!(next["effects"], json!([]));
    assert_eq!(next["events"], json!([]));
}

#[test]
fn status_rejects_non_unsigned_clock_values_at_the_json_boundary() {
    let expected = json!({
        "error": {
            "code": "invalid-input",
            "message": "invalid input JSON or protocol shape"
        }
    });
    for now in [json!(-1), json!(1.25), json!("25")] {
        let input = json!({"command":{"type":"status"},"host":{"nowMs":now}});
        let result: Value =
            serde_json::from_str(&gozar_core::step(&input.to_string())).unwrap();
        assert_eq!(result, expected, "clock value: {now}");
    }
}

#[test]
fn a_rejected_clock_sample_does_not_prevent_retry_with_the_saved_state() {
    let first = run(json!({"command":{"type":"status"},"host":{"nowMs":25}}));
    let rejected = json!({
        "state": first["state"],
        "command": {"type":"status"},
        "host": {"nowMs":24}
    });
    let refusal: Value = serde_json::from_str(&gozar_core::step(&rejected.to_string())).unwrap();
    assert_eq!(refusal["error"]["code"], "invalid-input");
    assert!(refusal.get("state").is_none());

    let next = run(json!({
        "state": first["state"],
        "command": {"type":"status"},
        "host": {"nowMs":26}
    }));
    for field in ["sessionId", "generation", "phase"] {
        assert_eq!(next["snapshot"][field], first["snapshot"][field], "{field}");
    }
    assert_eq!(next["effects"], json!([]));
    assert_eq!(next["events"], json!([]));
}

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../test/adapters/fixtures/plan-v1.json")).unwrap()
}
fn definition(name: &str) -> Value {
    let text = match name {
        "private" => include_str!("../../../adapters/tailscale-private.definition.json"),
        "public" => include_str!("../../../adapters/tailscale-funnel.definition.json"),
        "process" => include_str!("../../../adapters/localhost-run.definition.json"),
        "lan" => include_str!("../../../adapters/lan.definition.json"),
        _ => include_str!("../../../adapters/own-address.definition.json"),
    };
    serde_json::from_str::<Value>(text).unwrap()["definition"].clone()
}
fn begin(a: &Value, host: &Value) -> Value {
    run(
        json!({"command":{"type":"start","sessionId":"plan-fixture","adapterId":a["id"],"consent":true},"adapters":[a],"host":host,"requirements":{"clientReach":if a["audience"]=="public"{"internet"}else{a["audience"].as_str().unwrap()},"httpsRequired":a["audience"]!="lan"}}),
    )
}
fn ack(out: &Value, result: Value, host: &Value) -> Value {
    let e = &out["effects"][0];
    run(
        json!({"state":out["state"],"host":host,"command":{"type":"effect-result","effectId":e["id"],"sessionId":e["sessionId"],"generation":e["generation"],"ok":true,"result":result}}),
    )
}
fn expand(v: &Value, b: &Value) -> Value {
    match v {
        Value::String(s) => {
            if let Some(name) = s.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
                return b[name]["value"].clone();
            }
            let mut text = s.clone();
            for (name, binding) in b.as_object().unwrap() {
                let value = &binding["value"];
                let value = value
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| value.to_string());
                text = text.replace(&format!("{{{name}}}"), &value);
            }
            json!(text)
        }
        Value::Array(a) => Value::Array(a.iter().map(|v| expand(v, b)).collect()),
        Value::Object(o) => {
            Value::Object(o.iter().map(|(k, v)| (k.clone(), expand(v, b))).collect())
        }
        _ => v.clone(),
    }
}
fn response(out: &Value, a: &Value, host: &Value, baseline: &Value) -> Value {
    let e = &out["effects"][0];
    let f = fixture();
    let receipt = json!({"handleRef":"fixture-resource","continuityRef":"fixture-continuity","sessionId":"plan-fixture","observedAtMs":host["nowMs"],"expiresAtMs":100000,"continuous":true});
    if e["kind"] == "persist" {
        return json!({"durable":true});
    }
    if e["stage"] == "probe" {
        return json!({"probeReceipt":{"nonceRef":host["probe"]["nonceRef"],"verifierRef":host["probe"]["verifierRef"],"origin":e["url"],"vantage":e["vantage"],"observedAtMs":host["nowMs"],"expiresAtMs":100000,"tls":true,"instanceMatched":true,"sse":true,"streamableHttp":true,"oauthDcr":true,"remote":true}});
    }
    if e["stage"] == "before" || e["stage"] == "after" {
        let mut raw = if e["stepId"] == "status"
            || e["stepId"] == "identity"
            || e["stepId"] == "permission"
        {
            f["rawStatus"].clone()
        } else {
            baseline.clone()
        };
        if e["stepId"] != "config"
            && e["stepId"] != "status"
            && e["stepId"] != "identity"
            && e["stepId"] != "permission"
            && !(e["recipeRef"].as_str().unwrap_or("").starts_with("remove/")
                && e["stage"] == "after")
        {
            if let Some(port) = e["bindings"]["port"]["value"].as_u64() {
                let port = port.to_string();
                let host = e["bindings"]["dnsName"]["value"].as_str().unwrap();
                let placement = f["modes"][a["id"].as_str().unwrap()]["configPlacement"].as_str();
                let view = if placement == Some("foreground") {
                    raw["Foreground"]["owned-fixture"] =
                        json!({"TCP":{},"Web":{},"AllowFunnel":{}});
                    &mut raw["Foreground"]["owned-fixture"]
                } else {
                    &mut raw
                };
                view["TCP"][&port] = json!({"HTTPS":true});
                view["Web"][format!("{host}:{port}")] =
                    json!({"Handlers":{"/":{"Proxy":e["bindings"]["loopbackTarget"]["value"]}}});
                if a["audience"] == "public" {
                    view["AllowFunnel"][format!("{host}:{port}")] = json!(true);
                }
            }
        }
        let mut result = json!({"stdout":raw.to_string(),"exitCode":0,"observation":{"sessionId":"plan-fixture","authorityRef":"observer","observedAtMs":host["nowMs"],"expiresAtMs":100000}});
        if !out["state"]["resources"].as_array().unwrap().is_empty() {
            result["ownershipReceipt"] = receipt;
        }
        if e["recipeRef"] == "remove/ownership" {
            result.as_object_mut().unwrap().remove("stdout");
            result["details"] = e["ownership"]["details"].clone();
        }
        return result;
    }
    if e["operation"] == "remove" {
        return json!({"exitCode":0,"removed":true,"ownershipReceipt":receipt});
    }
    let mode = &f["modes"][a["id"].as_str().unwrap()];
    json!({"exitCode":0,"stdout":mode["stdout"].as_str().unwrap_or(""),"origin":mode["origin"],"ownership":{"handleRef":"fixture-resource","continuityRef":"fixture-continuity","kind":mode["ownershipKind"],"sessionId":"plan-fixture","generation":e["generation"],"details":expand(&a["recipes"]["create"]["ledger"],&e["bindings"])}})
}
fn until(mut out: Value, a: &Value, host: &Value, baseline: &Value, stop: &str) -> Value {
    for _ in 0..40 {
        if out["effects"].as_array().unwrap().is_empty() || out["effects"][0]["stage"] == stop {
            return out;
        }
        let r = response(&out, a, host, baseline);
        out = ack(&out, r, host);
    }
    panic!("plan did not stop within bound");
}
#[test]
fn normalized_first_five_native_plans_reach_receipt_gate() {
    let f = fixture();
    for name in ["private", "public", "process", "lan", "external"] {
        let a = definition(name);
        let out = until(
            begin(&a, &f["host"]),
            &a,
            &f["host"],
            &f["baselineConfig"],
            "health",
        );
        assert_eq!(
            out["snapshot"]["phase"], "candidate-ready",
            "{name}: {}",
            out["snapshot"]
        );
        assert!(out["snapshot"]["published"].is_null());
    }
}
#[test]
fn failed_and_expired_preflight_emit_no_mutation() {
    let f = fixture();
    let a = definition("private");
    let out = begin(&a, &f["host"]);
    let mut r = response(&out, &a, &f["host"], &f["baselineConfig"]);
    r["stdout"] = json!("{\"BackendState\":\"NeedsLogin\"}");
    let denied = ack(&out, r, &f["host"]);
    assert_eq!(denied["effects"], json!([]));
    let mut r = response(&out, &a, &f["host"], &f["baselineConfig"]);
    r["observation"]["expiresAtMs"] = json!(999);
    assert_eq!(ack(&out, r, &f["host"])["effects"], json!([]));
}
#[test]
fn nondurable_ack_clears_the_pending_intent_without_emitting_execution() {
    let f = fixture();
    let a = definition("private");
    let out = until(
        begin(&a, &f["host"]),
        &a,
        &f["host"],
        &f["baselineConfig"],
        "persist",
    );
    assert_eq!(out["effects"][0]["kind"], "persist");
    let id = out["effects"][0]["id"].as_str().unwrap();
    assert!(out["state"]["pending"].get(id).is_some());
    for result in [json!({}), json!({"durable":false})] {
        let denied = ack(&out, result, &f["host"]);
        assert_eq!(denied["effects"], json!([]));
        assert!(denied["state"]["pending"].get(id).is_none());
        assert_eq!(denied["state"]["resources"], out["state"]["resources"]);
    }
}
#[test]
fn late_result_from_another_generation_leaves_current_preflight_pending() {
    let f = fixture();
    let a = definition("private");
    let out = begin(&a, &f["host"]);
    let effect = &out["effects"][0];
    let id = effect["id"].as_str().unwrap();
    let next_generation = effect["generation"].as_u64().unwrap() + 1;
    let result = response(&out, &a, &f["host"], &f["baselineConfig"]);
    let mismatch = run(json!({
        "state": out["state"], "host": f["host"],
        "command": {"type": "effect-result", "effectId": id,
            "sessionId": effect["sessionId"], "generation": next_generation,
            "ok": true, "result": result}
    }));

    assert_eq!(mismatch["events"][0]["type"], "effect-scope-mismatch");
    assert_eq!(mismatch["effects"], json!([]));
    assert_eq!(mismatch["state"]["pending"][id], out["state"]["pending"][id]);

    let accepted = ack(&out, result.clone(), &f["host"]);
    let current = run(json!({
        "state": mismatch["state"], "host": f["host"],
        "command": {"type": "effect-result", "effectId": id,
            "sessionId": effect["sessionId"], "generation": effect["generation"],
            "ok": true, "result": result}
    }));
    assert_eq!(current, accepted);
}

#[test]
fn repeated_preflight_result_does_not_consume_the_next_effect() {
    let f = fixture();
    let a = definition("private");
    let out = begin(&a, &f["host"]);
    let effect = &out["effects"][0];
    let id = effect["id"].as_str().unwrap();
    let result = response(&out, &a, &f["host"], &f["baselineConfig"]);
    let accepted = ack(&out, result.clone(), &f["host"]);
    assert!(accepted["state"]["pending"].get(id).is_none());
    assert!(!accepted["effects"].as_array().unwrap().is_empty());

    let replayed = run(json!({
        "state": accepted["state"], "host": f["host"],
        "command": {"type": "effect-result", "effectId": id,
            "sessionId": effect["sessionId"], "generation": effect["generation"],
            "ok": true, "result": result}
    }));
    assert_eq!(replayed["events"][0]["type"], "unknown-or-duplicate-effect");
    assert_eq!(replayed["effects"], json!([]));
    assert_eq!(replayed["state"], accepted["state"]);
}

#[test]
fn a_completion_for_a_different_session_leaves_the_fixture_intent_pending() {
    let f = fixture();
    let adapter = definition("private");
    let waiting = begin(&adapter, &f["host"]);
    let issued = &waiting["effects"][0];
    let id = issued["id"].as_str().unwrap();
    let result = response(&waiting, &adapter, &f["host"], &f["baselineConfig"]);
    let rejected = run(json!({
        "state": waiting["state"], "host": f["host"],
        "command": {"type": "effect-result", "effectId": id,
                    "sessionId": "other-fixture-session", "generation": issued["generation"],
                    "ok": true, "result": result}
    }));
    assert_eq!(rejected["events"][0]["type"], "effect-scope-mismatch");
    assert_eq!(rejected["effects"], json!([]));
    assert_eq!(rejected["state"]["pending"][id], waiting["state"]["pending"][id]);
    assert_eq!(rejected["snapshot"]["sessionId"], waiting["snapshot"]["sessionId"]);
}

#[test]
fn durable_ack_cannot_execute_after_preflight_authority_expiry() {
    let f = fixture();
    let a = definition("private");
    let out = until(
        begin(&a, &f["host"]),
        &a,
        &f["host"],
        &f["baselineConfig"],
        "persist",
    );
    assert_eq!(out["effects"][0]["kind"], "persist");
    let mut late = f["host"].clone();
    late["nowMs"] = json!(100001);
    let denied = ack(&out, json!({"durable":true}), &late);
    assert_eq!(denied["effects"], json!([]));
}
#[test]
fn occupied_private_candidates_never_emit_intent() {
    let f = fixture();
    let a = definition("private");
    let mut baseline = f["baselineConfig"].clone();
    baseline["TCP"]["9444"] = json!({"HTTPS":true});
    baseline["TCP"]["9445"] = json!({"HTTPS":true});
    let out = until(begin(&a, &f["host"]), &a, &f["host"], &baseline, "persist");
    assert_eq!(out["effects"], json!([]));
    assert_eq!(out["state"]["resources"], json!([]));
}
#[test]
fn changed_identity_and_unknown_continuity_block_cleanup() {
    let f = fixture();
    let a = definition("private");
    let active = until(
        begin(&a, &f["host"]),
        &a,
        &f["host"],
        &f["baselineConfig"],
        "health",
    );
    let stopped = run(json!({"state":active["state"],"host":f["host"],"command":{"type":"stop"}}));
    assert_eq!(stopped["effects"][0]["recipeRef"], "remove/ownership");
    let mut inspection = response(&stopped, &a, &f["host"], &f["baselineConfig"]);
    inspection["ownershipReceipt"]["continuous"] = json!(false);
    assert_eq!(ack(&stopped, inspection, &f["host"])["effects"], json!([]));

    let inspection = response(&stopped, &a, &f["host"], &f["baselineConfig"]);
    let identity = ack(&stopped, inspection, &f["host"]);
    assert_eq!(
        identity["effects"][0]["recipeRef"],
        "remove/before/identity"
    );
    for pointer in [
        "/Self/ID",
        "/CurrentTailnet/MagicDNSSuffix",
    ] {
        let mut raw = f["rawStatus"].clone();
        *raw.pointer_mut(pointer).unwrap() = json!("changed-identity.example");
        let mut result = response(&identity, &a, &f["host"], &f["baselineConfig"]);
        result["stdout"] = json!(raw.to_string());
        let denied = ack(&identity, result, &f["host"]);
        assert_eq!(denied["effects"], json!([]));
        assert_eq!(denied["snapshot"]["phase"], "cleanup-pending");
        assert!(denied["snapshot"]["published"].is_null());
    }
}

#[test]
fn whole_map_capture_rejects_conflicts_that_omit_captured_leaves() {
    let f = fixture();
    let mut a = definition("private");
    // The existing record capture enforces cardinality before selecting fields.
    // Guard whole maps as well as their HTTPS/proxy leaves.
    a["recipes"]["create"]["after"][0]["captures"]["selectedListener"] =
        json!({"type":"record","pointer":"/Foreground/*/TCP/{port}","fields":{}});
    a["recipes"]["create"]["after"][0]["captures"]["selectedWeb"] =
        json!({"type":"record","pointer":"/Foreground/*/Web/{dnsName}:{port}","fields":{}});
    let readback = until(
        begin(&a, &f["host"]),
        &a,
        &f["host"],
        &f["baselineConfig"],
        "after",
    );
    for conflict in ["tcp", "web", "both"] {
        let mut result = response(&readback, &a, &f["host"], &f["baselineConfig"]);
        let mut raw: Value = serde_json::from_str(result["stdout"].as_str().unwrap()).unwrap();
        let bindings = &readback["effects"][0]["bindings"];
        let port = bindings["port"]["value"].as_u64().unwrap().to_string();
        let name = format!("{}:{port}", bindings["dnsName"]["value"].as_str().unwrap());
        raw["Foreground"]["foreign"] = json!({"TCP":{},"Web":{},"AllowFunnel":{}});
        if conflict != "web" {
            raw["Foreground"]["foreign"]["TCP"][&port] = json!({"TCPForward":"127.0.0.1:65534"});
        }
        if conflict != "tcp" {
            raw["Foreground"]["foreign"]["Web"][&name] =
                json!({"Handlers":{"/foreign":{"Text":"foreign"}}});
        }
        result["stdout"] = json!(raw.to_string());
        let denied = ack(&readback, result, &f["host"]);
        assert_eq!(denied["effects"], json!([]));
        assert_eq!(denied["snapshot"]["phase"], "cleanup-pending");
        assert!(denied["snapshot"]["candidate"].is_null());
        assert!(denied["snapshot"]["published"].is_null());
    }
}
#[test]
fn local_handle_remove_inspects_before_durable_intent() {
    let f = fixture();
    for name in ["process", "lan"] {
        let a = definition(name);
        let active = until(
            begin(&a, &f["host"]),
            &a,
            &f["host"],
            &f["baselineConfig"],
            "health",
        );
        let stop = run(json!({"state":active["state"],"host":f["host"],"command":{"type":"stop"}}));
        assert_eq!(stop["effects"][0]["recipeRef"], "remove/ownership");
        let done = until(stop, &a, &f["host"], &f["baselineConfig"], "health");
        assert_eq!(
            done["snapshot"]["phase"], "stopped",
            "{name} {}",
            done["snapshot"]
        );
    }
}
#[test]
fn health_expiry_and_rotation_withdraw_external_without_mutation() {
    let f = fixture();
    let a = definition("external");
    let ready = until(
        begin(&a, &f["host"]),
        &a,
        &f["host"],
        &f["baselineConfig"],
        "health",
    );
    let approved = run(
        json!({"state":ready["state"],"host":f["host"],"command":{"type":"approve-origin","generation":ready["state"]["generation"],"origin":ready["snapshot"]["candidate"]}}),
    );
    assert!(approved["snapshot"]["published"].is_string());
    let timer = ready["effects"][0].clone();
    let expired = run(
        json!({"state":approved["state"],"host":f["host"],"command":{"type":"effect-result","effectId":timer["id"],"sessionId":timer["sessionId"],"generation":timer["generation"],"ok":true,"result":{"elapsed":true}}}),
    );
    assert!(expired["snapshot"]["published"].is_null());
    let mut host = f["host"].clone();
    host["bindings"]["externalOrigin"]["value"] = json!("https://rotated.example");
    host["probe"]["nonceRef"] = json!("rotated-nonce");
    let rotated =
        run(json!({"state":expired["state"],"host":host,"command":{"type":"update-origin"}}));
    assert_eq!(rotated["effects"][0]["url"], "https://rotated.example");
    assert_eq!(
        rotated["state"]["generation"],
        json!(ready["state"]["generation"].as_u64().unwrap() + 1)
    );
    assert!(rotated["effects"]
        .as_array()
        .unwrap()
        .iter()
        .all(|e| e["operation"] != "create" && e["operation"] != "remove"));
}

#[test]
fn owned_process_route_rotation_uses_allocation_ledger_and_fresh_probe() {
    let f = fixture();
    let a = definition("process");
    let ready = until(
        begin(&a, &f["host"]),
        &a,
        &f["host"],
        &f["baselineConfig"],
        "health",
    );
    let resource = ready["state"]["resources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["ownership"] == "owned" && r["cleanup"] == "active")
        .unwrap();
    let mut host = f["host"].clone();
    host["nowMs"] = json!(1020);
    host["probe"]["nonceRef"] = json!("route-rotation-fresh-nonce");
    let rotated = run(json!({"state":ready["state"],"host":host,"command":{
        "type":"owned-process-origin", "sessionId":"plan-fixture", "adapterId":"localhost-run", "resourceId":resource["id"],
        "allocationGeneration":resource["generation"], "continuityRef":resource["ledger"]["continuityRef"],
        "origin":"https://replacement.lhr.life", "line":"A new address is https://replacement.lhr.life"
    }}));
    assert_eq!(rotated["snapshot"]["published"], Value::Null);
    assert_eq!(rotated["effects"][0]["url"], "https://replacement.lhr.life");
    assert_eq!(
        rotated["events"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["type"] == "route-change")
            .unwrap()["oldOrigin"],
        ready["snapshot"]["candidate"]
    );
    assert_eq!(
        rotated["snapshot"]["lastRouteChange"]["newOrigin"],
        "https://replacement.lhr.life"
    );
    let verified = ack(
        &rotated,
        response(&rotated, &a, &host, &f["baselineConfig"]),
        &host,
    );
    assert_eq!(verified["snapshot"]["phase"], "candidate-ready");
    assert_eq!(
        verified["snapshot"]["candidate"],
        "https://replacement.lhr.life"
    );
    let approved = run(json!({"state":verified["state"],"host":host,"command":{
        "type":"approve-origin", "generation":verified["snapshot"]["generation"],
        "origin":"https://replacement.lhr.life"
    }}));
    assert_eq!(
        approved["snapshot"]["published"],
        "https://replacement.lhr.life"
    );

    let rejected = run(json!({"state":ready["state"],"host":f["host"],"command":{
        "type":"owned-process-origin", "sessionId":"plan-fixture", "adapterId":"localhost-run", "resourceId":"foreign",
        "allocationGeneration":resource["generation"], "continuityRef":resource["ledger"]["continuityRef"],
        "origin":"https://replacement.lhr.life", "line":"A new address is https://replacement.lhr.life"
    }}));
    assert_eq!(
        rejected["snapshot"]["candidate"],
        ready["snapshot"]["candidate"]
    );
    assert!(rejected["effects"].as_array().unwrap().is_empty());

    let duplicate = run(json!({"state":ready["state"],"host":f["host"],"command":{
        "type":"owned-process-origin", "sessionId":"plan-fixture", "adapterId":"localhost-run", "resourceId":resource["id"],
        "allocationGeneration":resource["generation"], "continuityRef":resource["ledger"]["continuityRef"],
        "origin":ready["snapshot"]["candidate"], "line":ready["snapshot"]["candidate"]
    }}));
    assert_eq!(duplicate["effects"], json!([]));
    assert_eq!(
        duplicate["snapshot"]["candidate"],
        ready["snapshot"]["candidate"]
    );

    let multiple = run(json!({"state":ready["state"],"host":f["host"],"command":{
        "type":"owned-process-origin", "sessionId":"plan-fixture", "adapterId":"localhost-run", "resourceId":resource["id"],
        "allocationGeneration":resource["generation"], "continuityRef":resource["ledger"]["continuityRef"],
        "origin":"https://replacement.lhr.life", "line":"https://replacement.lhr.life https://foreign.lhr.life"
    }}));
    assert!(multiple["effects"].as_array().unwrap().is_empty());
    assert_eq!(
        multiple["snapshot"]["candidate"],
        ready["snapshot"]["candidate"]
    );

    let stopped = run(json!({"state":ready["state"],"host":f["host"],"command":{"type":"stop"}}));
    let after_stop = run(json!({"state":stopped["state"],"host":f["host"],"command":{
        "type":"owned-process-origin", "sessionId":"plan-fixture", "adapterId":"localhost-run", "resourceId":resource["id"],
        "allocationGeneration":resource["generation"], "continuityRef":resource["ledger"]["continuityRef"],
        "origin":"https://replacement.lhr.life", "line":"https://replacement.lhr.life"
    }}));
    assert!(after_stop["effects"].as_array().unwrap().is_empty());
    assert_eq!(after_stop["snapshot"]["published"], Value::Null);
}
#[test]
fn immutable_owned_origin_is_withdrawn_on_change_and_cannot_recover() {
    let f = fixture();
    let mut a = definition("process");
    a["originPolicy"] = json!("immutable");
    a["admission"]["requiredFeatures"]
        .as_array_mut()
        .unwrap()
        .push(json!("immutable-origin"));
    let mut host = f["host"].clone();
    host["features"]
        .as_array_mut()
        .unwrap()
        .push(json!("immutable-origin"));
    let ready = until(begin(&a, &host), &a, &host, &f["baselineConfig"], "health");
    let resource = ready["state"]["resources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["ownership"] == "owned" && r["cleanup"] == "active")
        .unwrap();
    let changed = run(json!({"state":ready["state"],"host":host,"command":{
        "type":"owned-process-origin", "sessionId":"plan-fixture", "adapterId":"localhost-run", "resourceId":resource["id"],
        "allocationGeneration":resource["generation"], "continuityRef":resource["ledger"]["continuityRef"],
        "origin":"https://replacement.lhr.life", "line":"https://replacement.lhr.life"
    }}));
    assert_eq!(changed["snapshot"]["published"], Value::Null);
    assert_eq!(changed["snapshot"]["candidate"], Value::Null);
    assert!(changed["effects"].as_array().unwrap().is_empty());
    let health = run(json!({"state":changed["state"],"host":host,"command":{"type":"health"}}));
    assert_eq!(health["snapshot"]["published"], Value::Null);
    assert!(health["effects"].as_array().unwrap().is_empty());
}
#[test]
fn malformed_json_origin_declarations_fail_before_create() {
    let f = fixture();
    let mut host = f["host"].clone();
    host["features"]
        .as_array_mut()
        .unwrap()
        .push(json!("json-event-origin"));
    for event in [
        json!({"eventPointer":"","eventValue":"tunnel","originPointer":"/url"}),
        json!({"eventPointer":"/event","eventValue":"","originPointer":"/url"}),
        json!({"eventPointer":"/event","eventValue":"tunnel","originPointer":"url"}),
    ] {
        let mut a = definition("process");
        a["admission"]["requiredFeatures"]
            .as_array_mut()
            .unwrap()
            .push(json!("json-event-origin"));
        a["recipes"]["create"]["parser"]["jsonEvent"] = event;
        let output = begin(&a, &host);
        assert!(output["effects"].as_array().unwrap().is_empty());
        assert_ne!(output["snapshot"]["phase"], "candidate-ready");
    }
}
#[test]
fn late_allocation_is_tracked_and_never_published() {
    let f = fixture();
    let a = definition("private");
    let create = until(
        begin(&a, &f["host"]),
        &a,
        &f["host"],
        &f["baselineConfig"],
        "execute",
    );
    let stopped = run(json!({"state":create["state"],"host":f["host"],"command":{"type":"stop"}}));
    let e = &create["effects"][0];
    let late = run(
        json!({"state":stopped["state"],"host":f["host"],"command":{"type":"effect-result","effectId":e["id"],"sessionId":e["sessionId"],"generation":e["generation"],"ok":true,"result":response(&create,&a,&f["host"],&f["baselineConfig"])}}),
    );
    assert_eq!(late["state"]["resources"][0]["cleanup"], "pending");
    assert!(late["snapshot"]["published"].is_null());
    assert!(late["effects"]
        .as_array()
        .unwrap()
        .iter()
        .all(|e| e["operation"] != "create"));
}
#[test]
fn known_mismatched_allocation_remains_explicit_owned_debt() {
    let f = fixture();
    let a = definition("private");
    let create = until(
        begin(&a, &f["host"]),
        &a,
        &f["host"],
        &f["baselineConfig"],
        "execute",
    );
    let mut r = response(&create, &a, &f["host"], &f["baselineConfig"]);
    r["ownership"]["details"]["proxy"] = json!("http://127.0.0.1:7000");
    let out = ack(&create, r, &f["host"]);
    assert_eq!(out["state"]["resources"][0]["id"], "fixture-resource");
    assert_eq!(out["state"]["resources"][0]["cleanup"], "pending");
    assert!(out["snapshot"]["published"].is_null());
}
#[test]
fn malformed_intermediate_listener_map_cannot_hide_occupied_ports() {
    let f = fixture();
    let a = definition("private");
    let mut baseline = f["baselineConfig"].clone();
    baseline["Foreground"] = json!("unknown-schema");
    let out = until(begin(&a, &f["host"]), &a, &f["host"], &baseline, "persist");
    assert_eq!(out["effects"], json!([]));
    assert_eq!(out["state"]["resources"], json!([]));
}
#[test]
fn pointer_binding_escapes_root_mount_in_raw_assertion() {
    let f = fixture();
    let mut a = definition("process");
    a["bindings"]["mount"] = json!({"type":"mount","value":"/"});
    a["recipes"]["create"]["before"] = json!([{"id":"check","recipe":{"kind":"spawn","program":"fixture-read","args":[],"parser":{"kind":"json-document","predicate":{"op":"exists","pointer":""}}},"assert":{"op":"equals","pointer":"/Handlers/{mount}/value","value":true}}]);
    let initial = begin(&a, &f["host"]);
    let result = json!({"stdout":"{\"Handlers\":{\"/\":{\"value\":true}}}","observation":{"sessionId":"plan-fixture","authorityRef":"fixture-read","observedAtMs":1000,"expiresAtMs":100000}});
    let out = ack(&initial, result, &f["host"]);
    assert_eq!(out["effects"][0]["kind"], "persist");
}
#[test]
fn malformed_json_returns_only_the_protocol_error() {
    let response: Value = serde_json::from_str(&gozar_core::step("{")).unwrap();
    assert_eq!(
        response,
        json!({"error": {"code": "invalid-input", "message": "invalid input JSON or protocol shape"}})
    );
}

#[test]
fn missing_command_returns_only_the_protocol_error() {
    let response: Value = serde_json::from_str(&gozar_core::step("{}")).unwrap();
    assert_eq!(
        response,
        json!({"error": {"code": "invalid-input", "message": "invalid input JSON or protocol shape"}})
    );
}

#[test]
fn repeat_recommendation_reports_the_unknown_reach_notice_only_once() {
    let first = run(json!({"command": {"type": "recommend"}, "adapters": []}));
    let second = run(json!({"state": first["state"], "command": {"type": "recommend"}}));
    let notice = json!(["Client reach unknown; public HTTPS first, client validation still required"]);
    assert_eq!(first["snapshot"]["limitations"], notice);
    assert_eq!(second["snapshot"]["limitations"], notice);
    assert_eq!(second["effects"], json!([]));
}

#[test]
fn a_declared_reach_does_not_show_the_unknown_reach_notice() {
    let out = run(json!({
        "command": {"type": "recommend"},
        "adapters": [],
        "requirements": {"clientReach": "this-device"}
    }));
    assert_eq!(out["snapshot"]["limitations"], json!([]));
    assert_eq!(out["effects"], json!([]));
}

#[test]
fn recommendation_recomputes_choices_when_requirements_change_before_start() {
    let first = run(json!({
        "command": {"type": "recommend"},
        "requirements": {"clientReach": "this-device"},
        "adapters": [
            {"id": "local-fixture", "audience": "local", "ownership": "external-owned"},
            {"id": "public-fixture", "audience": "public", "ownership": "external-owned"}
        ]
    }));
    assert_eq!(first["action"]["choices"], json!(["local-fixture", "public-fixture"]));

    let second = run(json!({
        "state": first["state"],
        "command": {"type": "recommend"},
        "requirements": {"clientReach": "internet"}
    }));
    assert_eq!(second["action"]["choices"], json!(["public-fixture"]));
    assert_eq!(second["snapshot"]["plans"].as_array().unwrap().len(), 1);
    assert_eq!(second["snapshot"]["plans"][0]["adapterId"], "public-fixture");
    assert_eq!(second["effects"], json!([]));
}

#[test]
fn recommendation_deduplicates_shared_adapter_limitations_in_first_seen_order() {
    let out = run(json!({
        "command": {"type": "recommend"},
        "requirements": {"clientReach": "internet"},
        "adapters": [
            {"id": "first-fixture", "audience": "public", "ownership": "external-owned",
             "unknowns": ["first adapter detail", "shared detail"]},
            {"id": "second-fixture", "audience": "public", "ownership": "external-owned",
             "unknowns": ["shared detail", "second adapter detail"]}
        ]
    }));
    assert_eq!(
        out["snapshot"]["limitations"],
        json!(["first adapter detail", "shared detail", "second adapter detail"])
    );
    assert_eq!(out["effects"], json!([]));
}

#[test]
fn public_route_remains_candidate_for_private_clients_and_observations_rank_it_honestly() {
    let f = fixture();
    let public = definition("external");
    for reach in ["tailnet", "lan", "this-device"] {
        let out = run(
            json!({"command":{"type":"recommend"},"adapters":[public],"requirements":{"clientReach":reach}}),
        );
        assert_eq!(out["snapshot"]["recommendations"], json!(["own-address"]));
        assert_eq!(
            out["snapshot"]["plans"][0]["eligibility"],
            "needs-validation"
        );
    }
    let mut out = run(
        json!({"command":{"type":"status"},"adapters":[definition("process"),definition("external")]}),
    );
    out["state"]["observations"] = json!({"localhost-run":"absent","own-address":"present"});
    let ranked = run(json!({"state":out["state"],"command":{"type":"recommend"}}));
    assert_eq!(ranked["snapshot"]["recommendations"][0], "own-address");
    assert_eq!(ranked["snapshot"]["plans"][1]["observation"], "absent");
    assert!(!ranked["snapshot"]["plans"][1]["preconditionActions"]
        .as_array()
        .unwrap()
        .is_empty());
    let _ = f;
}
fn public_relay_attempt(allow: bool, ip: &str, patch: Value) -> Value {
    let f = fixture();
    let a = definition("external");
    let mut host = f["host"].clone();
    host["probe"]["allowPublicRelay"] = json!(allow);
    let probe = begin(&a, &host);
    let mut r = response(&probe, &a, &host, &f["baselineConfig"]);
    let receipt = r["probeReceipt"].as_object_mut().unwrap();
    receipt.insert("remote".into(), json!(false));
    receipt.insert("networkPath".into(), json!("public-relay"));
    receipt.insert("publicDns".into(), json!(true));
    receipt.insert("resolvedIp".into(), json!(ip));
    for (key, value) in patch.as_object().unwrap() {
        receipt.insert(key.clone(), value.clone());
    }
    ack(&probe, r, &host)
}
#[test]
fn public_relay_accepts_only_explicitly_authorized_public_dns_path() {
    for ip in ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"] {
        let out = public_relay_attempt(true, ip, json!({}));
        assert_eq!(
            out["snapshot"]["phase"], "candidate-ready",
            "{ip}: {}",
            out["snapshot"]
        );
        assert!(out["snapshot"]["published"].is_null());
    }
    let out = public_relay_attempt(false, "1.1.1.1", json!({}));
    assert_eq!(out["snapshot"]["phase"], "degraded");
    for patch in [
        json!({"publicDns":false}),
        json!({"networkPath":"local"}),
        json!({"vantage":"lan"}),
        json!({"verifierRef":"wrong"}),
        json!({"nonceRef":"wrong"}),
        json!({"origin":"https://wrong.example"}),
        json!({"instanceMatched":false}),
        json!({"tls":false}),
    ] {
        assert_eq!(
            public_relay_attempt(true, "1.1.1.1", patch.clone())["snapshot"]["phase"],
            "degraded",
            "{patch}"
        );
    }
}
#[test]
fn public_relay_rejects_private_cgnat_and_other_nonpublic_addresses() {
    for ip in [
        "127.0.0.1",
        "10.1.2.3",
        "172.16.0.1",
        "192.168.1.1",
        "169.254.1.1",
        "100.64.0.1",
        "100.127.255.254",
        "0.0.0.0",
        "192.0.2.1",
        "198.18.0.1",
        "198.51.100.1",
        "203.0.113.1",
        "224.0.0.1",
        "255.255.255.255",
        "::1",
        "::",
        "fe80::1",
        "fc00::1",
        "ff02::1",
        "::ffff:8.8.8.8",
        "2001:db8::1",
        "2002:0a00:0001::1",
        "3fff::1",
        "not-an-ip",
    ] {
        assert_eq!(
            public_relay_attempt(true, ip, json!({}))["snapshot"]["phase"],
            "degraded",
            "{ip}"
        );
    }
}
#[test]
fn public_relay_permission_is_bound_to_issued_probe_and_never_satisfies_private_vantage() {
    let f = fixture();
    let a = definition("external");
    let probe = begin(&a, &f["host"]);
    let mut host = f["host"].clone();
    host["probe"]["allowPublicRelay"] = json!(true);
    let mut r = response(&probe, &a, &host, &f["baselineConfig"]);
    r["probeReceipt"]["remote"] = json!(false);
    r["probeReceipt"]["networkPath"] = json!("public-relay");
    r["probeReceipt"]["publicDns"] = json!(true);
    r["probeReceipt"]["resolvedIp"] = json!("1.1.1.1");
    assert_eq!(ack(&probe, r, &host)["snapshot"]["phase"], "degraded");
    for mode in ["private", "lan"] {
        let a = definition(mode);
        let mut host = f["host"].clone();
        host["probe"]["allowPublicRelay"] = json!(true);
        let probe = until(begin(&a, &host), &a, &host, &f["baselineConfig"], "probe");
        let mut r = response(&probe, &a, &host, &f["baselineConfig"]);
        r["probeReceipt"]["remote"] = json!(false);
        r["probeReceipt"]["networkPath"] = json!("public-relay");
        r["probeReceipt"]["publicDns"] = json!(true);
        r["probeReceipt"]["resolvedIp"] = json!("1.1.1.1");
        assert_eq!(
            ack(&probe, r, &host)["snapshot"]["phase"],
            "degraded",
            "{mode}"
        );
    }
}

fn absent_cleanup_fixture() -> (Value, Value) {
    let f = fixture();
    let a = definition("public");
    let ready = until(
        begin(&a, &f["host"]),
        &a,
        &f["host"],
        &f["baselineConfig"],
        "health",
    );
    let stopped = run(json!({"state":ready["state"],"host":f["host"],"command":{"type":"stop"}}));
    let mut host = f["host"].clone();
    let resource = &stopped["state"]["resources"][0];
    host["cleanupAbsent"] = json!({"fixture-resource":{"sessionId":"plan-fixture","handleRef":resource["ledger"]["handleRef"],"continuityRef":resource["ledger"]["continuityRef"],"processGone":true,"providerAbsent":true,"observedAtMs":host["nowMs"],"expiresAtMs":100000}});
    (stopped, host)
}
#[test]
fn stopped_absent_process_retires_only_proven_allocation_and_can_restart() {
    let (stopped, host) = absent_cleanup_fixture();
    assert_eq!(stopped["snapshot"]["phase"], "cleanup-pending");
    let cleared = run(
        json!({"state":stopped["state"],"host":host,"command":{"type":"reconcile-absent","resourceId":"fixture-resource"}}),
    );
    assert_eq!(cleared["snapshot"]["phase"], "stopped");
    assert_eq!(cleared["state"]["resources"][0]["cleanup"], "removed");
    assert!(cleared["effects"].as_array().unwrap().is_empty());
    assert!(cleared["state"]["pending"]
        .as_object()
        .unwrap()
        .values()
        .all(|pending| pending["effect"]["operation"] == "health"));
    assert!(cleared["state"].get("execution").is_none());
    let restarted = run(
        json!({"state":cleared["state"],"host":host,"command":{"type":"start","adapterId":"tailscale-funnel","consent":true}}),
    );
    assert!(restarted["effects"][0]["recipeRef"]
        .as_str()
        .unwrap()
        .starts_with("create/"));
}
#[test]
fn absent_process_cleanup_rejects_unproven_scope_and_live_or_unknown_resources() {
    let (stopped, host) = absent_cleanup_fixture();
    for patch in [
        json!({"sessionId":"other"}),
        json!({"handleRef":"other"}),
        json!({"continuityRef":"other"}),
        json!({"processGone":false}),
        json!({"providerAbsent":false}),
        json!({"observedAtMs":100001}),
        json!({"expiresAtMs":0}),
        json!({"unknown":true}),
    ] {
        let mut h = host.clone();
        h["cleanupAbsent"]["fixture-resource"]
            .as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        let denied = run(
            json!({"state":stopped["state"],"host":h,"command":{"type":"reconcile-absent","resourceId":"fixture-resource"}}),
        );
        assert_eq!(denied["state"]["resources"], stopped["state"]["resources"]);
        assert_eq!(denied["state"]["pending"], stopped["state"]["pending"]);
        assert!(denied["effects"].as_array().unwrap().is_empty());
    }
    for (key, value) in [("stopRequested", json!(false)), ("resources", json!([]))] {
        let mut state = stopped["state"].clone();
        state[key] = value;
        let denied = run(
            json!({"state":state,"host":host,"command":{"type":"reconcile-absent","resourceId":"fixture-resource"}}),
        );
        assert_eq!(denied["state"]["resources"], state["resources"]);
    }
    let mut state = stopped["state"].clone();
    state["resources"][0]["ledger"]["kind"] = json!("route");
    let denied = run(
        json!({"state":state,"host":host,"command":{"type":"reconcile-absent","resourceId":"fixture-resource"}}),
    );
    assert_eq!(denied["state"]["resources"][0]["cleanup"], "pending");
}
#[test]
fn absent_cleanup_preserves_uncertain_creates_and_other_resource_debt() {
    let (mut stopped, host) = absent_cleanup_fixture();
    let pending = stopped["state"]["pending"]
        .as_object()
        .unwrap()
        .values()
        .next()
        .unwrap()
        .clone();
    let mut uncertain = pending.clone();
    uncertain["effect"]["operation"] = json!("create");
    stopped["state"]["pending"]["uncertain-create"] = uncertain;
    let mut other = stopped["state"]["resources"][0].clone();
    other["id"] = json!("other-resource");
    stopped["state"]["resources"]
        .as_array_mut()
        .unwrap()
        .push(other);
    let cleared = run(
        json!({"state":stopped["state"],"host":host,"command":{"type":"reconcile-absent","resourceId":"fixture-resource"}}),
    );
    assert_eq!(cleared["state"]["resources"][0]["cleanup"], "removed");
    assert_eq!(cleared["state"]["resources"][1]["cleanup"], "pending");
    assert_eq!(
        cleared["state"]["pending"]["uncertain-create"],
        stopped["state"]["pending"]["uncertain-create"]
    );
    assert_eq!(cleared["snapshot"]["phase"], "stopping");
    assert!(cleared["effects"].as_array().unwrap().is_empty());
}

fn nonce_budget_host(now: u64, nonce: &str) -> Value {
    let mut host = fixture()["host"].clone();
    host["nowMs"] = json!(now);
    host["probe"]["nonceRef"] = json!(nonce);
    host["probe"]["expiresAtMs"] = json!(now + 900_000);
    host["probe"]["allowPublicRelay"] = json!(true);
    host
}
fn nonce_budget_receipt(probe: &Value, host: &Value) -> Value {
    json!({"probeReceipt":{
        "nonceRef":host["probe"]["nonceRef"], "verifierRef":host["probe"]["verifierRef"],
        "origin":probe["effects"][0]["url"], "vantage":"public",
        "observedAtMs":host["nowMs"], "expiresAtMs":host["nowMs"].as_u64().unwrap()+30_000,
        "tls":true,"instanceMatched":true,"sse":true,"streamableHttp":true,"oauthDcr":true,
        "remote":false,"networkPath":"public-relay","publicDns":true,"resolvedIp":"1.1.1.1"
    }})
}
#[test]
fn finish_probe_preserves_valid_candidate_and_earliest_expiry_timer() {
    let a = definition("external");
    let now = 1000;
    let host = nonce_budget_host(now, "finish-probe-positive");
    let initial = begin(&a, &host);
    let challenge_deadline = initial["effects"][0]["probe"]["expiresAtMs"]
        .as_u64()
        .unwrap();
    for receipt_deadline in [now + 1, challenge_deadline + 1] {
        let mut result = nonce_budget_receipt(&initial, &host);
        result["probeReceipt"]["expiresAtMs"] = json!(receipt_deadline);
        let ready = ack(&initial, result, &host);
        let expires = receipt_deadline.min(challenge_deadline);
        assert_eq!(ready["snapshot"]["phase"], "candidate-ready", "{ready}");
        assert!(ready["snapshot"]["published"].is_null());
        assert_eq!(ready["effects"].as_array().unwrap().len(), 1, "{ready}");
        assert_eq!(ready["effects"][0]["kind"], "timer");
        assert_eq!(ready["effects"][0]["expiresAtMs"], json!(expires));
        assert_eq!(ready["effects"][0]["delayMs"], json!(expires - now));
    }
}
fn nonce_budget_publish(probe: &Value, host: &Value) -> (Value, Value) {
    assert_eq!(probe["effects"][0]["kind"], "http-probe", "{probe}");
    let ready = ack(probe, nonce_budget_receipt(probe, host), host);
    assert_eq!(ready["snapshot"]["phase"], "candidate-ready", "{ready}");
    let timer = ready["effects"][0].clone();
    let published = run(json!({"state":ready["state"],"host":host,"command":{
        "type":"approve-origin","generation":ready["state"]["generation"],
        "origin":ready["snapshot"]["candidate"]
    }}));
    assert_eq!(
        published["snapshot"]["phase"], "published-ready",
        "{published}"
    );
    assert!(published["snapshot"]["published"].is_string());
    (published, timer)
}
fn nonce_budget_retire_timer(state: &Value, timer: &Value, host: &Value) -> Value {
    run(json!({"state":state,"host":host,"command":{
        "type":"effect-result","effectId":timer["id"],"sessionId":timer["sessionId"],
        "generation":timer["generation"],"ok":true,"result":{"elapsed":true}
    }}))
}
#[test]
fn health_nonce_budget_publishes_for_eighty_minutes() {
    let a = definition("external");
    let host = nonce_budget_host(1000, "initial");
    let initial = begin(&a, &host);
    let (mut out, mut timer) = nonce_budget_publish(&initial, &host);
    for refresh in 1..=160_u64 {
        let host = nonce_budget_host(1000 + refresh * 30_000, &format!("refresh-{refresh}"));
        let probe = run(json!({"state":out["state"],"host":host,"command":{"type":"health"}}));
        assert_eq!(
            probe["effects"][0]["kind"], "http-probe",
            "refresh {refresh}: {probe}"
        );
        // Deliver the superseded timer, as a real host does when cancelling it.
        let retired = nonce_budget_retire_timer(&probe["state"], &timer, &host);
        let mut pending = probe.clone();
        pending["state"] = retired["state"].clone();
        (out, timer) = nonce_budget_publish(&pending, &host);
        let nonces = out["state"]["usedNonces"].as_array().unwrap();
        assert!(nonces.len() <= 128, "refresh {refresh}: {nonces:?}");
        if let Some(expiries) = out["state"]["usedNonceExpiries"].as_object() {
            assert!(nonces.len() <= 30, "refresh {refresh}: {nonces:?}");
            assert_eq!(expiries.len(), nonces.len());
            for nonce in nonces {
                assert!(
                    expiries[nonce.as_str().unwrap()].as_u64().unwrap()
                        > host["nowMs"].as_u64().unwrap()
                );
            }
        }
    }
    assert_eq!(
        out["state"]["usedNonceExpiries"].as_object().unwrap().len(),
        30
    );
}
#[test]
fn nonce_retirement_uses_original_authorization_not_new_deadline_or_receipt_expiry() {
    let a = definition("external");
    let host = nonce_budget_host(1000, "original");
    let initial = begin(&a, &host);
    let (out, _) = nonce_budget_publish(&initial, &host);
    // Receipt expired at 31000, but this nonce remains reserved until 901000.
    for deadline in [31_002_u64, 1_801_000] {
        let mut changed = nonce_budget_host(31_001, "original");
        changed["probe"]["expiresAtMs"] = json!(deadline);
        let denied = run(json!({"state":out["state"],"host":changed,"command":{"type":"health"}}));
        assert_eq!(denied["effects"], json!([]));
        assert!(denied["snapshot"]["published"].is_null());
        assert_eq!(denied["state"]["usedNonceExpiries"]["original"], 901_000);
        assert!(denied["state"]["limitations"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v.as_str().unwrap().contains("already used")));
    }
    let mut expired = nonce_budget_host(901_000, "original");
    expired["probe"]["expiresAtMs"] = json!(901_000);
    let denied = run(json!({"state":out["state"],"host":expired,"command":{"type":"health"}}));
    assert_eq!(denied["effects"], json!([]));
    let fresh = nonce_budget_host(901_000, "fresh");
    let probe = run(json!({"state":out["state"],"host":fresh,"command":{"type":"health"}}));
    let (renewed, _) = nonce_budget_publish(&probe, &fresh);
    assert_eq!(renewed["state"]["usedNonces"], json!(["fresh"]));
    assert_eq!(
        renewed["state"]["usedNonceExpiries"]
            .as_object()
            .unwrap()
            .len(),
        1
    );
}
#[test]
fn nonce_budget_rejects_replayed_receipts_and_wrong_generation() {
    let a = definition("external");
    let host = nonce_budget_host(1000, "first");
    let initial = begin(&a, &host);
    let old_receipt = nonce_budget_receipt(&initial, &host);
    let (out, _) = nonce_budget_publish(&initial, &host);
    let fresh = nonce_budget_host(1001, "second");
    let probe = run(json!({"state":out["state"],"host":fresh,"command":{"type":"health"}}));
    assert_eq!(
        ack(&probe, old_receipt.clone(), &fresh)["snapshot"]["phase"],
        "degraded"
    );
    let e = &probe["effects"][0];
    let wrong = run(json!({"state":probe["state"],"host":fresh,"command":{
        "type":"effect-result","effectId":e["id"],"sessionId":e["sessionId"],
        "generation":initial["effects"][0]["generation"],"ok":true,
        "result":nonce_budget_receipt(&probe, &fresh)
    }}));
    assert!(wrong["snapshot"]["published"].is_null());
    assert!(wrong["state"]["pending"]
        .get(e["id"].as_str().unwrap())
        .is_some());
    let (published, _) = nonce_budget_publish(&probe, &fresh);
    let duplicate = run(json!({"state":published["state"],"host":fresh,"command":{
        "type":"effect-result","effectId":initial["effects"][0]["id"],
        "sessionId":initial["effects"][0]["sessionId"],
        "generation":initial["effects"][0]["generation"],"ok":true,"result":old_receipt
    }}));
    assert_eq!(duplicate["state"], published["state"]);
    // After retirement, an old receipt is expired even if its nonce is reissued.
    let later = nonce_budget_host(901_000, "first");
    let probe = run(json!({"state":out["state"],"host":later,"command":{"type":"health"}}));
    assert_eq!(probe["effects"][0]["kind"], "http-probe");
    assert_eq!(
        ack(&probe, nonce_budget_receipt(&initial, &host), &later)["snapshot"]["phase"],
        "degraded"
    );
}
#[test]
fn nonce_budget_keeps_128_live_and_legacy_entries_fail_closed() {
    let a = definition("external");
    let host = nonce_budget_host(1000, "initial");
    let (mut out, _) = nonce_budget_publish(&begin(&a, &host), &host);
    for i in 1..128 {
        let next = nonce_budget_host(1000, &format!("live-{i}"));
        let probe = run(json!({"state":out["state"],"host":next,"command":{"type":"health"}}));
        (out, _) = nonce_budget_publish(&probe, &next);
    }
    let extra = nonce_budget_host(1000, "extra");
    let denied = run(json!({"state":out["state"],"host":extra,"command":{"type":"health"}}));
    assert_eq!(denied["effects"], json!([]));
    assert!(denied["snapshot"]["published"].is_null());
    assert_eq!(denied["state"]["usedNonces"].as_array().unwrap().len(), 128);
    assert_eq!(
        denied["state"]["usedNonceExpiries"]
            .as_object()
            .unwrap()
            .len(),
        128
    );
    let later = nonce_budget_host(901_000, "after-expiry");
    let probe = run(json!({"state":out["state"],"host":later,"command":{"type":"health"}}));
    let (renewed, _) = nonce_budget_publish(&probe, &later);
    assert_eq!(renewed["state"]["usedNonces"], json!(["after-expiry"]));
    let mut legacy = out["state"].clone();
    legacy.as_object_mut().unwrap().remove("usedNonceExpiries");
    let denied = run(json!({"state":legacy,"host":later,"command":{"type":"health"}}));
    assert_eq!(denied["effects"], json!([]));
    assert_eq!(denied["state"]["usedNonces"].as_array().unwrap().len(), 128);
    assert!(denied["snapshot"]["published"].is_null());
}

#[test]
fn retired_nonce_rejects_old_receipt_even_when_receipt_claims_later_expiry() {
    let a = definition("external");
    let host = nonce_budget_host(1000, "reused");
    let initial = begin(&a, &host);
    let mut old_receipt = nonce_budget_receipt(&initial, &host);
    old_receipt["probeReceipt"]["expiresAtMs"] = json!(2_000_000);
    let ready = ack(&initial, old_receipt.clone(), &host);
    assert_eq!(ready["snapshot"]["phase"], "candidate-ready");
    assert_eq!(ready["state"]["healthExpiry"], 901_000);
    let mut later = nonce_budget_host(901_000, "reused");
    // A caller cannot backdate the core-owned issuance fence.
    later["probe"]["issuedAtMs"] = json!(0);
    let probe = run(json!({"state":ready["state"],"host":later,"command":{"type":"health"}}));
    assert_eq!(probe["effects"][0]["kind"], "http-probe");
    assert_eq!(probe["effects"][0]["probe"]["issuedAtMs"], 901_000);
    let denied = ack(&probe, old_receipt, &later);
    assert_eq!(denied["snapshot"]["phase"], "degraded");
    assert!(denied["snapshot"]["published"].is_null());
    // A receipt observed at this issuance time still succeeds.
    let (published, _) = nonce_budget_publish(&probe, &later);
    assert!(published["snapshot"]["published"].is_string());
}

#[test]
fn public_relay_health_stays_publishable_for_eighty_minutes_past_nonce_budget() {
    let f = fixture();
    let a = definition("process");
    let mut host = f["host"].clone();
    let mut out = until(begin(&a, &host), &a, &host, &f["baselineConfig"], "health");
    out = run(
        json!({"state":out["state"],"host":host,"command":{"type":"approve-origin","generation":out["state"]["generation"],"origin":out["snapshot"]["candidate"]}}),
    );
    let original = out["snapshot"]["published"].clone();
    assert!(original.is_string());
    for refresh in 1..=160 {
        let now = 1000 + refresh * 30_000;
        host["nowMs"] = json!(now);
        host["probe"]["nonceRef"] = json!(format!("health-proof-{refresh}"));
        host["probe"]["expiresAtMs"] = json!(now + 30_000);
        out = run(json!({"state":out["state"],"host":host,"command":{"type":"health"}}));
        assert_eq!(
            out["effects"][0]["kind"], "http-probe",
            "refresh {refresh}: {out}"
        );
        let receipt = json!({"nonceRef":host["probe"]["nonceRef"],"verifierRef":host["probe"]["verifierRef"],"origin":original,"vantage":"public","observedAtMs":now,"expiresAtMs":now+30_000,"tls":true,"instanceMatched":true,"sse":true,"streamableHttp":true,"oauthDcr":true,"remote":true});
        out = ack(&out, json!({"probeReceipt":receipt}), &host);
        out = run(
            json!({"state":out["state"],"host":host,"command":{"type":"approve-origin","generation":out["state"]["generation"],"origin":original}}),
        );
        assert_eq!(
            out["snapshot"]["published"], original,
            "refresh {refresh}: {out}"
        );
    }
}

#[test]
fn status_roundtrip_keeps_the_initial_session_label_and_snapshot() {
    let initial = run(json!({"command":{"type":"status","sessionId":"test-status"}}));
    let again = run(json!({"state":initial["state"],"command":{"type":"status"}}));

    assert_eq!(initial["snapshot"]["sessionId"], "test-status");
    assert_eq!(again["state"], initial["state"]);
    assert_eq!(again["snapshot"], initial["snapshot"]);
    assert_eq!(again["events"], json!([]));
    assert_eq!(again["effects"], json!([]));
}

#[test]
fn stopping_an_empty_session_is_idempotent() {
    let initial = run(json!({"command":{"type":"status","sessionId":"test-stop"}}));
    let stopped = run(json!({"state":initial["state"],"command":{"type":"stop"}}));
    let repeated = run(json!({"state":stopped["state"],"command":{"type":"stop"}}));

    assert_eq!(stopped["snapshot"]["phase"], "stopped");
    assert_eq!(
        stopped["snapshot"]["generation"].as_u64(),
        initial["snapshot"]["generation"].as_u64().map(|value| value + 1)
    );
    assert_eq!(stopped["events"][0]["type"], "endpoint-withdrawn");
    assert_eq!(stopped["effects"], json!([]));
    assert_eq!(repeated["snapshot"], stopped["snapshot"]);
    assert_eq!(repeated["events"], json!([]));
    assert_eq!(repeated["effects"], json!([]));
}


fn run_native_jsonl(input: &[u8]) -> std::process::Output {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let mut child = Command::new(env!("CARGO_BIN_EXE_gozar-core-json"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start native JSONL transport");
    child
        .stdin
        .take()
        .expect("open child stdin")
        .write_all(input)
        .expect("write JSONL fixture");
    child.wait_with_output().expect("collect native JSONL output")
}

#[test]
fn native_jsonl_recovers_after_a_malformed_line() {
    let out = run_native_jsonl(
        b"{\n{\"command\":{\"type\":\"status\",\"sessionId\":\"native-after-malformed\"}}",
    );
    assert!(out.status.success(), "{:?}", out.stderr);
    let stdout = std::str::from_utf8(&out.stdout).unwrap();
    let receipts: Vec<Value> = stdout
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(receipts.len(), 2);
    assert_eq!(
        receipts[0],
        json!({"error":{
            "code":"invalid-input",
            "message":"invalid input JSON or protocol shape"
        }})
    );
    assert_eq!(receipts[1]["snapshot"]["sessionId"], "native-after-malformed");
    assert_eq!(receipts[1]["effects"], json!([]));
}

#[test]
fn native_jsonl_flushes_prior_receipts_before_rejecting_a_non_utf8_line() {
    let out = run_native_jsonl(
        b"{\"command\":{\"type\":\"status\",\"sessionId\":\"native-before-invalid-bytes\"}}\n\xff\n",
    );
    assert!(!out.status.success());
    let stdout = std::str::from_utf8(&out.stdout).unwrap();
    let receipts: Vec<_> = stdout.lines().collect();
    assert_eq!(receipts.len(), 1);
    let receipt: Value = serde_json::from_str(receipts[0]).unwrap();
    assert_eq!(receipt["snapshot"]["sessionId"], "native-before-invalid-bytes");
    assert_eq!(receipt["effects"], json!([]));
}

#[test]
fn native_jsonl_rejects_valid_json_values_that_are_not_protocol_records() {
    let out = run_native_jsonl(
        b"[]\nnull\n{\"command\":{\"type\":\"status\",\"sessionId\":\"native-after-shape-error\"}}\n",
    );
    assert!(out.status.success(), "{:?}", out.stderr);
    let receipts: Vec<Value> = std::str::from_utf8(&out.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(receipts.len(), 3);
    for receipt in &receipts[..2] {
        assert_eq!(receipt["error"]["code"], "invalid-input");
    }
    assert_eq!(receipts[2]["snapshot"]["sessionId"], "native-after-shape-error");
    assert_eq!(receipts[2]["effects"], json!([]));
}

#[test]
fn native_jsonl_does_not_treat_a_whitespace_record_as_end_of_input() {
    let out = run_native_jsonl(
        b" \t\r\n{\"command\":{\"type\":\"status\",\"sessionId\":\"native-after-whitespace\"}}\n",
    );
    assert!(out.status.success(), "{:?}", out.stderr);
    let receipts: Vec<Value> = std::str::from_utf8(&out.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(receipts.len(), 2);
    assert_eq!(receipts[0]["error"]["code"], "invalid-input");
    assert_eq!(receipts[1]["snapshot"]["sessionId"], "native-after-whitespace");
}

#[test]
fn native_jsonl_empty_input_does_not_emit_a_phantom_receipt() {
    let out = run_native_jsonl(b"");
    assert!(out.status.success());
    assert!(out.stdout.is_empty());
    assert!(out.stderr.is_empty());
}

#[test]
fn native_jsonl_blank_record_gets_a_typed_error_not_a_missing_receipt() {
    let out = run_native_jsonl(
        b"\n{\"command\":{\"type\":\"status\",\"sessionId\":\"native-after-blank\"}}\n",
    );
    assert!(out.status.success());
    assert!(out.stderr.is_empty());
    let receipts: Vec<Value> = std::str::from_utf8(&out.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(receipts.len(), 2);
    assert_eq!(
        receipts[0],
        json!({"error":{"code":"invalid-input","message":"invalid input JSON or protocol shape"}})
    );
    assert_eq!(receipts[1]["snapshot"]["sessionId"], "native-after-blank");
}

#[test]
fn native_jsonl_preserves_receipt_order_for_independent_sessions() {
    let out = run_native_jsonl(
        b"{\"command\":{\"type\":\"status\",\"sessionId\":\"native-first\"}}\n\
          {\"command\":{\"type\":\"status\",\"sessionId\":\"native-second\"}}\n\
          {\"command\":{\"type\":\"status\",\"sessionId\":\"native-third\"}}\n",
    );
    assert!(out.status.success(), "{:?}", out.stderr);
    let stdout = std::str::from_utf8(&out.stdout).unwrap();
    let receipts: Vec<Value> = stdout
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(receipts.len(), 3);
    for (receipt, session) in receipts.iter().zip(["native-first", "native-second", "native-third"]) {
        assert_eq!(receipt["snapshot"]["sessionId"], session);
        assert_eq!(receipt["effects"], json!([]));
    }
}

#[test]
fn native_jsonl_accepts_a_crlf_record_and_a_final_record_without_newline() {
    let out = run_native_jsonl(
        b"{\"command\":{\"type\":\"status\",\"sessionId\":\"native-crlf\"}}\r\n\
          {\"command\":{\"type\":\"status\",\"sessionId\":\"native-final\"}}",
    );
    assert!(out.status.success(), "{:?}", out.stderr);
    let stdout = std::str::from_utf8(&out.stdout).unwrap();
    let receipts: Vec<Value> = stdout
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(receipts.len(), 2);
    assert_eq!(receipts[0]["snapshot"]["sessionId"], "native-crlf");
    assert_eq!(receipts[1]["snapshot"]["sessionId"], "native-final");
    assert!(receipts.iter().all(|receipt| receipt["effects"] == json!([])));
}

#[test]
fn native_jsonl_yields_a_receipt_before_its_input_pipe_closes() {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::time::Duration;

    let mut child = Command::new(env!("CARGO_BIN_EXE_gozar-core-json"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start native JSONL transport");
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let (tx, rx) = mpsc::channel();
    let reader = std::thread::spawn(move || {
        let mut line = String::new();
        let result = output.read_line(&mut line).map(|_| line);
        let _ = tx.send(result);
    });
    let request = json!({"command":{"type":"status","sessionId":"native-live-pipe"}});
    writeln!(input, "{request}").unwrap();
    input.flush().unwrap();
    let received = rx.recv_timeout(Duration::from_secs(10));
    drop(input);
    if received.is_err() {
        let _ = child.kill();
    }
    let status = child.wait().expect("reap native JSONL transport");
    reader.join().unwrap();
    let line = received
        .expect("receive a complete line while stdin stays open")
        .expect("read native response");
    let receipt: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(receipt["snapshot"]["sessionId"], "native-live-pipe");
    assert_eq!(receipt["effects"], json!([]));
    assert!(status.success());
}

#[test]
fn native_jsonl_labels_a_valid_json_non_envelope_without_losing_following_frames() {
    let out = run_native_jsonl(
        b"{\"command\":{\"type\":\"status\",\"sessionId\":\"native-before-primitive\"}}\n\
          false\n\
          {\"command\":{\"type\":\"status\",\"sessionId\":\"native-after-primitive\"}}\n",
    );
    assert!(out.status.success(), "{:?}", out.stderr);
    assert!(out.stderr.is_empty());
    let receipts: Vec<Value> = std::str::from_utf8(&out.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(receipts.len(), 3);
    assert_eq!(receipts[0]["snapshot"]["sessionId"], "native-before-primitive");
    assert_eq!(receipts[0]["effects"], json!([]));
    assert_eq!(
        receipts[1],
        json!({"error":{"code":"invalid-input","message":"invalid input JSON or protocol shape"}})
    );
    assert_eq!(receipts[2]["snapshot"]["sessionId"], "native-after-primitive");
    assert_eq!(receipts[2]["effects"], json!([]));
}

#[test]
fn native_jsonl_reports_a_missing_command_and_keeps_the_following_frame() {
    let input = b"{}\n{\"command\":{\"type\":\"status\",\"sessionId\":\"native-after-missing-command\"}}\n";
    let output = run_native_jsonl(input);
    assert!(output.status.success(), "{:?}", output.stderr);
    assert!(output.stderr.is_empty());
    let mut receipts = std::str::from_utf8(&output.stdout).unwrap().lines();
    let failure: Value = serde_json::from_str(receipts.next().unwrap()).unwrap();
    assert_eq!(
        failure,
        json!({"error":{"code":"invalid-input","message":"invalid input JSON or protocol shape"}})
    );
    let success: Value = serde_json::from_str(receipts.next().unwrap()).unwrap();
    assert_eq!(success["snapshot"]["sessionId"], "native-after-missing-command");
    assert_eq!(success["effects"], json!([]));
    assert!(receipts.next().is_none());
}

#[test]
fn native_jsonl_restores_an_explicit_stopped_snapshot_in_a_fresh_process() {
    let initial = run(json!({"command":{"type":"status","sessionId":"native-reopen"}}));
    let stop = json!({"state":initial["state"],"command":{"type":"stop"}}).to_string();
    let first = run_native_jsonl(stop.as_bytes());
    assert!(first.status.success(), "{:?}", first.stderr);
    let stopped: Value = serde_json::from_slice(&first.stdout).unwrap();
    assert_eq!(stopped["snapshot"]["phase"], "stopped");
    assert_eq!(stopped["snapshot"]["sessionId"], "native-reopen");

    let retry = json!({"state":stopped["state"],"command":{"type":"stop"}}).to_string();
    let second = run_native_jsonl(retry.as_bytes());
    assert!(second.status.success(), "{:?}", second.stderr);
    let restored: Value = serde_json::from_slice(&second.stdout).unwrap();
    assert_eq!(restored["snapshot"], stopped["snapshot"]);
    assert_eq!(restored["effects"], json!([]));
    assert_eq!(restored["events"], json!([]));
}

#[test]
fn native_jsonl_clock_refusal_does_not_consume_the_following_saved_state_frame() {
    let first = run(json!({
        "command":{"type":"status","sessionId":"native-clock"},
        "host":{"nowMs":25}
    }));
    let row = |now| json!({
        "state":first["state"],"command":{"type":"status"},"host":{"nowMs":now}
    });
    let input = format!("{}\n{}\n", row(24), row(26));
    let out = run_native_jsonl(input.as_bytes());
    assert!(out.status.success(), "{:?}", out.stderr);
    let stdout = std::str::from_utf8(&out.stdout).unwrap();
    let frames: Vec<Value> = stdout
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(frames.len(), 2);
    assert_eq!(
        frames[0],
        json!({"error":{"code":"invalid-input","message":"host clock moved backwards"}})
    );
    for field in ["sessionId", "generation", "phase"] {
        assert_eq!(frames[1]["snapshot"][field], first["snapshot"][field]);
    }
    assert_eq!(frames[1]["effects"], json!([]));
    assert_eq!(frames[1]["events"], json!([]));
}

#[test]
fn recommendation_without_adapters_has_no_choices_or_effects() {
    let out = run(json!({"command": {"type": "recommend"}, "adapters": []}));
    assert_eq!(out["snapshot"]["phase"], "planned");
    assert_eq!(out["snapshot"]["recommendations"], json!([]));
    assert_eq!(out["snapshot"]["plans"], json!([]));
    assert_eq!(out["action"], json!({"kind": "choose", "choices": []}));
    assert_eq!(out["effects"], json!([]));
    assert_eq!(out["events"], json!([]));
}

#[test]
fn requesting_an_unknown_adapter_does_not_change_the_session() {
    let session = "fixture-no-such-adapter";
    let before = run(json!({"command": {"type": "status", "sessionId": session}}));
    let after = run(json!({
        "state": before["state"],
        "command": {"type": "start", "adapterId": "fixture-unknown", "consent": true}
    }));

    assert_eq!(after["state"], before["state"]);
    assert_eq!(after["snapshot"], before["snapshot"]);
    assert_eq!(after["effects"], json!([]));
    assert!(after.get("action").is_none());
    assert_eq!(
        after["events"],
        json!([{"type": "adapter-unknown", "sessionId": session,
                "generation": before["snapshot"]["generation"]}])
    );
}

#[test]
fn an_unrecognized_effect_result_does_not_change_an_idle_session() {
    let session = "fixture-idle-result";
    let before = run(json!({"command": {"type": "status", "sessionId": session}}));
    let after = run(json!({
        "state": before["state"],
        "command": {"type": "effect-result", "effectId": "fixture-unrecognized",
                    "sessionId": session, "generation": before["snapshot"]["generation"],
                    "ok": true, "result": {}}
    }));

    assert_eq!(after["state"], before["state"]);
    assert_eq!(after["snapshot"], before["snapshot"]);
    assert_eq!(after["effects"], json!([]));
    assert!(after.get("action").is_none());
    assert_eq!(
        after["events"],
        json!([{"type": "unknown-or-duplicate-effect", "sessionId": session,
                "generation": before["snapshot"]["generation"]}])
    );
}

#[test]
fn failed_detection_leaves_observation_unknown_and_consumes_the_effect() {
    let detected = run(json!({
        "command": {"type": "detect", "sessionId": "detection-fixture"},
        "adapters": [{
            "id": "fixture",
            "audience": "local",
            "ownership": "owned",
            "recipes": {"detect": {"kind": "spawn", "program": "fixture-not-executed"}}
        }]
    }));
    let effect = &detected["effects"][0];
    assert_eq!(effect["operation"], "detect");

    let failed = run(json!({
        "state": detected["state"],
        "command": {
            "type": "effect-result",
            "effectId": effect["id"],
            "sessionId": effect["sessionId"],
            "generation": effect["generation"],
            "ok": false,
            "result": {"exitCode": 1}
        }
    }));
    assert_eq!(failed["snapshot"]["observations"]["fixture"], "unknown");
    assert_eq!(failed["events"][0]["type"], "detection-recorded");
    assert_eq!(failed["state"]["pending"], json!({}));
    assert_eq!(failed["effects"], json!([]));
}

#[test]
fn a_legacy_start_only_emits_an_intent_after_explicit_consent() {
    let unconfirmed = run(json!({
        "command": {"type": "start", "adapterId": "fixture", "consent": "true"},
        "requirements": {"clientReach": "this-device"},
        "adapters": [{
            "id": "fixture", "audience": "local", "ownership": "owned",
            "recipes": {"create": {"kind": "spawn", "program": "fixture-not-executed"}}
        }]
    }));
    assert_eq!(unconfirmed["action"], json!({"kind": "confirm", "adapterId": "fixture"}));
    assert_eq!(unconfirmed["state"]["pending"], json!({}));
    assert_eq!(unconfirmed["effects"], json!([]));

    let confirmed = run(json!({
        "state": unconfirmed["state"],
        "command": {"type": "start", "adapterId": "fixture", "consent": true}
    }));
    assert_eq!(confirmed["snapshot"]["phase"], "persisting");
    assert_eq!(confirmed["effects"].as_array().unwrap().len(), 1);
    assert_eq!(confirmed["effects"][0]["kind"], "persist");
    assert_eq!(confirmed["effects"][0]["operation"], "create");
    assert_eq!(confirmed["snapshot"]["resources"], json!([]));
}

#[test]
fn starting_a_second_session_does_not_replace_a_pending_create_intent() {
    let active = run(json!({
        "command": {"type": "start", "adapterId": "first", "consent": true},
        "requirements": {"clientReach": "this-device"},
        "adapters": [
            {"id": "first", "audience": "local", "ownership": "owned",
             "recipes": {"create": {"kind": "spawn", "program": "fixture-not-executed"}}},
            {"id": "second", "audience": "local", "ownership": "owned",
             "recipes": {"create": {"kind": "spawn", "program": "fixture-not-executed"}}}
        ]
    }));
    assert_eq!(active["snapshot"]["phase"], "persisting");
    assert_eq!(active["effects"].as_array().unwrap().len(), 1);
    let second = run(json!({
        "state": active["state"],
        "command": {"type": "start", "adapterId": "second", "consent": true}
    }));
    assert_eq!(second["state"], active["state"]);
    assert_eq!(second["snapshot"], active["snapshot"]);
    assert_eq!(second["events"][0]["type"], "already-started");
    assert_eq!(second["effects"], json!([]));
}

#[test]
fn refused_planned_start_preserves_the_pending_execution() {
    let start = json!({"type": "start", "adapterId": "fixture", "consent": true});
    let active = run(json!({
        "command": start,
        "requirements": {"clientReach": "this-device"},
        "adapters": [{
            "id": "fixture", "audience": "local", "ownership": "owned",
            "planVersion": 1,
            "admission": {"state": "admitted", "requiredFeatures": []},
            "recipes": {"create": {"kind": "spawn", "program": "fixture-not-executed", "args": []}}
        }]
    }));
    assert_eq!(active["snapshot"]["phase"], "persisting", "{}", active["snapshot"]["limitations"]);
    assert!(active["state"]["execution"].is_object());
    let refused = run(json!({"state": active["state"], "command": start}));
    assert_eq!(refused["snapshot"], active["snapshot"]);
    assert_eq!(refused["state"], active["state"]);
    assert_eq!(refused["events"][0]["type"], "already-started");
    assert_eq!(refused["effects"], json!([]));
}

#[test]
fn active_session_refuses_discovery_without_replacing_its_pending_intent() {
    let before = run(json!({
        "command": {"type": "start", "adapterId": "fixture", "consent": true},
        "requirements": {"clientReach": "this-device"},
        "adapters": [{
            "id": "fixture", "audience": "local", "ownership": "owned",
            "recipes": {"create": {"kind": "spawn", "program": "fixture-not-executed"}}
        }]
    }));
    assert_eq!(before["snapshot"]["phase"], "persisting");
    for command in ["detect", "recommend"] {
        let after = run(json!({
            "state": before["state"], "command": {"type": command}
        }));
        assert_eq!(after["state"], before["state"]);
        assert_eq!(after["snapshot"], before["snapshot"]);
        assert_eq!(after["events"][0]["type"], "session-already-active");
        assert_eq!(after["effects"], json!([]));
        assert!(after.get("action").is_none());
    }
}

#[test]
fn unsupported_client_reach_does_not_start_a_local_adapter() {
    let out = run(json!({
        "command": {"type": "start", "adapterId": "fixture", "consent": true},
        "requirements": {"clientReach": "internet"},
        "adapters": [{
            "id": "fixture", "audience": "local", "ownership": "owned",
            "recipes": {"create": {"kind": "spawn", "program": "fixture-not-executed"}}
        }]
    }));
    assert_eq!(out["events"][0]["type"], "requirements-not-met");
    assert_eq!(out["effects"], json!([]));
    assert_eq!(out["state"]["pending"], json!({}));
    assert_eq!(out["snapshot"]["resources"], json!([]));
}

#[test]
fn an_existing_route_with_a_missing_or_unparseable_endpoint_never_probes() {
    for endpoint in [Value::Null, json!("not a URL")] {
        let failed = run(json!({
            "command": {"type": "start", "adapterId": "fixture", "consent": true},
            "requirements": {"clientReach": "this-device"},
            "adapters": [{
                "id": "fixture", "audience": "local", "ownership": "external-owned",
                "endpoint": endpoint
            }]
        }));
        assert_eq!(failed["snapshot"]["phase"], "failed");
        assert_eq!(
            failed["snapshot"]["limitations"],
            json!(["External route requires an existing valid endpoint"])
        );
        assert_eq!(failed["snapshot"]["candidate"], Value::Null);
        assert_eq!(failed["snapshot"]["published"], Value::Null);
        assert_eq!(failed["effects"], json!([]));
        assert!(failed.get("action").is_none());
    }
}

#[test]
fn an_early_origin_approval_does_not_replace_a_pending_create_intent() {
    let before = run(json!({
        "command": {"type": "start", "adapterId": "fixture", "consent": true},
        "requirements": {"clientReach": "this-device"},
        "adapters": [{
            "id": "fixture", "audience": "local", "ownership": "owned",
            "recipes": {"create": {"kind": "spawn", "program": "fixture-not-executed"}}
        }]
    }));
    assert_eq!(before["snapshot"]["phase"], "persisting");
    assert!(!before["state"]["pending"].as_object().unwrap().is_empty());
    let refused = run(json!({
        "state": before["state"],
        "command": {
            "type": "approve-origin",
            "generation": before["snapshot"]["generation"],
            "origin": "https://fixture.invalid"
        }
    }));
    assert_eq!(refused["events"][0]["type"], "stale-origin-approval");
    assert_eq!(refused["snapshot"], before["snapshot"]);
    assert_eq!(refused["state"], before["state"]);
    assert_eq!(refused["snapshot"]["published"], Value::Null);
    assert_eq!(refused["effects"], json!([]));
}

#[test]
fn owned_adapter_without_create_recipe_reports_failed_without_allocating() {
    let failed = run(json!({
        "command": {"type": "start", "adapterId": "fixture", "consent": true},
        "requirements": {"clientReach": "this-device"},
        "adapters": [{"id": "fixture", "audience": "local", "ownership": "owned"}]
    }));
    assert_eq!(failed["snapshot"]["phase"], "failed");
    assert_eq!(
        failed["snapshot"]["limitations"],
        json!(["Adapter has no admitted create recipe"])
    );
    assert_eq!(failed["snapshot"]["resources"], json!([]));
    assert_eq!(failed["effects"], json!([]));
    assert!(failed.get("action").is_none());
}

#[test]
fn observation_observed_before_execution_start_is_rejected() {
    let f = fixture();
    let a = definition("private");
    let now = f["host"]["nowMs"].as_u64().unwrap();
    let out = begin(&a, &f["host"]);
    // Fresh and unexpired, but observed before this execution started, so
    // it cannot vouch for the current preflight.
    let mut stale = response(&out, &a, &f["host"], &f["baselineConfig"]);
    stale["observation"]["observedAtMs"] = json!(now - 1);
    let denied = ack(&out, stale, &f["host"]);
    assert_eq!(denied["effects"], json!([]));
    assert_eq!(denied["snapshot"]["phase"], "failed");
    assert_eq!(denied["state"]["resources"], json!([]));
    assert!(denied["snapshot"]["limitations"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v.as_str().unwrap()
            == "Observation missing scoped fresh authority/time receipt"));

    // Positive control: the same observation at the start tick is accepted.
    let out = begin(&a, &f["host"]);
    let accepted = ack(
        &out,
        response(&out, &a, &f["host"], &f["baselineConfig"]),
        &f["host"],
    );
    assert!(!accepted["effects"].as_array().unwrap().is_empty());
}

#[test]
fn owned_process_removal_recipe_requires_exact_stop_signals() {
    let adapter = json!({
        "id": "owned-stop-fixture",
        "audience": "local",
        "ownership": "owned",
        "planVersion": 1,
        "admission": {"state": "admitted", "requiredFeatures": []},
        "recipes": {
            "create": {"kind": "spawn", "program": "fixture-not-executed", "args": []},
            "remove": {
                "kind": "owned-process",
                "resourceId": "fixture-resource",
                "signal": "SIGTERM",
                "thenSignal": "SIGKILL",
                "confirmExit": true,
                "graceMs": 5000
            }
        }
    });
    let start = |adapter: &Value| {
        run(json!({
            "command": {"type": "start", "adapterId": "owned-stop-fixture", "consent": true},
            "requirements": {"clientReach": "this-device"},
            "adapters": [adapter]
        }))
    };
    let admitted = start(&adapter);
    assert_eq!(admitted["snapshot"]["phase"], "persisting");
    assert_eq!(admitted["effects"].as_array().unwrap().len(), 1);
    assert_eq!(admitted["effects"][0]["kind"], "persist");

    for patch in [
        json!({"signal": "SIGINT"}),
        json!({"thenSignal": "SIGTERM"}),
        json!({"confirmExit": false}),
        json!({"graceMs": 10_001}),
    ] {
        let mut bad = adapter.clone();
        bad["recipes"]["remove"]
            .as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        let failed = start(&bad);
        assert_eq!(failed["snapshot"]["phase"], "failed", "{patch}");
        assert_eq!(failed["effects"], json!([]), "{patch}");
        assert_eq!(
            failed["snapshot"]["limitations"],
            json!(["Unsupported executable plan field or operation"]),
            "{patch}"
        );
        assert_eq!(failed["snapshot"]["resources"], json!([]), "{patch}");
    }
}

#[test]
fn private_credential_reference_with_an_extra_key_is_rejected() {
    let expected = json!({"error": {"code": "invalid-input", "message": "Private bindings accept opaque handles only"}});
    let output: Value = serde_json::from_str(
        &gozar_core::step(
            &json!({
                "command": {"type": "status", "sessionId": "private-binding-fixture"},
                "host": {
                    "nowMs": 25,
                    "bindings": {
                        "cred": {
                            "type": "credential-reference",
                            "handleRef": "h1",
                            "authorityRef": "a1",
                            "sessionId": "s1",
                            "generation": 1,
                            "observedAtMs": 1,
                            "expiresAtMs": 100,
                            "secret": "leaked-value"
                        }
                    }
                }
            })
            .to_string(),
        ),
    )
    .unwrap();
    assert_eq!(output, expected);
}

#[test]
fn private_path_materialization_accepts_at_most_sixteen_credential_refs() {
    let host_with_refs = |count: usize| {
        let mut refs = serde_json::Map::new();
        for i in 0..count {
            refs.insert(format!("ref-{i}"), json!(format!("handle-{i}")));
        }
        json!({
            "nowMs": 25,
            "bindings": {
                "path": {
                    "type": "session-private-path",
                    "handleRef": "h1",
                    "authorityRef": "a1",
                    "sessionId": "s1",
                    "generation": 1,
                    "observedAtMs": 1,
                    "expiresAtMs": 100,
                    "materialization": {"credentialRefs": refs}
                }
            }
        })
    };
    let accepted = run(json!({
        "command": {"type": "status", "sessionId": "private-refs-fixture"},
        "host": host_with_refs(16)
    }));
    assert_eq!(accepted["state"]["host"]["nowMs"], 25);
    assert_eq!(
        accepted["state"]["host"]["bindings"]["path"]["type"],
        "session-private-path"
    );
    let expected = json!({"error": {"code": "invalid-input", "message": "Private bindings accept opaque handles only"}});
    let output: Value = serde_json::from_str(
        &gozar_core::step(
            &json!({
                "command": {"type": "status", "sessionId": "private-refs-fixture"},
                "host": host_with_refs(17)
            })
            .to_string(),
        ),
    )
    .unwrap();
    assert_eq!(output, expected);
}

#[test]
fn private_path_materialization_rejects_a_non_opaque_handle() {
    let expected = json!({"error": {"code": "invalid-input", "message": "Private bindings accept opaque handles only"}});
    let output: Value = serde_json::from_str(
        &gozar_core::step(
            &json!({
                "command": {"type": "status", "sessionId": "private-handle-fixture"},
                "host": {
                    "nowMs": 25,
                    "bindings": {
                        "path": {
                            "type": "session-private-path",
                            "handleRef": "h1",
                            "authorityRef": "a1",
                            "sessionId": "s1",
                            "generation": 1,
                            "observedAtMs": 1,
                            "expiresAtMs": 100,
                            "materialization": {"credentialRefs": {"ref-0": "handle with spaces"}}
                        }
                    }
                }
            })
            .to_string(),
        ),
    )
    .unwrap();
    assert_eq!(output, expected);
}
