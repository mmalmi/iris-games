//! FIPS pubsub providers announce a service. Browsers choose a small set
//! of providers, while opening an invite looks up only its named endpoint.
use super::announce::Publisher;
use anyhow::Result;
use fips_core::{Config, FipsEndpoint, Identity, PeerIdentity};
use nostr_pubsub_fips::lan::{Advertisement, discover};
use std::{sync::Arc, time::Duration};

fn scope() -> String {
    #[cfg(test)]
    if let Ok(scope) = std::env::var("IRIS_GAMES_TEST_LAN") {
        return scope;
    }
    "iris-games-v1".into()
}

pub(crate) async fn browse(endpoint: &FipsEndpoint, target: Option<PeerIdentity>) -> bool {
    let budget = if target.is_some() {
        Duration::from_secs(3)
    } else {
        Duration::from_millis(1400)
    };
    let Ok(peers) = discover(&scope(), target, 8, budget).await else {
        return false;
    };
    !peers.is_empty() && endpoint.update_peers(peers).await.is_ok()
}

pub(super) struct Services {
    _advert: Option<Advertisement>,
    blobs: Option<Arc<hashtree_fips_transport::TcpBlobTransport>>,
}

impl Services {
    pub(super) fn blobs(&self) -> Option<Arc<hashtree_fips_transport::TcpBlobTransport>> {
        self.blobs.clone()
    }
}

pub(super) async fn bind_session(
    identity: Identity,
    mut config: Config,
    host: Option<PeerIdentity>,
    world: bool,
    publisher: Option<&mut Publisher>,
) -> Result<(Arc<FipsEndpoint>, Option<Services>)> {
    let lan_enabled = config.node.discovery.lan.enabled;
    config.node.discovery.lan.enabled = false;
    let endpoint = Arc::new(super::bind(identity, config).await?);
    if let Some(target) = host {
        if lan_enabled && !world {
            let guest = endpoint.clone();
            tokio::spawn(async move { browse(&guest, Some(target)).await });
        }
        return Ok((endpoint, None));
    }
    let mut blobs = None;
    let mut serving = false;
    if let Some(publisher) = publisher {
        if lan_enabled && !world {
            match crate::store::public_feed(endpoint.clone(), 1, super::MAX_PEERS + 1).await {
                Ok(feed) => {
                    if let Some((root, id)) = publisher.installed.take() {
                        blobs = crate::store::release::serve(
                            &root,
                            &id,
                            &publisher.game_key,
                            endpoint.clone(),
                            Some(&feed),
                        )
                        .await
                        .inspect_err(|_| eprintln!("iris-games: public game sharing unavailable"))
                        .unwrap_or_default();
                    }
                    publisher.peers = Some(Arc::new(feed));
                    serving = true;
                }
                Err(_) => eprintln!("iris-games: session pubsub unavailable"),
            }
        } else if let Some((root, id)) = publisher.installed.take() {
            // Serve verified public game blocks on WAN / shared-world hosts too so joining
            // players can fetch game blocks directly over the session or FIPS mesh.
            blobs = crate::store::release::serve(
                &root,
                &id,
                &publisher.game_key,
                endpoint.clone(),
                None,
            )
            .await
            .inspect_err(|_| eprintln!("iris-games: public game sharing unavailable"))
            .unwrap_or_default();
        }
    }
    let advert = if lan_enabled && !world {
        if serving {
            Advertisement::start(&endpoint, &scope()).await
        } else {
            Advertisement::address_only(&endpoint, &scope()).await
        }
        .inspect_err(|_| eprintln!("iris-games: LAN advertising unavailable"))
        .ok()
    } else {
        None
    };
    let services = (advert.is_some() || blobs.is_some()).then_some(Services {
        _advert: advert,
        blobs,
    });
    Ok((endpoint, services))
}
