# Create and publish a game on Iris Games

## 1. Choose one starter

Start in an empty folder. Both games run locally without an account.

### Pond Hop · no code

Save [game.json](https://games.iris.to/examples/pond-hop/game.json) in a new `stage` folder. Edit the [pond-v1 settings](https://games.iris.to/docs/pond-spec.txt) to change the pace, scoring, colors and obstacles. Keep the file within 2 KiB.

### Star Catch · custom game

Install [Rust with rustup](https://rustup.rs/), then run these commands with `curl` available. Edit [game.rs](https://games.iris.to/examples/star-catch/game.rs) for the rules and [stage/game.json](https://games.iris.to/examples/star-catch/game.json) for the title, objective and controls. See the [wasm-v1 reference](wasm-v1.md) for input, graphics and multiplayer.

```sh
mkdir stage
base=https://games.iris.to/examples/star-catch
curl -fsSLo game.rs "$base/game.rs"
curl -fsSLo stage/game.json "$base/game.json"
rustup target add wasm32-unknown-unknown
rustc game.rs --crate-type cdylib --target wasm32-unknown-unknown \
  -O -C strip=symbols -C link-arg=--max-memory=67108864 -o stage/game.wasm
chmod 644 stage/game.wasm
```

## 2. Play locally

On [Add game](https://games.iris.to/create), choose **Open game folder** and select `stage`. Keep only `game.json` there for Pond Hop. For wasm-v1, include `game.wasm` and any declared assets too.

Tap, click or press Space when the next pad glows in Pond Hop or the star crosses the gate in Star Catch. Test desktop and touch controls. After editing Rust, rerun `rustc` and `chmod`, then reopen `stage`.

For a local preview, run `pnpm games dev /path/to/stage` from an Iris Games checkout with dependencies installed. The printed URL works on that device while the server runs. Create a ZIP only on request.

## 3. Publish with Haps

To publish, follow [Publish a browser game with Haps](https://appstore.iris.to/publish/#browser-games) with your tested `stage` folder. Publish only with the creator’s approval.

Use the publisher, package name and manifest hash from Haps. Test the **pinned play URL** in a fresh browser session and give the player that link first.

- **Tested release** `https://games.iris.to/#/<npub>/<name>/play?nhash=<nhash>`
- **Latest release** `https://games.iris.to/#/<npub>/<name>/play`
- **Store page** `https://games.iris.to/#/<npub>/<name>`

### Share source on Iris Git (optional)

After setting up Haps, replace `my-game` with your repository name. For a new public [Iris Git](https://git.iris.to/agents.html) repository, review your Git author details and add any extra source files and assets before committing.

```sh
git add haps.toml stage/game.json
[ ! -f game.rs ] || git add game.rs
git commit -m "Initial game"
git remote add hashtree htree://self/my-game
git push hashtree HEAD
owner=$(htree user | awk 'NR==1 {print $1}')
git ls-remote --exit-code "htree://$owner/my-game" "refs/heads/$(git branch --show-current)"
echo "https://git.iris.to/#/$owner/my-game"
```
