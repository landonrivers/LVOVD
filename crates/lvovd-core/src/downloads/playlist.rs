use super::{DownloadPreview, Profile, options::Choices, provider};
use serde::Serialize;
use serde_json::Value;
use std::{collections::HashSet, time::Duration};
use url::Url;
use uuid::Uuid;

pub(super) const LIMIT: usize = 100;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Playlist {
    pub(super) entries: Vec<Entry>,
    limited: bool,
}

#[derive(Clone, Debug, Serialize)]
pub(super) struct Entry {
    pub(super) id: Uuid,
    pub(super) title: String,
    duration: Option<f64>,
    selectable: bool,
    #[serde(skip)]
    pub(super) source: Option<Url>,
    #[serde(skip)]
    pub(super) filename: String,
}

impl Playlist {
    pub(super) fn from_info(info: &Value, collection: &Url) -> Option<Self> {
        if !info["entries"].is_array()
            && !matches!(info["_type"].as_str(), Some("playlist" | "multi_video"))
        {
            return None;
        }
        let mut seen = HashSet::new();
        let raw = info["entries"].as_array().map(Vec::as_slice).unwrap_or(&[]);
        let entries = raw
            .iter()
            .take(LIMIT)
            .filter(|entry| entry.is_object())
            .enumerate()
            .map(|(index, entry)| {
                let title = provider::text(&entry["title"], 240)
                    .unwrap_or_else(|| format!("Item {}", index + 1));
                let candidate = entry_url(entry, collection);
                let source = candidate.filter(|url| {
                    !provider::restricted(entry)
                        && !matches!(entry["_type"].as_str(), Some("playlist" | "multi_video"))
                        && !entry["entries"].is_array()
                        && seen.insert(url.clone())
                });
                let duration =
                    provider::number(&entry["duration"]).filter(|n| n.is_finite() && *n >= 0.);
                Entry {
                    id: Uuid::new_v4(),
                    filename: provider::filename(&title, entry["id"].as_str()),
                    title,
                    duration,
                    selectable: source.is_some(),
                    source,
                }
            })
            .collect();
        let limited = raw.len() > LIMIT
            || ["playlist_count", "n_entries", "entry_count"]
                .into_iter()
                .any(|key| provider::number(&info[key]).is_some_and(|n| n > LIMIT as f64));
        Some(Self { entries, limited })
    }

    pub(super) fn apply(&self, preview: &mut DownloadPreview) {
        let available = self.entries.iter().any(|entry| entry.selectable);
        let heights = [360, 480, 720, 1080, 1440, 2160];
        preview.profile = Profile::Compatible;
        preview.duration = None;
        preview.can_download = available;
        preview.message = (!available).then(|| "No selectable items in this playlist.".into());
        preview.choices = Choices {
            av: true,
            video: true,
            audio: true,
            compatible_video: true,
            thumbnail: true,
            sponsor: preview.source == "YouTube",
            available,
            heights: heights.into(),
            compatible_heights: heights.into(),
            video_heights: heights.into(),
            compatible_video_heights: heights.into(),
            ..Choices::default()
        };
    }
}

fn entry_url(entry: &Value, collection: &Url) -> Option<Url> {
    let flat = matches!(entry["_type"].as_str(), Some("url" | "url_transparent"))
        || (entry["formats"].is_null() && entry["format_id"].is_null());
    // Generic pages can expose several HTML5 videos. Their webpage URL is
    // the containing page, while the extractor's URL is the individual file.
    let html5 = entry["extractor_key"].as_str() == Some("HTML5MediaEmbed");
    let source = entry["url"].as_str();
    let url = [
        source.filter(|_| html5),
        entry["webpage_url"].as_str(),
        entry["original_url"].as_str(),
        source.filter(|_| flat),
    ]
    .into_iter()
    .flatten()
    .filter_map(|candidate| provider::validate_url(candidate).ok())
    .find(|url| url != collection);
    url.or_else(|| {
        let youtube = ["ie_key", "extractor_key", "extractor"]
            .into_iter()
            .any(|key| {
                entry[key]
                    .as_str()
                    .is_some_and(|name| name.eq_ignore_ascii_case("youtube"))
            });
        let id = entry["id"].as_str().filter(|id| {
            id.len() == 11
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })?;
        youtube.then_some(())?;
        provider::validate_url(&format!("https://www.youtube.com/watch?v={id}")).ok()
    })
}

pub(super) fn courtesy_delay() -> Duration {
    Duration::from_millis(500 + (Uuid::new_v4().as_u128() % 501) as u64)
}
