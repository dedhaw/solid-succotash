//! Pictures in a message to an agent.
//!
//! The app names a picture by its path on this machine: a file the daemon
//! kept for it (`POST /api/fs/drop`, see `fs/drops.rs`), or one in the chat's
//! worktree. No other file is read, whatever the path goes through on its
//! way there. It is checked here, before the agent sees it: the provider
//! refuses a picture it cannot take, and one that is in the conversation
//! would then spoil every message after it.
//!
//! What was sent is copied to `data_dir/agents/images/`. A drop is removed
//! after a week and a file of the worktree changes, but a transcript shows
//! what was said. The transcript holds the path of the copy, never the
//! picture itself. A copy is removed with the last chat that shows it.

use std::collections::HashSet;
use std::fs;
use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use workspace_protocol::agents::{ChatImage, ChatImageRef, ChatItem, ChatItemBody};

use crate::{Error, Result};

/// Most pictures in one message. Above 20 in one request the API holds every
/// picture to a smaller size.
pub const MAX_IMAGES: usize = 20;
/// Largest picture, in bytes. The API's limit is 10 MB in base64, which is
/// four characters for every three bytes.
pub const MAX_IMAGE_BYTES: usize = 7_500_000;
/// Largest picture on either side, in pixels: the API's limit.
pub const MAX_IMAGE_SIDE: u32 = 8000;
/// Most bytes of pictures in one message, so that the request they are part
/// of, and what the agent keeps of it, stays well inside the API's limit.
pub const MAX_MESSAGE_IMAGE_BYTES: usize = 24_000_000;
/// How old a copy that no chat shows is before it is removed.
const SWEEP_AFTER: Duration = Duration::from_secs(24 * 60 * 60);
/// Longest name kept with a picture.
const MAX_NAME_CHARS: usize = 120;

/// A picture as an agent is given it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageData {
    /// `image/png`, `image/jpeg`, `image/gif` or `image/webp`.
    pub media_type: &'static str,
    pub base64: String,
}

/// The pictures of one message, read, checked and copied. The copies are
/// removed again when this is dropped, unless the message was sent
/// ([`Kept::sent`]).
#[derive(Default)]
pub(super) struct Kept {
    images: Vec<ChatImage>,
    data: Vec<ImageData>,
    copies: Vec<PathBuf>,
}

impl Kept {
    /// The message went: its pictures for the transcript and for the agent.
    pub fn sent(mut self) -> (Vec<ChatImage>, Vec<ImageData>) {
        self.copies.clear();
        (
            std::mem::take(&mut self.images),
            std::mem::take(&mut self.data),
        )
    }

    /// What a chat that starts with nothing but pictures is called.
    pub fn first_name(&self) -> Option<&str> {
        self.images.first().map(|image| image.name.as_str())
    }
}

impl Drop for Kept {
    fn drop(&mut self) {
        for copy in &self.copies {
            let _ = fs::remove_file(copy);
        }
    }
}

/// Where the daemon keeps pictures, and where it takes them from.
#[derive(Debug, Clone)]
pub(super) struct Folder {
    /// `data_dir/agents/images`.
    images: PathBuf,
    /// `data_dir/drops`.
    drops: PathBuf,
}

impl Folder {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            images: data_dir.join("agents").join("images"),
            drops: data_dir.join("drops"),
        }
    }

    /// Reads, checks and copies the pictures of a message to a chat in
    /// `worktree`. All or none.
    pub async fn keep(&self, asked: &[ChatImageRef], worktree: &str) -> Result<Kept> {
        if asked.is_empty() {
            return Ok(Kept::default());
        }
        if asked.len() > MAX_IMAGES {
            return Err(Error::Invalid(format!(
                "a message can have at most {MAX_IMAGES} pictures, and this one has {}",
                asked.len()
            )));
        }
        let folder = self.clone();
        let asked = asked.to_vec();
        let worktree = PathBuf::from(worktree);
        tokio::task::spawn_blocking(move || folder.keep_now(&asked, &worktree))
            .await
            .map_err(|_| Error::other("the pictures could not be read"))?
    }

    fn keep_now(&self, asked: &[ChatImageRef], worktree: &Path) -> Result<Kept> {
        let mut kept = Kept::default();
        let mut total = 0;
        for one in asked {
            let name = name_of(one);
            let file = self.allowed(&one.path, &name, worktree)?;
            let bytes = read(&file, &name)?;
            total += bytes.len();
            if total > MAX_MESSAGE_IMAGE_BYTES {
                return Err(Error::Invalid(format!(
                    "the pictures of one message can be {} MB together: send fewer, or smaller ones",
                    MAX_MESSAGE_IMAGE_BYTES / 1_000_000
                )));
            }
            let kind = check(&bytes, &name)?;
            // Sent again (Retry, an earlier message brought back): the same
            // copy serves both messages.
            let copy = if self.is_copy(&file) {
                file
            } else {
                self.copy(&bytes, kind.extension(), &mut kept.copies)?
            };
            kept.images.push(ChatImage {
                path: copy.to_string_lossy().into_owned(),
                name,
                media_type: kind.media_type().to_string(),
                width: kind.width,
                height: kind.height,
            });
            kept.data.push(ImageData {
                media_type: kind.media_type(),
                base64: STANDARD.encode(&bytes),
            });
        }
        Ok(kept)
    }

    /// The file `path` really is, if it is in one of the folders pictures
    /// are taken from.
    fn allowed(&self, path: &str, name: &str, worktree: &Path) -> Result<PathBuf> {
        let asked = Path::new(path);
        if path.contains('\0') || !asked.is_absolute() {
            return Err(Error::Invalid(
                "a picture is named by its absolute path".into(),
            ));
        }
        // Follows links and `..`, so what is checked is what is read.
        let file = asked
            .canonicalize()
            .map_err(|_| Error::NotFound(format!("the picture {name} (add it again)")))?;
        let inside = [&self.drops, &self.images, worktree]
            .into_iter()
            .filter_map(|folder| folder.canonicalize().ok())
            .any(|folder| file.starts_with(folder));
        if !inside {
            return Err(Error::Invalid(format!(
                "{name} is not a file that was added to a message, nor one in this chat's worktree"
            )));
        }
        Ok(file)
    }

    fn is_copy(&self, file: &Path) -> bool {
        self.images
            .canonicalize()
            .is_ok_and(|images| file.parent() == Some(images.as_path()))
    }

    fn copy(&self, bytes: &[u8], extension: &str, copies: &mut Vec<PathBuf>) -> Result<PathBuf> {
        fs::create_dir_all(&self.images)?;
        let id = uuid::Uuid::new_v4().simple();
        let path = self
            .images
            .canonicalize()?
            .join(format!("{id}.{extension}"));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            // Part of a conversation: not for other accounts.
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path)?;
        copies.push(path.clone());
        file.write_all(bytes)?;
        Ok(path)
    }

    /// Removes the copies shown by `gone` (the items of a chat that was
    /// removed) and by none of the chats that are left (`shown`).
    pub fn forget(&self, gone: &HashSet<String>, shown: &HashSet<String>) {
        for path in gone.difference(shown) {
            let path = Path::new(path);
            // Only ever a file of our own, whatever a saved chat says.
            if path.canonicalize().is_ok_and(|file| self.is_copy(&file)) {
                let _ = fs::remove_file(path);
            }
        }
    }

    /// Removes the copies that no chat shows (`shown`: the pictures of every
    /// saved chat): what a crash left, or a message that a long chat no
    /// longer keeps. One made in the day before `now` stays: a daemon that is
    /// just going away may still be saving its chat. They are told apart by
    /// name, so a data folder that was moved loses nothing.
    pub fn sweep<'a>(&self, shown: impl Iterator<Item = &'a str>, now: SystemTime) {
        let Ok(copies) = fs::read_dir(&self.images) else {
            return;
        };
        let shown: HashSet<_> = shown
            .filter_map(|path| Path::new(path).file_name())
            .collect();
        for copy in copies.flatten() {
            let old = copy.metadata().is_ok_and(|about| {
                about.is_file()
                    && about.modified().is_ok_and(|made| {
                        now.duration_since(made).is_ok_and(|age| age >= SWEEP_AFTER)
                    })
            });
            if old && !shown.contains(copy.file_name().as_os_str()) {
                let _ = fs::remove_file(copy.path());
            }
        }
    }
}

/// The paths of every picture in these items.
pub(super) fn paths(items: &[ChatItem]) -> impl Iterator<Item = &str> {
    items
        .iter()
        .flat_map(|item| match &item.body {
            ChatItemBody::User { images, .. } => images.as_slice(),
            _ => &[],
        })
        .map(|image| image.path.as_str())
}

/// What a picture is called: the name it came with, else its file's.
fn name_of(asked: &ChatImageRef) -> String {
    let given = asked.name.as_deref().unwrap_or(&asked.path);
    let last = given.rsplit(['/', '\\']).next().unwrap_or_default();
    let name: String = last
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_NAME_CHARS)
        .collect();
    match name.trim() {
        "" => "picture".to_string(),
        name => name.to_string(),
    }
}

fn read(file: &Path, name: &str) -> Result<Vec<u8>> {
    let too_large = || {
        Error::Invalid(format!(
            "{name} is too large for the agent: a picture can be {:.1} MB",
            MAX_IMAGE_BYTES as f64 / 1_000_000.0
        ))
    };
    let meta = fs::metadata(file)?;
    if !meta.is_file() {
        return Err(Error::Invalid(format!("{name} is not a file")));
    }
    if meta.len() > MAX_IMAGE_BYTES as u64 {
        return Err(too_large());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    // It may have grown since.
    fs::File::open(file)?
        .take(MAX_IMAGE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err(too_large());
    }
    Ok(bytes)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Format {
    Png,
    Jpeg,
    Gif,
    Webp,
}

/// What a picture's own bytes say it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Kind {
    format: Format,
    width: u32,
    height: u32,
}

impl Kind {
    fn media_type(&self) -> &'static str {
        match self.format {
            Format::Png => "image/png",
            Format::Jpeg => "image/jpeg",
            Format::Gif => "image/gif",
            Format::Webp => "image/webp",
        }
    }

    fn extension(&self) -> &'static str {
        match self.format {
            Format::Png => "png",
            Format::Jpeg => "jpg",
            Format::Gif => "gif",
            Format::Webp => "webp",
        }
    }
}

fn check(bytes: &[u8], name: &str) -> Result<Kind> {
    let Some(format) = format_of(bytes) else {
        return Err(Error::Invalid(format!(
            "{name} is not a picture the agent can see: PNG, JPEG, GIF and WebP are"
        )));
    };
    let size = match format {
        Format::Png => png_size(bytes),
        Format::Jpeg => jpeg_size(bytes),
        Format::Gif => gif_size(bytes),
        Format::Webp => webp_size(bytes),
    };
    let Some((width, height)) = size.filter(|(width, height)| *width > 0 && *height > 0) else {
        return Err(Error::Invalid(format!("{name} is damaged")));
    };
    if width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE {
        return Err(Error::Invalid(format!(
            "{name} is {width} x {height} pixels: the agent takes up to {MAX_IMAGE_SIDE} on a side"
        )));
    }
    Ok(Kind {
        format,
        width,
        height,
    })
}

fn format_of(bytes: &[u8]) -> Option<Format> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(Format::Png)
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some(Format::Jpeg)
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(Format::Gif)
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some(Format::Webp)
    } else {
        None
    }
}

/// The number in the bytes at `at`, the most significant first.
fn big(bytes: &[u8], at: usize, count: usize) -> Option<u32> {
    let part = bytes.get(at..at + count)?;
    Some(part.iter().fold(0, |all, byte| all << 8 | u32::from(*byte)))
}

/// The number in the bytes at `at`, the least significant first.
fn little(bytes: &[u8], at: usize, count: usize) -> Option<u32> {
    let part = bytes.get(at..at + count)?;
    let number = |all, byte: &u8| all << 8 | u32::from(*byte);
    Some(part.iter().rev().fold(0, number))
}

fn png_size(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.get(12..16)? != b"IHDR" {
        return None;
    }
    Some((big(bytes, 16, 4)?, big(bytes, 20, 4)?))
}

fn gif_size(bytes: &[u8]) -> Option<(u32, u32)> {
    Some((little(bytes, 6, 2)?, little(bytes, 8, 2)?))
}

fn webp_size(bytes: &[u8]) -> Option<(u32, u32)> {
    match bytes.get(12..16)? {
        b"VP8X" => Some((little(bytes, 24, 3)? + 1, little(bytes, 27, 3)? + 1)),
        b"VP8L" if bytes.get(20) == Some(&0x2f) => {
            let both = little(bytes, 21, 4)?;
            Some(((both & 0x3fff) + 1, (both >> 14 & 0x3fff) + 1))
        }
        b"VP8 " if bytes.get(23..26) == Some(&[0x9d, 0x01, 0x2a]) => Some((
            little(bytes, 26, 2)? & 0x3fff,
            little(bytes, 28, 2)? & 0x3fff,
        )),
        _ => None,
    }
}

/// Walks the segments of a JPEG to the one that says how large it is.
fn jpeg_size(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut at = 2;
    loop {
        if *bytes.get(at)? != 0xff {
            return None;
        }
        // Any number of 0xff may come before a marker.
        while *bytes.get(at)? == 0xff {
            at += 1;
        }
        let marker = bytes[at];
        at += 1;
        match marker {
            // On their own, with nothing after them.
            0x01 | 0xd0..=0xd8 => {}
            // The picture itself, or its end, before any size.
            0x00 | 0xd9 | 0xda => return None,
            0xc0..=0xcf if !matches!(marker, 0xc4 | 0xc8 | 0xcc) => {
                return Some((big(bytes, at + 5, 2)?, big(bytes, at + 3, 2)?));
            }
            _ => {
                let length = big(bytes, at, 2)? as usize;
                if length < 2 {
                    return None;
                }
                at += length;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
        bytes.extend(width.to_be_bytes());
        bytes.extend(height.to_be_bytes());
        bytes.extend([8, 2, 0, 0, 0]);
        bytes
    }

    struct Bench {
        tmp: tempfile::TempDir,
        folder: Folder,
    }

    impl Bench {
        fn new() -> Self {
            let tmp = tempfile::tempdir().unwrap();
            let folder = Folder::new(&tmp.path().join("data"));
            fs::create_dir_all(tmp.path().join("data/drops/one")).unwrap();
            fs::create_dir_all(tmp.path().join("tree")).unwrap();
            Self { tmp, folder }
        }

        fn write(&self, path: &str, bytes: &[u8]) -> String {
            let path = self.tmp.path().join(path);
            fs::write(&path, bytes).unwrap();
            path.to_string_lossy().into_owned()
        }

        async fn keep(&self, paths: &[&str]) -> Result<Kept> {
            let asked: Vec<ChatImageRef> = paths
                .iter()
                .map(|path| ChatImageRef {
                    path: path.to_string(),
                    name: None,
                })
                .collect();
            let tree = self.tmp.path().join("tree");
            self.folder.keep(&asked, tree.to_str().unwrap()).await
        }

        async fn refusal(&self, path: &str) -> String {
            match self.keep(&[path]).await {
                Ok(_) => panic!("{path} was taken"),
                Err(error) => error.to_string(),
            }
        }

        fn copies(&self) -> usize {
            fs::read_dir(self.tmp.path().join("data/agents/images")).map_or(0, Iterator::count)
        }
    }

    #[test]
    fn the_bytes_say_what_a_picture_is_and_how_large() {
        let size = |bytes: &[u8]| {
            let kind = check(bytes, "it").unwrap();
            (kind.media_type(), kind.width, kind.height)
        };
        assert_eq!(size(&png(640, 480)), ("image/png", 640, 480));
        assert_eq!(
            size(b"GIF89a\x40\x01\xf0\x00\0\0\0"),
            ("image/gif", 320, 240)
        );
        // An APP0 segment, a filled marker, then a progressive frame.
        let jpeg = b"\xff\xd8\xff\xe0\x00\x04ab\xff\xff\xc2\x00\x0b\x08\x00\x10\x00\x20\x01";
        assert_eq!(size(jpeg), ("image/jpeg", 32, 16));
        let webp = |chunk: &[u8]| [b"RIFF\0\0\0\0WEBP", chunk].concat();
        assert_eq!(
            size(&webp(b"VP8X\x0a\0\0\0\0\0\0\0\x3f\x01\x00\xef\x00\x00")),
            ("image/webp", 320, 240)
        );
        assert_eq!(
            size(&webp(b"VP8 \0\0\0\0\0\0\0\x9d\x01\x2a\x40\x01\xf0\x00")),
            ("image/webp", 320, 240)
        );
        let lossless = (239u32 << 14 | 319).to_le_bytes();
        let chunk = [b"VP8L\0\0\0\0\x2f".as_slice(), &lossless].concat();
        assert_eq!(size(&webp(&chunk)), ("image/webp", 320, 240));
    }

    #[test]
    fn what_the_provider_would_refuse_is_refused_here() {
        let refusal = |bytes: &[u8]| check(bytes, "it.png").unwrap_err().to_string();
        assert!(refusal(b"<svg/>").contains("PNG, JPEG, GIF and WebP"));
        assert!(refusal(b"").contains("PNG, JPEG, GIF and WebP"));
        assert!(refusal(&png(8001, 10)).contains("8001 x 10"));
        assert!(check(&png(8000, 8000), "it").is_ok());
        // Cut short, or with no size to speak of, wherever it ends.
        for whole in [
            png(5, 5),
            b"\xff\xd8\xff\xe0\x00\x04ab\xff\xc0\x00\x0b\x08\x00\x10\x00\x20".to_vec(),
            b"GIF89a\x40\x01\xf0\x00".to_vec(),
            b"RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0\x3f\x01\x00\xef\x00\x00".to_vec(),
        ] {
            let needed = if whole.starts_with(b"\x89") {
                24
            } else {
                whole.len()
            };
            for end in 0..needed {
                assert!(check(&whole[..end], "it").is_err());
            }
        }
        assert!(refusal(&png(0, 5)).contains("damaged"));
    }

    #[tokio::test]
    async fn a_dropped_picture_and_one_of_the_worktree_are_copied() {
        let bench = Bench::new();
        let dropped = bench.write("data/drops/one/shot.png", &png(4, 3));
        // The bytes decide, not the name.
        let named = bench.write("tree/logo.jpg", &png(2, 2));
        let (images, data) = bench.keep(&[&dropped, &named]).await.unwrap().sent();
        assert_eq!(images[0].name, "shot.png");
        assert_eq!((images[0].width, images[0].height), (4, 3));
        assert_eq!(images[1].media_type, "image/png");
        assert!(images[1].path.ends_with(".png"));
        assert_eq!(data[0].base64, STANDARD.encode(png(4, 3)));
        // The original can go: the copy stays.
        fs::remove_file(&dropped).unwrap();
        assert_eq!(fs::read(&images[0].path).unwrap(), png(4, 3));

        // Sent again: the same copy, which failing to send does not remove.
        let again = bench.keep(&[&images[0].path]).await.unwrap();
        assert_eq!(again.images[0].path, images[0].path);
        drop(again);
        assert_eq!(bench.copies(), 2);
    }

    #[tokio::test]
    async fn a_file_anywhere_else_is_not_read() {
        let bench = Bench::new();
        let secret = bench.write("secret.png", &png(4, 3));
        assert!(bench.refusal(&secret).await.contains("not a file that was"));
        let around = bench.tmp.path().join("data/drops/one/../../../secret.png");
        let around = around.to_str().unwrap().to_string();
        assert!(bench.refusal(&around).await.contains("not a file that was"));
        // A folder whose name only begins the same.
        fs::create_dir_all(bench.tmp.path().join("tree-2")).unwrap();
        let beside = bench.write("tree-2/a.png", &png(4, 3));
        assert!(bench.refusal(&beside).await.contains("not a file that was"));
        #[cfg(unix)]
        {
            let link = bench.tmp.path().join("tree/link.png");
            std::os::unix::fs::symlink(&secret, &link).unwrap();
            let link = link.to_str().unwrap().to_string();
            assert!(bench.refusal(&link).await.contains("not a file that was"));
        }
        assert!(bench.refusal("tree/a.png").await.contains("absolute path"));
        assert!(bench.refusal("/a\0.png").await.contains("absolute path"));
        let gone = bench.tmp.path().join("data/drops/one/gone.png");
        let gone = bench.refusal(gone.to_str().unwrap()).await;
        assert!(gone.contains("gone.png"), "{gone}");
        let folder = bench.tmp.path().join("tree");
        let folder = bench.refusal(folder.to_str().unwrap()).await;
        assert!(folder.contains("not a file"), "{folder}");
        assert_eq!(bench.copies(), 0);
    }

    #[tokio::test]
    async fn too_many_or_too_large_is_refused_and_leaves_nothing_behind() {
        let bench = Bench::new();
        let small = bench.write("tree/small.png", &png(4, 3));
        let many = vec![small.as_str(); MAX_IMAGES + 1];
        assert!(bench.keep(&many).await.is_err());
        assert!(bench.keep(&many[1..]).await.is_ok());

        let mut large = png(4, 3);
        large.resize(MAX_IMAGE_BYTES, 0);
        let full = bench.write("tree/full.png", &large);
        assert!(bench.keep(&[&full]).await.is_ok());
        let four = bench.keep(&[&full, &full, &full, &full]).await.err();
        assert!(four.unwrap().to_string().contains("24 MB together"));
        large.push(0);
        let over = bench.write("tree/over.png", &large);
        // The first of the two was copied by then.
        let refused = bench.keep(&[&small, &over]).await.err().unwrap();
        assert!(refused.to_string().contains("7.5 MB"));
        // Nothing here was sent, so nothing is kept.
        assert_eq!(bench.copies(), 0);
    }

    #[tokio::test]
    async fn a_copy_goes_with_the_last_chat_that_shows_it() {
        let bench = Bench::new();
        let small = bench.write("tree/small.png", &png(4, 3));
        let (images, _) = bench.keep(&[&small, &small]).await.unwrap().sent();
        let set = |paths: &[&str]| paths.iter().map(|path| path.to_string()).collect();
        let (one, two) = (images[0].path.as_str(), images[1].path.as_str());
        // A saved chat that names some other file does not get it removed.
        bench.folder.forget(&set(&[one, two, &small]), &set(&[two]));
        assert!(!Path::new(one).exists());
        assert!(Path::new(two).exists());
        assert!(Path::new(&small).exists());
    }

    #[test]
    fn a_picture_is_called_what_it_was_called() {
        let name = |name: Option<&str>, path: &str| {
            name_of(&ChatImageRef {
                path: path.into(),
                name: name.map(str::to_string),
            })
        };
        assert_eq!(name(None, "/d/ab/Screen Shot.png"), "Screen Shot.png");
        assert_eq!(name(Some("a/b\n.png"), "/d/x.png"), "b.png");
        assert_eq!(name(Some("  "), "/d/x.png"), "picture");
    }
}
