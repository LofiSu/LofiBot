use std::ffi::OsString;
#[cfg(not(unix))]
use std::{io, path::Path};

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum EntryKind {
    Directory,
    File,
    Unsupported,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct DirectoryEntry {
    pub(crate) name: OsString,
    pub(crate) kind: EntryKind,
    pub(crate) modified_at: Option<i64>,
}

#[derive(Debug)]
pub(crate) struct DirectoryPage {
    pub(crate) entries: Vec<DirectoryEntry>,
    pub(crate) has_more: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Preview {
    Text(String),
    Binary,
    TooLarge,
}

#[cfg(unix)]
pub(crate) use unix::{ProjectDirectory, ProjectFiles};

#[cfg(unix)]
mod unix {
    use std::ffi::{OsStr, OsString};
    use std::fs::File;
    use std::io::{self, Read};
    use std::os::unix::ffi::{OsStrExt, OsStringExt};
    use std::path::{Component, Path};

    use rustix::fd::{AsFd, OwnedFd};
    use rustix::fs::{self, AtFlags, Dir, FileType, Mode, OFlags};

    use super::{DirectoryEntry, DirectoryPage, EntryKind, Preview};

    const PAGE_SIZE: usize = 200;
    const PREVIEW_LIMIT: u64 = 512 * 1024;

    const DIRECTORY_FLAGS: OFlags = OFlags::RDONLY
        .union(OFlags::DIRECTORY)
        .union(OFlags::NOFOLLOW)
        .union(OFlags::CLOEXEC);

    pub(crate) struct ProjectFiles {
        root: OwnedFd,
    }

    impl ProjectFiles {
        /// The caller supplies the previously authorized, canonical project path.
        pub(crate) fn open(root: &Path) -> io::Result<Self> {
            let mut components = root.components();
            if components.next() != Some(Component::RootDir) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Expected an absolute project root",
                ));
            }
            let mut folder = fs::open("/", DIRECTORY_FLAGS, Mode::empty())?;
            for component in components {
                let Component::Normal(name) = component else {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "Invalid project root",
                    ));
                };
                folder = open_folder(folder, name)?;
            }
            Ok(Self { root: folder })
        }

        pub(crate) fn directory(&self, relative: &Path) -> io::Result<ProjectDirectory> {
            let parts = relative_parts(relative)?;
            let folder = self.open_directory(&parts)?;
            Ok(ProjectDirectory {
                dir: Dir::read_from(&folder)?,
                folder,
                pending: None,
            })
        }

        pub(crate) fn preview(&self, relative: &Path) -> io::Result<Preview> {
            let parts = relative_parts(relative)?;
            let (file, size) = self.open_regular_file(&parts)?;
            if size > PREVIEW_LIMIT {
                return Ok(Preview::TooLarge);
            }
            let mut bytes = Vec::new();
            file.take(PREVIEW_LIMIT + 1).read_to_end(&mut bytes)?;
            if bytes.len() as u64 > PREVIEW_LIMIT {
                return Ok(Preview::TooLarge);
            }
            if bytes.contains(&0) {
                return Ok(Preview::Binary);
            }
            Ok(match String::from_utf8(bytes) {
                Ok(text) => Preview::Text(text),
                Err(_) => Preview::Binary,
            })
        }

        pub(crate) fn thumbnail(&self, path: &Path) -> Option<String> {
            self.image_pixels(path, 32, true)
        }

        pub(crate) fn image_preview(&self, path: &Path) -> Option<String> {
            self.image_pixels(path, crate::media_preview::SIDE, false)
        }

        pub(crate) fn read_media(&self, path: &Path) -> io::Result<Vec<u8>> {
            const LIMIT: u64 = 2 * 1024 * 1024;
            let extension = path
                .extension()
                .and_then(|value| value.to_str())
                .unwrap_or_default();
            if !matches!(
                extension.to_ascii_lowercase().as_str(),
                "png" | "jpg" | "jpeg"
            ) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Unsupported media type",
                ));
            }
            let (file, size) = self.open_regular_file(&relative_parts(path)?)?;
            if size > LIMIT {
                return Err(io::Error::other("Media exceeds size limit"));
            }
            let mut bytes = Vec::new();
            file.take(LIMIT + 1).read_to_end(&mut bytes)?;
            if bytes.len() as u64 > LIMIT {
                return Err(io::Error::other("Media exceeds size limit"));
            }
            Ok(bytes)
        }

        fn image_pixels(&self, path: &Path, side: usize, crop: bool) -> Option<String> {
            let extension = path.extension()?.to_str()?.to_ascii_lowercase();
            let encoded = self.read_media(path).ok()?;
            let (decoded, width, height, line_size, channels) = match extension.as_str() {
                "png" => Self::decode_png(encoded)?,
                "jpg" | "jpeg" => Self::decode_jpeg(&encoded)?,
                _ => return None,
            };
            let (source_side, origin_x, origin_y) = if crop {
                let size = width.min(height);
                (size, (width - size) / 2, (height - size) / 2)
            } else {
                (width.max(height), 0, 0)
            };
            let target_width = if crop {
                side
            } else {
                (width * side / source_side).max(1)
            };
            let target_height = if crop {
                side
            } else {
                (height * side / source_side).max(1)
            };
            let mut rgba = vec![0; side * side * 4];
            for y in 0..target_height {
                for x in 0..target_width {
                    let target =
                        ((y + (side - target_height) / 2) * side + x + (side - target_width) / 2)
                            * 4;
                    let x = origin_x + x * source_side / side;
                    let y = origin_y + y * source_side / side;
                    let offset = y * line_size + x * channels;
                    let pixel = decoded.get(offset..offset + channels)?;
                    rgba[target..target + 4].copy_from_slice(&match pixel {
                        [gray] => [*gray, *gray, *gray, 255],
                        [gray, alpha] => [*gray, *gray, *gray, *alpha],
                        [r, g, b] => [*r, *g, *b, 255],
                        [r, g, b, a] => [*r, *g, *b, *a],
                        _ => return None,
                    });
                }
            }
            use base64::Engine as _;
            Some(base64::engine::general_purpose::STANDARD.encode(rgba))
        }

        fn decode_png(encoded: Vec<u8>) -> Option<(Vec<u8>, usize, usize, usize, usize)> {
            let mut decoder = png::Decoder::new(std::io::Cursor::new(encoded));
            decoder.set_limits(png::Limits {
                bytes: 16 * 1024 * 1024,
            });
            decoder.set_transformations(png::Transformations::normalize_to_color8());
            let mut reader = decoder.read_info().ok()?;
            let size = reader.output_buffer_size()?;
            if size > 16 * 1024 * 1024 {
                return None;
            }
            let mut decoded = vec![0; size];
            let frame = reader.next_frame(&mut decoded).ok()?;
            Some((
                decoded,
                frame.width as usize,
                frame.height as usize,
                frame.line_size,
                frame.color_type.samples(),
            ))
        }

        fn decode_jpeg(encoded: &[u8]) -> Option<(Vec<u8>, usize, usize, usize, usize)> {
            use zune_core::{bytestream::ZCursor, colorspace::ColorSpace, options::DecoderOptions};
            let options = DecoderOptions::default()
                .set_max_width(2048)
                .set_max_height(2048)
                .jpeg_set_out_colorspace(ColorSpace::RGBA);
            let mut decoder =
                zune_jpeg::JpegDecoder::new_with_options(ZCursor::new(encoded), options);
            decoder.decode_headers().ok()?;
            let info = decoder.info()?;
            let (width, height) = (usize::from(info.width), usize::from(info.height));
            let pixels = decoder.decode().ok()?;
            (pixels.len() == width * height * 4).then_some((pixels, width, height, width * 4, 4))
        }

        pub(crate) fn read_git_link(&self, parts: &[&OsStr]) -> io::Result<Vec<u8>> {
            const LINK_LIMIT: u64 = 16 * 1024;
            let (file, size) = self.open_regular_file(parts)?;
            let mut bytes = Vec::new();
            if size <= LINK_LIMIT {
                file.take(LINK_LIMIT + 1).read_to_end(&mut bytes)?;
                if bytes.len() as u64 <= LINK_LIMIT {
                    return Ok(bytes);
                }
            }
            Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Git metadata link is too large",
            ))
        }

        fn open_regular_file(&self, parts: &[&OsStr]) -> io::Result<(File, u64)> {
            let (name, parents) = parts.split_last().ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidInput, "Expected a relative file path")
            })?;
            let folder = self.open_directory(parents)?;
            let before = fs::statat(&folder, *name, AtFlags::SYMLINK_NOFOLLOW)?;
            if FileType::from_raw_mode(before.st_mode) != FileType::RegularFile {
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    "Only regular project files can be previewed",
                ));
            }
            // NONBLOCK prevents a replacement FIFO from blocking. Verify identity and type on the
            // opened handle before reading, so a leaf exchanged after stat is never previewed.
            let fd = fs::openat(
                &folder,
                *name,
                OFlags::RDONLY
                    | OFlags::NOFOLLOW
                    | OFlags::CLOEXEC
                    | OFlags::NONBLOCK
                    | OFlags::NOCTTY,
                Mode::empty(),
            )?;
            let opened = fs::fstat(&fd)?;
            if FileType::from_raw_mode(opened.st_mode) != FileType::RegularFile
                || (before.st_dev, before.st_ino) != (opened.st_dev, opened.st_ino)
            {
                return Err(io::Error::other("Project file changed while opening"));
            }
            Ok((File::from(fd), opened.st_size as u64))
        }

        fn open_directory(&self, parents: &[&OsStr]) -> io::Result<OwnedFd> {
            let mut folder = open_folder(&self.root, OsStr::new("."))?;
            for name in parents {
                folder = open_folder(folder, name)?;
            }
            Ok(folder)
        }
    }

    pub(crate) struct ProjectDirectory {
        dir: Dir,
        folder: OwnedFd,
        pending: Option<DirectoryEntry>,
    }

    impl ProjectDirectory {
        pub(crate) fn next_page(&mut self) -> io::Result<DirectoryPage> {
            let mut entries = Vec::with_capacity(PAGE_SIZE);
            if let Some(entry) = self.pending.take() {
                entries.push(entry);
            }
            while entries.len() < PAGE_SIZE {
                let Some(entry) = self.read_entry()? else {
                    return Ok(DirectoryPage {
                        entries,
                        has_more: false,
                    });
                };
                entries.push(entry);
            }
            self.pending = self.read_entry()?;
            Ok(DirectoryPage {
                entries,
                has_more: self.pending.is_some(),
            })
        }

        fn read_entry(&mut self) -> io::Result<Option<DirectoryEntry>> {
            for entry in &mut self.dir {
                let entry = entry?;
                let name = entry.file_name().to_bytes();
                if matches!(name, b"." | b"..") {
                    continue;
                }
                let kind = match entry.file_type() {
                    FileType::Directory if valid_part(name) => EntryKind::Directory,
                    FileType::RegularFile if valid_part(name) => EntryKind::File,
                    _ => EntryKind::Unsupported,
                };
                let modified_at = (kind == EntryKind::File)
                    .then(|| {
                        fs::statat(
                            &self.folder,
                            OsStr::from_bytes(name),
                            AtFlags::SYMLINK_NOFOLLOW,
                        )
                        .ok()
                    })
                    .flatten()
                    .filter(|stat| FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile)
                    .map(|stat| stat.st_mtime);
                return Ok(Some(DirectoryEntry {
                    name: OsString::from_vec(name.to_vec()),
                    kind,
                    modified_at,
                }));
            }
            Ok(None)
        }
    }

    fn open_folder(parent: impl AsFd, name: &OsStr) -> io::Result<OwnedFd> {
        Ok(fs::openat(parent, name, DIRECTORY_FLAGS, Mode::empty())?)
    }

    fn relative_parts(relative: &Path) -> io::Result<Vec<&OsStr>> {
        let bytes = relative.as_os_str().as_bytes();
        if bytes.is_empty() {
            return Ok(Vec::new());
        }
        bytes
            .split(|byte| *byte == b'/')
            .map(|part| {
                if !valid_part(part) {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "Invalid project-relative path",
                    ));
                }
                Ok(OsStr::from_bytes(part))
            })
            .collect()
    }

    fn valid_part(bytes: &[u8]) -> bool {
        !matches!(bytes, b"" | b"." | b"..")
            && !bytes.iter().any(|byte| matches!(byte, 0 | b'\\' | b':'))
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::os::unix::fs::symlink;
        use std::os::unix::net::UnixListener;
        use std::path::PathBuf;
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::{env, fs};

        struct TempDir(PathBuf);

        impl TempDir {
            fn new() -> Self {
                static NEXT: AtomicU64 = AtomicU64::new(0);
                let path = env::temp_dir().join(format!(
                    "lofibot-files-{}-{}",
                    std::process::id(),
                    NEXT.fetch_add(1, Ordering::Relaxed)
                ));
                fs::create_dir(&path).unwrap();
                Self(path.canonicalize().unwrap())
            }
        }

        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        #[test]
        fn pages_a_directory_without_restarting_the_iterator() {
            let dir = TempDir::new();
            for index in 0..(PAGE_SIZE + 1) {
                fs::write(dir.0.join(index.to_string()), b"contents").unwrap();
            }
            let files = ProjectFiles::open(&dir.0).unwrap();
            let mut root = files.directory(Path::new("")).unwrap();
            let first = root.next_page().unwrap();
            let second = root.next_page().unwrap();
            assert_eq!(first.entries.len(), PAGE_SIZE);
            assert!(first.has_more);
            assert_eq!(second.entries.len(), 1);
            assert!(!second.has_more);
            assert!(!first.entries.contains(&second.entries[0]));
            assert!(root.next_page().unwrap().entries.is_empty());
        }

        #[test]
        fn distinguishes_text_binary_and_large_content() {
            let dir = TempDir::new();
            fs::create_dir(dir.0.join("src")).unwrap();
            fs::write(dir.0.join("src/chat.txt"), "聊天").unwrap();
            fs::write(dir.0.join("invalid-utf8"), [0xff, 0xfe]).unwrap();
            fs::write(dir.0.join("nul"), b"a\0b").unwrap();
            File::create(dir.0.join("large"))
                .unwrap()
                .set_len(PREVIEW_LIMIT + 1)
                .unwrap();
            let files = ProjectFiles::open(&dir.0).unwrap();
            assert_eq!(
                files.preview(Path::new("src/chat.txt")).unwrap(),
                Preview::Text("聊天".into())
            );
            assert_eq!(
                files.preview(Path::new("invalid-utf8")).unwrap(),
                Preview::Binary
            );
            assert_eq!(files.preview(Path::new("nul")).unwrap(), Preview::Binary);
            assert_eq!(
                files.preview(Path::new("large")).unwrap(),
                Preview::TooLarge
            );
        }

        #[test]
        fn rejects_paths_links_and_non_regular_files() {
            let root = TempDir::new();
            let outside = TempDir::new();
            fs::write(outside.0.join("secret"), b"secret").unwrap();
            symlink(&outside.0, root.0.join("directory-link")).unwrap();
            symlink(outside.0.join("secret"), root.0.join("file-link")).unwrap();
            let _socket = UnixListener::bind(root.0.join("socket")).unwrap();
            fs::write(root.0.join("regular"), b"regular").unwrap();
            let files = ProjectFiles::open(&root.0).unwrap();
            for name in [
                "",
                "/secret",
                "directory/../secret",
                "directory/./secret",
                "directory//secret",
                "directory/secret/",
                "C:secret",
                "C:\\secret",
            ] {
                assert_eq!(
                    files.preview(Path::new(name)).unwrap_err().kind(),
                    io::ErrorKind::InvalidInput
                );
            }
            for name in ["directory-link/secret", "file-link", "socket"] {
                assert!(files.preview(Path::new(name)).is_err());
            }
            assert!(files.directory(Path::new("directory-link")).is_err());
            assert!(ProjectFiles::open(&root.0.join("directory-link")).is_err());
            let page = files.directory(Path::new("")).unwrap().next_page().unwrap();
            assert_eq!(page.entries.len(), 4);
            for entry in page.entries {
                if entry.name == "regular" {
                    assert_eq!(entry.kind, EntryKind::File);
                    assert!(entry.modified_at.is_some());
                } else {
                    assert_eq!(entry.kind, EntryKind::Unsupported);
                    assert_eq!(entry.modified_at, None);
                }
            }
        }

        #[test]
        fn thumbnails_are_bounded_and_stay_inside_the_project() {
            let root = TempDir::new();
            let png = include_bytes!("../../assets/lofibot.png");
            fs::write(root.0.join("sample.png"), png).unwrap();
            symlink(root.0.join("sample.png"), root.0.join("link.png")).unwrap();
            let files = ProjectFiles::open(&root.0).unwrap();
            assert_eq!(
                files.thumbnail(Path::new("sample.png")).unwrap().len(),
                5464
            );
            assert!(files.thumbnail(Path::new("link.png")).is_none());
            let preview = files.image_preview(Path::new("sample.png")).unwrap();
            assert_eq!(preview.len(), 768 * 1024);
            assert!(files.image_preview(Path::new("link.png")).is_none());
            assert_eq!(files.read_media(Path::new("sample.png")).unwrap(), png);
            assert!(files.read_media(Path::new("link.png")).is_err());
        }

        #[test]
        fn keeps_the_original_handle_when_the_project_path_is_replaced() {
            let parent = TempDir::new();
            let root = parent.0.join("project");
            let moved = parent.0.join("moved");
            let outside = TempDir::new();
            fs::create_dir(&root).unwrap();
            fs::write(root.join("file"), b"original").unwrap();
            fs::write(outside.0.join("file"), b"outside").unwrap();
            let files = ProjectFiles::open(&root).unwrap();
            fs::rename(&root, moved).unwrap();
            symlink(&outside.0, &root).unwrap();
            assert_eq!(
                files.preview(Path::new("file")).unwrap(),
                Preview::Text("original".into())
            );
            assert!(ProjectFiles::open(&root).is_err());
        }
    }
}

#[cfg(not(unix))]
pub(crate) struct ProjectFiles;

#[cfg(not(unix))]
pub(crate) struct ProjectDirectory;

#[cfg(not(unix))]
impl ProjectFiles {
    pub(crate) fn open(_: &Path) -> io::Result<Self> {
        Err(unsupported())
    }

    pub(crate) fn directory(&self, _: &Path) -> io::Result<ProjectDirectory> {
        Err(unsupported())
    }

    pub(crate) fn read_media(&self, _: &Path) -> io::Result<Vec<u8>> {
        Err(unsupported())
    }

    pub(crate) fn image_preview(&self, _: &Path) -> Option<String> {
        None
    }

    pub(crate) fn thumbnail(&self, _: &Path) -> Option<String> {
        None
    }

    pub(crate) fn preview(&self, _: &Path) -> io::Result<Preview> {
        Err(unsupported())
    }
}

#[cfg(not(unix))]
impl ProjectDirectory {
    pub(crate) fn next_page(&mut self) -> io::Result<DirectoryPage> {
        Err(unsupported())
    }
}

#[cfg(not(unix))]
fn unsupported() -> io::Error {
    io::Error::new(
        io::ErrorKind::Unsupported,
        "Project files are unavailable on this platform",
    )
}
