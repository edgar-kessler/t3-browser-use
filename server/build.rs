//! Embeds the Chrome extension and the agent skill into the binary, so `t3-browser-use setup`
//! can unpack them without a checkout of this repository.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};

fn walk(dir: &Path, base: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let path = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        if path.is_dir() {
            walk(&path, base, out);
        } else if let Ok(rel) = path.strip_prefix(base) {
            out.push((rel.to_string_lossy().replace('\\', "/"), path));
        }
    }
}

fn embed(src: &mut String, name: &str, dir: &Path) {
    let mut files = Vec::new();
    walk(dir, dir, &mut files);
    writeln!(src, "pub static {name}: &[(&str, &[u8])] = &[").unwrap();
    for (rel, path) in files {
        writeln!(src, "    ({rel:?}, include_bytes!({:?})),", path.display().to_string()).unwrap();
    }
    writeln!(src, "];").unwrap();
    println!("cargo:rerun-if-changed={}", dir.display());
}

fn main() {
    let root = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("..");
    let root = root.canonicalize().unwrap_or(root);
    let mut src = String::new();
    embed(&mut src, "EXTENSION", &root.join("extension"));
    embed(&mut src, "SKILL", &root.join("skill"));
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("embedded.rs");
    std::fs::write(out, src).unwrap();
}
