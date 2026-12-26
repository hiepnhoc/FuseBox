//! Small state files that hold secrets or must never be seen half-written.

use std::io::Write;
use std::path::Path;

/// Replaces `path` with `bytes` atomically: a private (0600) temporary file in the same
/// directory is written, synced and renamed over the old one, then the directory is synced.
pub fn write_private(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    write_private_via(path, &path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4())), bytes)
}

/// [`write_private`] through a fixed temporary file, for files one writer owns at a time
/// (a credential under its refresh lock). A temporary file left by a crash is reused,
/// and made private before anything is written to it.
pub fn write_private_via(path: &Path, temporary: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| -> anyhow::Result<()> {
        let mut file = options.open(temporary)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(bytes)?;
        file.sync_all()?;
        std::fs::rename(temporary, path)?;
        #[cfg(unix)]
        if let Some(parent) = path.parent() {
            std::fs::File::open(parent)?.sync_all()?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(temporary);
    }
    result
}

/// Atomically creates a new private (0600) file without replacing an existing one.
/// Fails with [`std::io::ErrorKind::AlreadyExists`] if `path` already exists.
pub fn write_private_new(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true).mode(0o600);
        let write_tmp = (|| -> std::io::Result<()> {
            let mut file = options.open(&temporary)?;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
            file.write_all(bytes)?;
            file.sync_all()?;
            Ok(())
        })();
        if let Err(e) = write_tmp {
            let _ = std::fs::remove_file(&temporary);
            return Err(e);
        }
        let linked = std::fs::hard_link(&temporary, path);
        let _ = std::fs::remove_file(&temporary);
        match linked {
            Ok(()) => {
                if let Some(parent) = path.parent() {
                    let _ = std::fs::File::open(parent).and_then(|d| d.sync_all());
                }
                Ok(())
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(e),
            Err(e) if e.kind() == std::io::ErrorKind::Unsupported => {
                // Fallback for filesystems without hard links: still atomic create_new.
                let mut direct = std::fs::OpenOptions::new();
                direct.write(true).create_new(true).mode(0o600);
                let mut file = direct.open(path)?;
                file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
                file.write_all(bytes)?;
                file.sync_all()?;
                Ok(())
            }
            Err(e) => Err(e),
        }
    }
    #[cfg(not(unix))]
    {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        let mut file = options.open(path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(std::path::PathBuf);
    impl Dir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("hibox-files-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn names(&self) -> Vec<String> {
            let mut names: Vec<_> =
                std::fs::read_dir(&self.0).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
            names.sort();
            names
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_file_is_replaced_whole_and_nothing_else_is_left() {
        let dir = Dir::new();
        let path = dir.0.join("state.json");
        write_private(&path, b"a long first version").unwrap();
        write_private(&path, b"short").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"short");
        assert_eq!(dir.names(), ["state.json"]);
    }

    #[test]
    fn missing_folders_are_made() {
        let dir = Dir::new();
        let path = dir.0.join("a/b/state.json");
        write_private(&path, b"x").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"x");
        let new = dir.0.join("c/d/key");
        write_private_new(&new, b"y").unwrap();
        assert_eq!(std::fs::read(&new).unwrap(), b"y");
    }

    #[test]
    fn a_write_that_fails_cleans_up_and_says_so() {
        let dir = Dir::new();
        // A folder that isn't empty can't be replaced by a file.
        let path = dir.0.join("taken");
        std::fs::create_dir_all(path.join("inside")).unwrap();
        assert!(write_private(&path, b"x").is_err());
        assert_eq!(dir.names(), ["taken"]);
        assert!(path.join("inside").is_dir());
    }

    #[test]
    fn a_temporary_file_left_by_a_crash_is_written_over() {
        let dir = Dir::new();
        let (path, temporary) = (dir.0.join("cred.json"), dir.0.join("cred.tmp"));
        std::fs::write(&temporary, b"half of an older, longer version").unwrap();
        write_private_via(&path, &temporary, b"new").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
        assert_eq!(dir.names(), ["cred.json"]);
    }

    #[test]
    fn a_new_file_never_replaces_one_that_is_there() {
        let dir = Dir::new();
        let path = dir.0.join("key");
        write_private_new(&path, b"first").unwrap();
        let refused = write_private_new(&path, b"second").unwrap_err();
        assert_eq!(refused.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read(&path).unwrap(), b"first");
        assert_eq!(dir.names(), ["key"]);
    }

    #[cfg(unix)]
    #[test]
    fn only_the_owner_can_read_what_is_written() {
        use std::os::unix::fs::PermissionsExt;
        let dir = Dir::new();
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let (path, temporary, new) = (dir.0.join("a"), dir.0.join("a.tmp"), dir.0.join("b"));
        // Left over with open permissions: made private before it is used.
        std::fs::write(&temporary, b"").unwrap();
        std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o644)).unwrap();
        write_private_via(&path, &temporary, b"x").unwrap();
        write_private_new(&new, b"x").unwrap();
        assert_eq!((mode(&path), mode(&new)), (0o600, 0o600));
    }
}
