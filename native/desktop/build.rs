use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=../../examples/star-catch/game.rs");
    let file = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("game.wasm");
    let result = Command::new(std::env::var_os("RUSTC").unwrap())
        .args([
            "../../examples/star-catch/game.rs",
            "--crate-type",
            "cdylib",
            "--target",
            "wasm32-unknown-unknown",
            "-C",
            "opt-level=z",
            "-C",
            "lto=yes",
            "-C",
            "codegen-units=1",
            "-C",
            "panic=abort",
            "-C",
            "strip=symbols",
            "-C",
            "link-arg=--max-memory=67108864",
            "-o",
        ])
        .arg(file)
        .status()
        .expect("Could not compile Star Catch");
    assert!(
        result.success(),
        "Install the wasm32-unknown-unknown target for Rust"
    );
}
