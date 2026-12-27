use crate::{haps::Catalog, package::Package};
use hashtree_core::{HashTree, HashTreeConfig, MemoryStore, Store};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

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

#[tokio::test]
async fn external_asset_sources_match_web_identity_and_slot_order() -> anyhow::Result<()> {
    let vectors: Value = serde_json::from_str(include_str!("../../tests/parity-vectors.json"))?;
    let v = &vectors["externalAssetPackage"];
    let storage = Arc::new(MemoryStore::new());
    let tree = HashTree::new(HashTreeConfig::new(storage.clone()).with_chunk_size(2 * 1024 * 1024));
    let mut catalog_files = vec![];
    for (path, bytes) in [
        (
            "game.json",
            v["manifest"].as_str().unwrap().as_bytes().to_vec(),
        ),
        (
            "game.wasm",
            hex::decode(v["wasmHex"].as_str().unwrap())?,
        ),
    ] {
        let (cid, size) = tree.put_file(&bytes).await?;
        catalog_files.push(json!({"path": path, "size": size, "executable": false, "cid": cid.to_string()}));
    }
    let manifest_bytes = serde_json::to_vec(&json!({"schema": "haps.files.v1", "files": catalog_files}))?;
    let (manifest_cid, _) = tree.put_file(&manifest_bytes).await?;
    let nhash = crate::haps::manifest_hash(&manifest_cid.to_string())?;
    let payload = crate::haps::tests::wrap_public_catalog(&storage).await?;

    // Store external assets ONLY outside the outer catalog payload.
    for group in ["eager", "deferred"] {
        for item in v[group].as_array().unwrap() {
            let bytes = item["bytes"].as_str().unwrap().as_bytes();
            let (cid, size) = tree.put_file(bytes).await?;
            assert_eq!(cid.to_string(), item["rawCid"].as_str().unwrap());
            assert_eq!(size as u64, item["size"].as_u64().unwrap());
        }
    }

    let catalog = Catalog::new(
        |hash, _limit| {
            let store = storage.clone();
            async move {
                store
                    .get(&hash)
                    .await?
                    .ok_or_else(|| anyhow::anyhow!("missing block"))
            }
        },
        Some(&payload),
    )?;
    let pkg = catalog
        .package(&nhash, Some(&payload), None)
        .await?;
    assert_eq!(pkg.id, v["gameId"].as_str().unwrap());
    assert_eq!(pkg.lazy_slot(1), None);
    let (paks, _) = pkg.assets()?;
    assert_eq!(paks.len(), 1);
    assert_eq!(paks[0].1, v["eager"][0]["bytes"].as_str().unwrap().as_bytes());
    let mut expected_external = BTreeSet::new();
    for chapter in v["deferred"].as_array().unwrap() {
        let slot = chapter["slot"].as_u64().unwrap() as u32;
        assert_eq!(pkg.lazy_slot(slot), chapter["path"].as_str());
        expected_external.insert(slot);
        let data = catalog
            .direct_file(
                chapter["rawCid"].as_str().unwrap(),
                chapter["size"].as_u64().unwrap() as usize,
                1..5,
            )
            .await?;
        assert_eq!(data, &chapter["bytes"].as_str().unwrap().as_bytes()[1..5]);
    }
    let lazy_assets = pkg.into_lazy_assets();
    for slot in expected_external {
        match lazy_assets.slots.get(&slot) {
            Some(crate::package::LazyAsset::Haps { external: true, .. }) => {}
            _ => anyhow::bail!("expected external lazy asset in slot {slot}"),
        }
    }
    Ok(())
}
