//! Records which source tree this binary is built from, for `parity --version` and for the
//! `tool` section of a report.
//!
//! The value is the commit, as its first twelve hexadecimal digits, with `-modified` appended
//! when what is compiled (`crates/`, the workspace manifest, the lock file) differed from that
//! commit. Where there is no repository, as in a source archive, it is `unknown`.
//!
//! Nothing else goes in: no date, no host name, no path. Two builds of one commit say the same.

use std::path::{Path, PathBuf};
use std::process::Command;

/// What `git` prints for a query, or `None` when there is no git, no repository or an error.
fn git(dir: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git").args(args).current_dir(dir).output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim_end().to_string())
}

/// What is compiled, found without asking git: this crate sits two directories below the
/// workspace, in a checkout and in a source archive alike.
fn compiled(manifest: &Path) -> Vec<PathBuf> {
    manifest
        .ancestors()
        .nth(2)
        .map(|top| ["crates", "Cargo.toml", "Cargo.lock"].map(|part| top.join(part)).to_vec())
        .unwrap_or_default()
}

/// The revision, and the files whose change means it has to be worked out again.
///
/// `unknown` is worked out again as well, whenever what is compiled changes: it is the answer
/// for the sources that were built when git could not be asked, and not for the ones built
/// after that.
fn revision(manifest: &Path) -> (String, Vec<PathBuf>) {
    let unknown = || ("unknown".to_string(), compiled(manifest));
    // A source archive unpacked inside somebody else's repository is not that repository's
    // commit: the answer counts only if this crate's manifest is tracked.
    if git(manifest, &["ls-files", "--error-unmatch", "--", "Cargo.toml"]).is_none() {
        return unknown();
    }
    let Some(commit) =
        git(manifest, &["rev-parse", "--verify", "HEAD"]).filter(|c| c.len() >= 12 && c.bytes().all(|b| b.is_ascii_hexdigit()))
    else {
        return unknown();
    };
    const COMPILED: [&str; 3] = [":(top)crates", ":(top)Cargo.toml", ":(top)Cargo.lock"];
    // Without the optional locks `git status` does not rewrite the index, which is watched below.
    let mut status = vec!["--no-optional-locks", "status", "--porcelain", "--"];
    status.extend(COMPILED);
    let Some(changes) = git(manifest, &status) else {
        return unknown();
    };
    let modified = if changes.trim().is_empty() { "" } else { "-modified" };

    let mut watched = Vec::new();
    if let Some(top) = git(manifest, &["rev-parse", "--show-toplevel"]).map(PathBuf::from) {
        watched.extend(["crates", "Cargo.toml", "Cargo.lock"].map(|part| top.join(part)));
    }
    // A worktree keeps its own HEAD and index; branches and packed references are shared.
    let own = git(manifest, &["rev-parse", "--absolute-git-dir"]).map(PathBuf::from);
    let shared = git(manifest, &["rev-parse", "--git-common-dir"]).map(|dir| manifest.join(dir));
    if let Some(own) = &own {
        watched.extend([own.join("HEAD"), own.join("index")]);
    }
    if let Some(shared) = &shared {
        // The directory, not the branch's own file: a packed branch has no file until it moves.
        watched.extend([shared.join("packed-refs"), shared.join("refs").join("heads")]);
    }
    (format!("{}{modified}", &commit[..12]), watched)
}

fn main() {
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR"));
    let (revision, watched) = revision(&manifest);
    println!("cargo:rustc-env=PARITY_BUILD_REVISION={revision}");
    println!("cargo:rerun-if-changed=build.rs");
    if revision == "unknown" {
        // git is found through PATH: one that changes may be one that has it.
        println!("cargo:rerun-if-env-changed=PATH");
    }
    // A path that does not exist would make every build run this again.
    for path in watched.iter().filter(|path| path.exists()) {
        println!("cargo:rerun-if-changed={}", path.display());
    }
}
