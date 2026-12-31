use serde_json::Value;

#[test]
fn shared_tokens() {
    let data: Value = serde_json::from_str(include_str!("../../test-tokens.json")).unwrap();
    let keys = [arnold_license::PublicKey { x: data["public_key"].as_str().unwrap().into(), kid: None }];
    for case in data["cases"].as_array().unwrap() {
        let result = arnold_license::verify(case["token"].as_str().unwrap(), &arnold_license::VerifyOptions {
            public_keys: &keys,
            product: data["product"].as_str().unwrap(),
            machine_id: data["machine_id"].as_str().unwrap(),
            release_date: case["release_date"].as_i64(),
            feature: case["feature"].as_str(),
            last_seen: None,
        });
        assert_eq!(result.is_ok(), case["valid"].as_bool().unwrap(), "{}", case["name"]);
    }
}
