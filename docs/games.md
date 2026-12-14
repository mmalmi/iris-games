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

## 3. Pack with Haps

Skip the remaining steps for local play. To publish, install Git and `curl`. If you need `haps`, `htree` or `git-remote-htree`, install the bundle on macOS or Linux (glibc).

```sh
curl -fsSL https://appstore.iris.to/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
```

Create `haps.toml` beside `stage`. Replace `my-game` throughout with your package name (1–100 lowercase letters, digits, hyphens or underscores). Omit native commands and dependencies.

```toml
name = "my-game"
version = "0.1.0"
target = "iris-game-v1"
description = "Catch five stars in a row."
```

In a new project, select one identity for Haps and Iris Git. `htree user` creates a key on first use. Keep private keys outside the project.

```sh
git init
owner=$(htree user | awk 'NR==1 {print $1}')
git config haps.publisher "$owner"
haps pack haps.toml --target iris-game-v1 --payload stage --out catalog
```

Packing signs locally. Save the exact play URL from the `r` tag in the output. Test the first release by opening `catalog` with **Open game folder**.

## 4. Publish and share

With the creator’s approval, publish the game to the public store.

```sh
haps publish catalog --name my-game
```

Open the pinned play URL to verify the release. Use the publisher and name from that URL to share these links.

- **Store** `https://games.iris.to/?listing=<npub>/<name>`
- **Latest** `https://games.iris.to/?game=<npub>/<name>`
- **Exact release** `https://games.iris.to/?game=<npub>/<name>&nhash=<nhash>`

For updates, keep the same publisher and catalog, bump `version`, then test, pack and publish again. See [Haps](https://git.iris.to/#/npub1xdhnr9mrv47kkrn95k6cwecearydeh8e895990n3acntwvmgk2dsdeeycm/haps/PUBLISHING.md) for store artwork.

### Share source on Iris Git (optional)

For a new public [Iris Git](https://git.iris.to/agents.html) repository, review your Git author details and add any extra source files and assets before committing.

```sh
git add haps.toml stage/game.json
[ ! -f game.rs ] || git add game.rs
git commit -m "Initial game"
git remote add hashtree htree://self/my-game
git push hashtree HEAD
owner=$(git config haps.publisher)
git ls-remote --exit-code "htree://$owner/my-game" "refs/heads/$(git branch --show-current)"
echo "https://git.iris.to/#/$owner/my-game"
```
