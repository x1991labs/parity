//! The files a comparison is asked to write, checked before its first request.
//!
//! A run sends requests that change the two environments. An output that cannot be written is
//! found before any of them is sent, not after the last: the directory can be made, the name
//! is not a directory, no two outputs share a file, and the file can be opened for writing.

use crate::plain as shown;
use parity_engine::config::ConfigError;
use std::path::{Path, PathBuf};

/// One file a comparison writes.
pub struct Target {
    /// How it was asked for, as the person wrote it: `--html`, or `` `report.output` (path) ``
    /// for the report path the configuration names.
    pub asked: String,
    /// Whether `asked` already names the path (the configuration's key does).
    pub names_path: bool,
    pub path: PathBuf,
}

impl Target {
    /// An output named by a flag.
    pub fn flag(flag: &str, path: &Path) -> Target {
        Target {
            asked: flag.to_string(),
            names_path: false,
            path: path.to_path_buf(),
        }
    }

    /// The report path of the configuration, used when `--output` is not given.
    pub fn configured(written: &str, path: &Path) -> Target {
        Target {
            asked: format!("`report.output` ({written})"),
            names_path: true,
            path: path.to_path_buf(),
        }
    }

    /// `--html out/r.html`, `` `report.output` (out) ``.
    fn named(&self) -> String {
        if self.names_path {
            self.asked.clone()
        } else {
            format!("{} {}", self.asked, shown(&self.path))
        }
    }
}

const NOTHING_SENT: &str = "nothing was sent: the files a comparison writes are checked before its first request";

/// The directory a file is in, when the path names one.
fn parent(path: &Path) -> Option<&Path> {
    path.parent().filter(|parent| !parent.as_os_str().is_empty())
}

/// The file a path names, however the path is spelled: its directory as the system resolves
/// it, and the name. The directory exists by the time this is asked.
fn identity(path: &Path) -> PathBuf {
    if let Ok(resolved) = path.canonicalize() {
        return resolved;
    }
    let directory = parent(path).unwrap_or(Path::new("."));
    let directory = directory.canonicalize().unwrap_or_else(|_| directory.to_path_buf());
    match path.file_name() {
        Some(name) => directory.join(name),
        None => directory,
    }
}

/// Where a path leads when it is a symbolic link, followed link by link: the file that would
/// be written. A chain that does not end is an error, as it is for the system.
fn through_links(path: &Path) -> std::io::Result<PathBuf> {
    let mut at = path.to_path_buf();
    for _ in 0..40 {
        match at.symlink_metadata() {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                let target = std::fs::read_link(&at)?;
                at = match parent(&at) {
                    Some(directory) if target.is_relative() => directory.join(target),
                    _ => target,
                };
            }
            _ => return Ok(at),
        }
    }
    Err(std::io::Error::other("too many levels of symbolic links"))
}

/// Whether the file can be written, without changing it. A file that is there is opened for
/// adding to and nothing is added; one that is not is made and removed again, at the end of
/// the link when the path is one. Anything else that is there (a named pipe, a socket, a
/// device) is not opened: opening a pipe and closing it tells its reader that all was
/// written, and the report would then wait for a reader that has left. It is written to
/// once, when the run is over.
fn writable(path: &Path) -> std::io::Result<()> {
    match path.metadata() {
        Ok(metadata) if metadata.is_file() => std::fs::OpenOptions::new().append(true).open(path).map(|_| ()),
        Ok(_) => Ok(()),
        Err(_) => {
            let file = through_links(path)?;
            std::fs::OpenOptions::new().write(true).create_new(true).open(&file)?;
            std::fs::remove_file(&file)
        }
    }
}

/// A file name for the output a flag asks for, to name in place of a directory.
fn example_name(asked: &str) -> &'static str {
    match asked {
        "--html" => "report.html",
        "--junit" => "junit.xml",
        "--summary" => "summary.md",
        "--outputs" => "outputs.txt",
        _ => "report.json",
    }
}

/// Checks every target, in the order given, and makes the directories they are in. The first
/// that cannot be written is the error; nothing has been sent when it is returned, and the
/// directories that were made for the check are removed again.
pub fn check(targets: &[Target]) -> Result<(), ConfigError> {
    let mut made: Vec<PathBuf> = Vec::new();
    let checked = check_each(targets, &mut made);
    if checked.is_err() {
        // Deepest first. A directory that holds something by now is not this check's to remove.
        for directory in made.iter().rev() {
            let _ = std::fs::remove_dir(directory);
        }
    }
    checked
}

fn check_each<'a>(targets: &'a [Target], made: &mut Vec<PathBuf>) -> Result<(), ConfigError> {
    let mut seen: Vec<(PathBuf, &'a Target)> = Vec::new();
    for target in targets {
        let path = &target.path;
        if path.is_dir() {
            return Err(
                ConfigError::new(format!("{} is a directory, not a file", target.named())).hint(format!(
                    "name a file, for example {}; {NOTHING_SENT}",
                    shown(&path.join(example_name(&target.asked)))
                )),
            );
        }
        if let Some(directory) = parent(path) {
            // The directories that are not there yet, outermost first: what making this one makes.
            let mut missing: Vec<PathBuf> = directory
                .ancestors()
                .filter(|ancestor| !ancestor.as_os_str().is_empty())
                .take_while(|ancestor| !ancestor.exists())
                .map(Path::to_path_buf)
                .collect();
            missing.reverse();
            let created = std::fs::create_dir_all(directory);
            made.extend(missing.into_iter().filter(|directory| directory.is_dir()));
            created.map_err(|e| {
                // The part of the path that is in the way, when one is: `a.yaml` in `a.yaml/out/r.json`.
                let blocked = directory
                    .ancestors()
                    .find(|ancestor| ancestor.exists() && !ancestor.is_dir())
                    .map(|file| format!(" ({} is a file)", shown(file)))
                    .unwrap_or_default();
                ConfigError::new(format!(
                    "{} cannot be written: cannot create the directory {}: {e}{blocked}",
                    target.named(),
                    shown(directory)
                ))
                .hint(NOTHING_SENT)
            })?;
        }
        // The file at the end of a link is the file: two links to it are one output.
        let file = identity(&through_links(path).unwrap_or_else(|_| path.clone()));
        if let Some((_, other)) = seen.iter().find(|(earlier, _)| *earlier == file) {
            return Err(
                ConfigError::new(format!("{} and {} would both write {}", other.asked, target.asked, shown(path)))
                    .hint(format!("give each output a file of its own; {NOTHING_SENT}")),
            );
        }
        writable(path).map_err(|e| ConfigError::new(format!("{} cannot be written: {e}", target.named())).hint(NOTHING_SENT))?;
        seen.push((file, target));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("parity-outputs-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    #[test]
    fn a_check_changes_no_file_and_leaves_none_behind() {
        let dir = scratch("untouched");
        let kept = dir.join("summary.md");
        std::fs::write(&kept, "earlier step\n").unwrap();
        let fresh = dir.join("deep/down/report.json");
        check(&[Target::flag("--summary", &kept), Target::flag("--output", &fresh)]).unwrap();
        assert_eq!(std::fs::read_to_string(&kept).unwrap(), "earlier step\n");
        assert!(!fresh.exists(), "the file is not made by checking it");
        assert!(fresh.parent().unwrap().is_dir(), "its directory is");
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_checked_where_it_leads_and_what_is_not_a_file_is_not_opened() {
        let dir = scratch("links");
        std::os::unix::fs::symlink("target.json", dir.join("link.json")).unwrap();
        std::os::unix::fs::symlink("link.json", dir.join("again.json")).unwrap();
        check(&[Target::flag("--output", &dir.join("again.json"))]).unwrap();
        assert!(!dir.join("target.json").exists(), "nothing is left where the links lead");
        assert!(dir.join("link.json").symlink_metadata().unwrap().file_type().is_symlink());
        // A link into a directory that is not there, and one that leads to itself.
        std::os::unix::fs::symlink("nowhere/target.json", dir.join("lost.json")).unwrap();
        assert!(check(&[Target::flag("--output", &dir.join("lost.json"))]).is_err());
        std::os::unix::fs::symlink("loop.json", dir.join("loop.json")).unwrap();
        assert!(check(&[Target::flag("--output", &dir.join("loop.json"))]).is_err());
        // A device is there and is not a file: it is left alone, and written to after the run.
        check(&[Target::flag("--html", Path::new("/dev/null"))]).unwrap();
    }

    #[test]
    fn one_file_under_two_spellings_is_one_file() {
        let dir = scratch("spellings");
        std::fs::create_dir_all(dir.join("out")).unwrap();
        let error = check(&[
            Target::flag("--output", &dir.join("out/r.json")),
            Target::flag("--html", &dir.join("out/../out/./r.json")),
        ])
        .unwrap_err();
        assert!(
            error.message.starts_with("--output and --html would both write "),
            "{}",
            error.message
        );
        // Two names in one directory are two files.
        check(&[
            Target::flag("--output", &dir.join("out/r.json")),
            Target::flag("--html", &dir.join("out/r.html")),
        ])
        .unwrap();
    }

    #[test]
    fn a_directory_and_a_path_under_a_file_are_refused_by_name() {
        let dir = scratch("refused");
        std::fs::write(dir.join("notes.txt"), "x").unwrap();
        let error = check(&[Target::flag("--junit", &dir)]).unwrap_err();
        assert!(error.message.ends_with("is a directory, not a file"), "{}", error.message);
        let error = check(&[Target::configured("notes.txt/r.json", &dir.join("notes.txt/r.json"))]).unwrap_err();
        assert!(
            error
                .message
                .starts_with("`report.output` (notes.txt/r.json) cannot be written: cannot create the directory "),
            "{}",
            error.message
        );
        assert!(error.message.ends_with("notes.txt is a file)"), "{}", error.message);
        assert!(error.hint.as_deref().is_some_and(|hint| hint.contains("nothing was sent")));
    }

    #[test]
    fn a_refused_check_removes_the_directories_it_made_and_no_other() {
        let dir = scratch("cleanup");
        std::fs::create_dir_all(dir.join("mine")).unwrap();
        let error = check(&[
            Target::flag("--output", &dir.join("new/deep/r.json")),
            Target::flag("--html", &dir.join("mine/r.html")),
            Target::flag("--junit", &dir),
        ]);
        assert!(error.is_err());
        assert!(!dir.join("new").exists(), "what the check made is gone");
        assert!(dir.join("mine").is_dir(), "what was there is not touched");
    }
}
