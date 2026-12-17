use crate::package::Package;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

#[test]
fn signed_lazy_game_matches_web_identity_and_slot_order() -> anyhow::Result<()> {
    let vectors: Value = serde_json::from_str(include_str!("../../tests/parity-vectors.json"))?;
    let v = &vectors["lazyPackage"];
    let mut files = BTreeMap::from([
        (
            "game.json".into(),
            v["manifest"].as_str().unwrap().as_bytes().to_vec(),
        ),
        (
            "game.wasm".into(),
            hex::decode(v["wasmHex"].as_str().unwrap())?,
        ),
    ]);
    for (name, data) in v["assets"].as_object().unwrap() {
        files.insert(name.clone(), data.as_str().unwrap().as_bytes().to_vec());
    }
    // The catalog knows only the CID and size of each deferred file at launch.
    let chapters = v["deferred"].as_array().unwrap();
    let mut lazy = BTreeMap::new();
    for chapter in chapters {
        let data = chapter["bytes"].as_str().unwrap().as_bytes();
        let cid = hex::encode(Sha256::digest(data));
        lazy.insert(
            chapter["path"].as_str().unwrap().to_string(),
            (cid, data.len()),
        );
    }
    let pkg = Package::from_haps(files, lazy, None, None)?;
    assert_eq!(pkg.id, v["gameId"].as_str().unwrap());
    assert_eq!(pkg.lazy_slot(1), None);
    for chapter in chapters {
        let slot = chapter["slot"].as_u64().unwrap() as u32;
        assert_eq!(pkg.lazy_slot(slot), chapter["path"].as_str());
    }
    Ok(())
}
