//! Rust owns the reviewed source, worker, temporary result and saved-file receipt.
mod artwork;
mod editor;
pub use editor::{EditorAcquisition, EditorSourceOptions};
mod history;
pub use history::HistoryPage;
#[cfg(test)]
mod fixture_tests;
mod options;
mod outputs;
mod playlist;
pub use playlist::Playlist;
pub(crate) use playlist::courtesy_pause;
mod provider;
use crate::export::destination_id;
pub use options::DownloadOptions;
use options::{Choices, Plan};
use outputs::PreparedFile;
#[cfg(test)]
mod tests;

use crate::{
    AppError, Result, export,
    owned_file::Seal,
    process::{CancellationToken, Request, Supervisor},
    tools::Tools,
};
use serde::Serialize;
use std::{
    collections::{BTreeSet, HashMap, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime},
};
use tempfile::TempDir;
use tokio::sync::{OnceCell, OwnedSemaphorePermit, Semaphore, watch};
use tokio_util::task::TaskTracker;
use url::Url;
use uuid::Uuid;

const TTL: Duration = Duration::from_secs(60 * 60);
const CACHE_SIZE: usize = 32;
const QUEUE_PAGE_SIZE: usize = 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Profile {
    Compatible,
    Maximum,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadPreview {
    pub preview_id: Uuid,
    pub title: String,
    pub source: String,
    pub filename: String,
    pub duration: Option<f64>,
    pub profile: Profile,
    pub can_download: bool,
    pub choices: Choices,
    pub message: Option<String>,
    pub artwork: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playlist: Option<Playlist>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub percent: Option<f64>,
    pub speed: Option<f64>,
    pub eta: Option<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DownloadStatus {
    Queued,
    Downloading,
    Processing,
    Saving,
    Saved,
    SaveFailed,
    Failed,
    Cancelling,
    Cancelled,
}
use DownloadStatus::*;

#[derive(Clone, Debug, Serialize)]
pub struct SavedFile {
    pub name: String,
    pub folder: String,
    pub video: bool,
}

pub struct SavedVideo {
    pub(crate) path: PathBuf,
    pub(crate) seal: Seal,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadJob {
    pub job_id: Uuid,
    pub title: String,
    pub filename: String,
    pub destination: String,
    pub status: DownloadStatus,
    pub progress: Option<DownloadProgress>,
    pub error: Option<String>,
    pub saved_name: Option<String>,
    pub saved_files: Vec<SavedFile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playlist_id: Option<Uuid>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadSnapshot {
    pub revision: u64,
    pub jobs: Vec<DownloadJob>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadPage {
    pub revision: u64,
    pub history_revision: u64,
    pub failures: u64,
    pub page: usize,
    pub page_size: usize,
    pub total: usize,
    pub jobs: Vec<DownloadJob>,
}

struct Reviewed {
    preview: DownloadPreview,
    url: Url,
    time: Instant,
}
struct Prepared {
    _directory: Arc<TempDir>,
    files: Vec<PreparedFile>,
    missing_extras: BTreeSet<String>,
}
struct PlaylistHistory {
    title: String,
    request: history::HistoryRequest,
}
struct Job {
    view: DownloadJob,
    url: Url,
    plan: Plan,
    destination: PathBuf,
    directory_id: (u64, u64),
    cancel: CancellationToken,
    prepared: Option<Arc<Prepared>>,
    exported: Vec<(PathBuf, Seal)>,
    updated: Instant,
    pause_before: bool,
    playlist_history: Option<Arc<PlaylistHistory>>,
}
pub(crate) type SourceTurn = Arc<OwnedSemaphorePermit>;

impl Job {
    fn cancel_before_start(&mut self, note: &str) -> history::Entry {
        self.view.status = Cancelled;
        self.view.error = Some(note.into());
        self.updated = Instant::now();
        self.cancel.cancel();
        self.history_entry(history::HistoryStatus::Cancelled, Some(note.into()))
    }

    fn history_entry(
        &self,
        status: history::HistoryStatus,
        explanation: Option<String>,
    ) -> history::Entry {
        let (title, request) = match &self.playlist_history {
            Some(batch) => (batch.title.clone(), batch.request.clone()),
            None => (
                self.view.title.clone(),
                history::HistoryRequest {
                    url: self.url.to_string(),
                    options: DownloadOptions {
                        profile: Some(self.plan.profile),
                        ..self.plan.options.clone()
                    },
                    playlist_items: None,
                },
            ),
        };
        (
            history::HistoryRecord {
                id: self.view.playlist_id.unwrap_or(self.view.job_id),
                title,
                reuse: Some(request),
                saved_at: SystemTime::UNIX_EPOCH
                    .elapsed()
                    .unwrap_or_default()
                    .as_secs(),
                filenames: self
                    .view
                    .saved_files
                    .iter()
                    .map(|file| file.name.clone())
                    .collect(),
                outcomes: vec![history::HistoryOutcome {
                    job_id: self.view.job_id,
                    title: self.view.title.clone(),
                    status,
                    explanation,
                }],
            },
            self.exported
                .iter()
                .map(|(path, seal)| history::ExportReceipt {
                    path: path.clone(),
                    seal: seal.clone(),
                })
                .collect(),
        )
    }
}
type PreviewCell = Arc<OnceCell<Result<DownloadPreview>>>;
struct PreviewWaiter<'a> {
    owner: &'a Downloads,
    url: &'a Url,
    cell: PreviewCell,
}
impl Drop for PreviewWaiter<'_> {
    fn drop(&mut self) {
        let mut state = self.owner.state.lock().unwrap();
        if state
            .pending
            .get(self.url)
            .is_some_and(|c| Arc::ptr_eq(c, &self.cell))
            && (self.cell.initialized() || Arc::strong_count(&self.cell) == 2)
        {
            state.pending.remove(self.url);
        }
    }
}
#[derive(Default)]
struct State {
    revision: u64,
    history_revision: u64,
    failures: u64,
    jobs: Vec<Job>,
    reviews: VecDeque<Reviewed>,
    pending: HashMap<Url, PreviewCell>,
    worker: bool,
    closing: bool,
}

impl State {
    fn reviewed(&self, preview_id: Uuid) -> Result<&Reviewed> {
        if self.closing {
            return Err(closed());
        }
        self.reviews
            .iter()
            .find(|r| r.preview.preview_id == preview_id && r.time.elapsed() < TTL)
            .ok_or_else(|| {
                AppError::new(
                    "PREVIEW_EXPIRED",
                    "Preview this URL again to use the source.",
                )
            })
    }
}

pub struct Downloads {
    state: Mutex<State>,
    tools: Tools,
    root: TempDir,
    source: Arc<Semaphore>,
    supervisor: Supervisor,
    channel: watch::Sender<u64>,
    cancel: CancellationToken,
    tasks: TaskTracker,
    history: Arc<history::CompletedHistory>,
}

fn closed() -> AppError {
    AppError::new("DOWNLOAD_CLOSING", "The application is closing.")
}
fn missing() -> AppError {
    AppError::new("DOWNLOAD_GONE", "This download is no longer available.")
}
fn cancelled() -> AppError {
    AppError::new("CANCELLED", "Download cancelled.")
}
fn directory_error() -> AppError {
    AppError::new(
        "DOWNLOAD_STORAGE",
        "Could not create a temporary download folder. Check available storage.",
    )
}
pub(crate) fn provider_error(stderr: &[u8]) -> AppError {
    static URL: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r#"https?://[^\s<>"']+"#).unwrap());
    static RATE_LIMIT: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"\b(?:http(?: error| status(?: code)?)?[: ]+429\b|too many requests\b|rate[ -]limit(?:ed|ing)?\b)").unwrap()
    });
    let diagnostic = String::from_utf8_lossy(stderr).to_ascii_lowercase();
    let text = diagnostic
        .lines()
        .rev()
        .find(|line| line.trim_start().starts_with("error:"))
        .unwrap_or(&diagnostic);
    let text = URL.replace_all(text, "");
    let (code, message) = if RATE_LIMIT.is_match(&text) {
        let reason = if text.contains("subtitle") || text.contains("caption") {
            "The source limited requests for captions. Choose creator subtitles or a language ending in -orig if available, or wait before retrying."
        } else {
            "The source reported too many requests. Wait before retrying."
        };
        ("PROVIDER_LIMIT", reason)
    } else if text.contains("private")
        || text.contains("sign in")
        || text.contains("403")
        || text.contains("drm")
        || text.contains("login")
    {
        (
            "PROVIDER_ACCESS",
            "The source denied access. Check the URL and whether the media is publicly available.",
        )
    } else if text.contains("requested format") {
        (
            "PROVIDER_FORMAT",
            "The reviewed format is no longer available. Preview this URL again.",
        )
    } else if text.contains("unsupported url")
        || text.contains("404")
        || text.contains("unavailable")
    {
        (
            "PROVIDER_UNAVAILABLE",
            "The provider could not find supported media at this URL. Check the link.",
        )
    } else if text.contains("no space left") || text.contains("disk full") {
        (
            "DOWNLOAD_STORAGE",
            "Temporary storage is full. Free space before starting another download.",
        )
    } else if text.contains("timed out")
        || text.contains("unable to download")
        || text.contains("connection refused")
    {
        (
            "PROVIDER_NETWORK",
            "Could not reach the source. Check the connection and try Preview again.",
        )
    } else {
        (
            "PROVIDER_FAILED",
            "The provider could not complete this request. Check Runtime status or try Preview again.",
        )
    };
    AppError::new(code, message)
}

impl Downloads {
    pub fn new(parent: &Path, tools: Tools) -> Result<Arc<Self>> {
        Self::initialize(parent, tools, history::CompletedHistory::default())
    }
    pub fn with_history(parent: &Path, tools: Tools, path: PathBuf) -> Result<Arc<Self>> {
        Self::initialize(parent, tools, history::CompletedHistory::new(path))
    }
    fn initialize(
        parent: &Path,
        tools: Tools,
        history: history::CompletedHistory,
    ) -> Result<Arc<Self>> {
        std::fs::create_dir_all(parent).map_err(|_| directory_error())?;
        let root = tempfile::Builder::new()
            .prefix("downloads-")
            .tempdir_in(parent)
            .map_err(|_| directory_error())?;
        Ok(Arc::new(Self {
            state: Default::default(),
            tools,
            root,
            source: Arc::new(Semaphore::new(1)),
            supervisor: Default::default(),
            channel: watch::channel(0).0,
            cancel: Default::default(),
            tasks: TaskTracker::new(),
            history: Arc::new(history),
        }))
    }
    pub fn history_page(&self, limit: usize) -> Result<HistoryPage> {
        self.history.page(limit)
    }
    pub fn history_export(&self, id: Uuid, index: usize) -> Result<PathBuf> {
        self.history.exported_file(id, index)
    }
    pub fn remove_history(&self, id: Option<Uuid>) -> Result<()> {
        self.history.remove(id)
    }
    pub fn snapshot(&self) -> DownloadSnapshot {
        let state = self.state.lock().unwrap();
        DownloadSnapshot {
            revision: state.revision,
            jobs: state.jobs.iter().map(|j| j.view.clone()).collect(),
        }
    }
    pub fn page(&self, requested: usize) -> DownloadPage {
        let state = self.state.lock().unwrap();
        let visible = state.jobs.iter().filter(|job| job.view.status != Failed);
        let total = visible.clone().count();
        let page = requested.min(total.saturating_sub(1) / QUEUE_PAGE_SIZE);
        DownloadPage {
            revision: state.revision,
            history_revision: state.history_revision,
            failures: state.failures,
            page,
            page_size: QUEUE_PAGE_SIZE,
            total,
            jobs: visible
                .skip(page * QUEUE_PAGE_SIZE)
                .take(QUEUE_PAGE_SIZE)
                .map(|job| job.view.clone())
                .collect(),
        }
    }
    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.channel.subscribe()
    }
    fn publish(&self, state: &mut State) {
        state.revision += 1;
        self.channel.send_replace(state.revision);
    }
    pub fn needs_quit_confirmation(&self) -> bool {
        let state = self.state.lock().unwrap();
        !state.pending.is_empty()
            || state
                .jobs
                .iter()
                .any(|j| !matches!(j.view.status, Saved | Failed | Cancelled))
    }
    pub async fn preview(&self, url: String) -> Result<DownloadPreview> {
        let url = provider::validate_url(&url)?;
        let cell = {
            let mut state = self.state.lock().unwrap();
            if state.closing {
                return Err(closed());
            }
            if state.pending.len() >= CACHE_SIZE && !state.pending.contains_key(&url) {
                return Err(AppError::new(
                    "PREVIEW_BUSY",
                    "Wait for the current previews to finish.",
                ));
            }
            state.pending.entry(url.clone()).or_default().clone()
        };
        let waiter = PreviewWaiter {
            owner: self,
            url: &url,
            cell,
        };
        waiter
            .cell
            .get_or_init(|| async {
                let permit = tokio::select! {
                    biased;
                    _ = self.cancel.cancelled() => return Err(closed()),
                    result = self.source.clone().acquire_owned() => result.map_err(|_|closed())?,
                };
                let args = provider::preview_args(&self.tools, &url, true)?;
                let output = self
                    .supervisor
                    .run_provider_owned(
                        Request {
                            executable: &self.tools.ytdlp,
                            args: &args,
                            deadline: Duration::from_secs(120),
                            diagnostic_limit: 20 * 1024 * 1024,
                            cancel: &self.cancel,
                        },
                        self.root.path(),
                        permit,
                    )
                    .await?;
                let (mut view, candidate) = provider::metadata(&output.stdout, &url)?;
                if let Some(candidate) = candidate {
                    view.artwork = tokio::select! {
                        biased;
                        _ = self.cancel.cancelled() => return Err(closed()),
                        image = artwork::fetch(&candidate, url.as_str()) => image,
                    };
                }
                let mut state = self.state.lock().unwrap();
                if state.closing {
                    return Err(closed());
                }
                state.reviews.retain(|r| r.time.elapsed() < TTL);
                if state.reviews.len() == CACHE_SIZE {
                    state.reviews.pop_front();
                }
                state.reviews.push_back(Reviewed {
                    url: url.clone(),
                    preview: view.clone(),
                    time: Instant::now(),
                });
                Ok(view)
            })
            .await
            .clone()
    }
    pub fn enqueue(self: &Arc<Self>, preview_id: Uuid, destination: PathBuf) -> Result<Vec<Uuid>> {
        self.enqueue_options(preview_id, destination, DownloadOptions::default())
    }
    pub fn enqueue_options(
        self: &Arc<Self>,
        preview_id: Uuid,
        destination: PathBuf,
        options: DownloadOptions,
    ) -> Result<Vec<Uuid>> {
        self.enqueue_selected(preview_id, destination, options, Vec::new())
    }
    pub fn enqueue_selected(
        self: &Arc<Self>,
        preview_id: Uuid,
        destination: PathBuf,
        options: DownloadOptions,
        entry_ids: Vec<Uuid>,
    ) -> Result<Vec<Uuid>> {
        let directory_id = destination_id(&destination)?;
        let mut state = self.state.lock().unwrap();
        let review = state.reviewed(preview_id)?;
        let plan = options.plan(&review.preview)?;
        let (sources, playlist_history) = if let Some(playlist) = &review.preview.playlist {
            let entries = playlist.selected(&entry_ids)?;
            let playlist_items = entries
                .iter()
                .filter_map(|entry| entry.history_key.clone())
                .collect();
            let sources = entries
                .into_iter()
                .map(|entry| {
                    (
                        entry
                            .source
                            .clone()
                            .expect("selected entries have a source"),
                        entry.title.clone(),
                        entry.filename.clone(),
                    )
                })
                .collect();
            let batch = Arc::new(PlaylistHistory {
                title: review.preview.title.clone(),
                request: history::HistoryRequest {
                    url: review.url.to_string(),
                    options: DownloadOptions {
                        profile: Some(plan.profile),
                        ..plan.options.clone()
                    },
                    playlist_items: Some(playlist_items),
                },
            });
            (sources, Some(batch))
        } else {
            if !entry_ids.is_empty() {
                return Err(playlist::invalid_selection());
            }
            (
                vec![(
                    review.url.clone(),
                    review.preview.title.clone(),
                    review.preview.filename.clone(),
                )],
                None,
            )
        };
        let playlist_id = playlist_history.as_ref().map(|_| Uuid::new_v4());
        let mut admitted = Vec::with_capacity(sources.len());
        for (index, (url, title, filename)) in sources.into_iter().enumerate() {
            let mut plan = plan.clone();
            plan.stem = filename.trim_end_matches(".mp4").to_owned();
            let job_id = Uuid::new_v4();
            admitted.push(job_id);
            state.jobs.push(Job {
                view: DownloadJob {
                    job_id,
                    title,
                    filename: plan.review_name(),
                    destination: destination.display().to_string(),
                    status: Queued,
                    progress: None,
                    error: None,
                    saved_name: None,
                    saved_files: Vec::new(),
                    playlist_id,
                },
                url,
                plan,
                destination: destination.clone(),
                directory_id,
                cancel: self.cancel.child_token(),
                prepared: None,
                exported: Vec::new(),
                updated: Instant::now(),
                pause_before: index > 0,
                playlist_history: playlist_history.clone(),
            });
        }
        if !state.worker {
            state.worker = true;
            self.tasks.spawn(self.clone().work());
        }
        self.publish(&mut state);
        Ok(admitted)
    }
    fn update(&self, id: Uuid, update: impl FnOnce(&mut Job)) {
        let mut state = self.state.lock().unwrap();
        if let Some(job) = state.jobs.iter_mut().find(|j| j.view.job_id == id) {
            update(job);
            job.updated = Instant::now();
            self.publish(&mut state);
        }
    }
    async fn persist_history(&self, entries: Vec<history::Entry>) {
        if entries.is_empty() {
            return;
        }
        let history = self.history.clone();
        let _ = tokio::task::spawn_blocking(move || history.record_many(entries)).await;
        let mut state = self.state.lock().unwrap();
        state.history_revision += 1;
        self.publish(&mut state);
    }
    async fn work(self: Arc<Self>) {
        let mut playlist_turn: Option<(Uuid, SourceTurn)> = None;
        loop {
            let (id, url, plan, cancel, playlist_id, pause_before) = {
                let mut state = self.state.lock().unwrap();
                let next = state.jobs.iter().find(|j| j.view.status == Queued);
                let Some(j) = next.filter(|_| !state.closing) else {
                    state.worker = false;
                    break;
                };
                (
                    j.view.job_id,
                    j.url.clone(),
                    j.plan.clone(),
                    j.cancel.clone(),
                    j.view.playlist_id,
                    j.pause_before,
                )
            };
            if playlist_turn
                .as_ref()
                .is_some_and(|(batch, _)| Some(*batch) != playlist_id)
            {
                playlist_turn = None;
            }
            let prepared = async {
                let turn = if let Some((_, turn)) = &playlist_turn {
                    turn.clone()
                } else {
                    let turn = self.source_turn(&cancel).await?;
                    if let Some(batch) = playlist_id {
                        playlist_turn = Some((batch, turn.clone()));
                    }
                    turn
                };
                if pause_before && !courtesy_pause(&cancel).await {
                    return Err(cancelled());
                }
                self.acquire(id, url, plan, &cancel, playlist_id.is_some(), turn)
                    .await
            }
            .await;
            let mut entries = Vec::new();
            let to_save = {
                let mut state = self.state.lock().unwrap();
                let job = state.jobs.iter_mut().find(|j| j.view.job_id == id).unwrap();
                let target = match prepared {
                    Ok(result) if !cancel.is_cancelled() => {
                        job.view.status = Saving;
                        let result = Arc::new(result);
                        job.prepared = Some(result.clone());
                        Some((result, job.destination.clone(), job.directory_id))
                    }
                    outcome if job.view.status != Cancelled => {
                        let (status, history_status, explanation) = match outcome {
                            Err(error) if !cancel.is_cancelled() => {
                                (Failed, history::HistoryStatus::Failed, error.message)
                            }
                            _ => (
                                Cancelled,
                                history::HistoryStatus::Cancelled,
                                cancelled().message,
                            ),
                        };
                        job.view.status = status;
                        job.view.error = Some(explanation.clone());
                        entries.push(job.history_entry(history_status, Some(explanation)));
                        None
                    }
                    // A queued cancellation already recorded this item.
                    _ => None,
                };
                job.updated = Instant::now();
                if job.view.status == Failed {
                    state.failures += 1;
                }
                if target.is_none()
                    && let Some(playlist_id) = playlist_id
                {
                    self.stop_playlist(
                        &mut state,
                        playlist_id,
                        "Playlist stopped before this item.",
                        &mut entries,
                    );
                }
                if playlist_id.is_some()
                    && !state
                        .jobs
                        .iter()
                        .any(|job| job.view.playlist_id == playlist_id && job.view.status == Queued)
                {
                    playlist_turn = None;
                }
                self.publish(&mut state);
                target
            };
            self.persist_history(entries).await;
            if let Some((result, destination, directory_id)) = to_save {
                self.save(id, result, destination, directory_id).await;
            }
            self.expire_later(id);
        }
    }
    pub(crate) async fn source_turn(&self, cancel: &CancellationToken) -> Result<SourceTurn> {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(cancelled()),
            _ = self.cancel.cancelled() => Err(closed()),
            result = self.source.clone().acquire_owned() => result.map(Arc::new).map_err(|_| closed()),
        }
    }

    async fn acquire(
        self: &Arc<Self>,
        id: Uuid,
        url: Url,
        plan: Plan,
        cancel: &CancellationToken,
        batch: bool,
        permit: SourceTurn,
    ) -> Result<Prepared> {
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        self.update(id, |j| {
            if j.view.status == Queued {
                j.view.status = Downloading;
            }
        });
        let dir = Arc::new(
            tempfile::Builder::new()
                .prefix("job-")
                .tempdir_in(self.root.path())
                .map_err(|_| directory_error())?,
        );
        let permit = Arc::new(permit);
        self.revalidate_selection(
            &url,
            &plan,
            cancel,
            dir.path(),
            (permit.clone(), dir.clone()),
        )
        .await?;
        let mut files = Vec::new();
        let mut missing_extras = BTreeSet::new();
        for (index, section) in plan.sections.iter().enumerate() {
            let task = dir.path().join(index.to_string());
            tokio::fs::create_dir(&task)
                .await
                .map_err(|_| directory_error())?;
            let args = provider::acquire_args(&self.tools, &url, &plan, section, &task, batch)?;
            let manager = self.clone();
            let mut lines = provider::ProgressLines::default();
            self.supervisor
                .run_provider_stream_owned(
                    Request {
                        executable: &self.tools.ytdlp,
                        args: &args,
                        deadline: Duration::from_secs(86400),
                        diagnostic_limit: 256 * 1024,
                        cancel,
                    },
                    dir.path(),
                    move |bytes| {
                        lines.feed(bytes, |progress| {
                            manager.update(id, |j| {
                                if matches!(j.view.status, Downloading | Processing) {
                                    j.view.status = if progress.is_some() {
                                        Downloading
                                    } else {
                                        Processing
                                    };
                                    if progress.is_some() {
                                        j.view.progress = progress;
                                    }
                                }
                            });
                        })
                    },
                    (permit.clone(), dir.clone()),
                )
                .await?;
            if cancel.is_cancelled() {
                return Err(cancelled());
            }
            self.update(id, |j| {
                if j.view.status == Downloading {
                    j.view.status = Processing;
                }
            });
            let section_files = outputs::collect(
                &self.tools,
                &self.supervisor,
                &plan,
                section,
                &task,
                dir.clone(),
                cancel,
            )
            .await?;
            missing_extras.extend(outputs::missing_extras(
                &plan.options,
                section_files.iter().map(|file| file.suffix.as_str()),
            ));
            files.extend(section_files);
        }
        Ok(Prepared {
            _directory: dir,
            files,
            missing_extras,
        })
    }

    async fn revalidate_selection<G: Send + 'static>(
        &self,
        url: &Url,
        plan: &Plan,
        cancel: &CancellationToken,
        temp: &Path,
        guard: G,
    ) -> Result<()> {
        if plan.selected.is_empty()
            && !matches!(plan.options.range, options::Range::Chapters { .. })
        {
            return Ok(());
        }
        let args = provider::preview_args(&self.tools, url, false)?;
        let output = self
            .supervisor
            .run_provider_owned(
                Request {
                    executable: &self.tools.ytdlp,
                    args: &args,
                    deadline: Duration::from_secs(120),
                    diagnostic_limit: 20 * 1024 * 1024,
                    cancel,
                },
                temp,
                guard,
            )
            .await?;
        let (fresh, _) = provider::metadata(&output.stdout, url)?;
        plan.revalidate(&fresh)
    }
    async fn save(
        &self,
        id: Uuid,
        result: Arc<Prepared>,
        target: PathBuf,
        directory_id: (u64, u64),
    ) {
        let already_saved = self
            .state
            .lock()
            .unwrap()
            .jobs
            .iter()
            .find(|j| j.view.job_id == id)
            .map_or(0, |j| j.exported.len());
        for index in already_saved..result.files.len() {
            let worker_result = result.clone();
            let mp4 = result.files[index].suffix == "mp4";
            let target = target.join(&result.files[index].name);
            let receipt = tokio::task::spawn_blocking(move || {
                let item = &worker_result.files[index];
                export::save_download(&item.path, &item.seal, &target, &item.suffix, || {
                    if target.parent().and_then(|p| destination_id(p).ok()) != Some(directory_id) {
                        return Err(AppError::new(
                            "DESTINATION_CHANGED",
                            "The output folder changed or disconnected. Choose a folder and retry saving.",
                        ));
                    }
                    Ok(())
                })
            })
            .await
            .map_err(|_| AppError::new("SAVE_FAILED", "Saving was interrupted. Retry saving the remaining files."))
            .and_then(|receipt| receipt);
            match receipt {
                Ok((path, seal)) => self.update(id, |job| {
                    let name = path
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned();
                    if job.exported.is_empty() {
                        job.view.saved_name = Some(name.clone());
                    }
                    job.view.saved_files.push(SavedFile {
                        name,
                        folder: job.view.destination.clone(),
                        video: matches!(
                            job.plan.options.content,
                            options::Content::Av | options::Content::Video
                        ) && mp4,
                    });
                    job.exported.push((path, seal));
                }),
                Err(err) => {
                    self.finish_save(id, &result, Some(err.message)).await;
                    return;
                }
            }
        }
        self.finish_save(id, &result, None).await;
    }
    async fn finish_save(&self, id: Uuid, result: &Prepared, mut error: Option<String>) {
        let (status, history_status) = if error.is_some() {
            (SaveFailed, history::HistoryStatus::SaveFailed)
        } else {
            (Saved, history::HistoryStatus::Saved)
        };
        if !result.missing_extras.is_empty() {
            let missing = result
                .missing_extras
                .iter()
                .cloned()
                .collect::<Vec<_>>()
                .join(", ");
            let message =
                format!("Missing from this download: {missing}. Check Extras in Preview.");
            error = Some(match error {
                Some(reason) => format!("{reason} {message}"),
                None => message,
            });
        }
        let entry = self
            .state
            .lock()
            .unwrap()
            .jobs
            .iter()
            .find(|job| job.view.job_id == id)
            .map(|job| job.history_entry(history_status, error.clone()));
        self.persist_history(entry.into_iter().collect()).await;
        self.update(id, |job| {
            job.view.status = status;
            if status == Saved {
                job.prepared = None;
            }
            job.view.error = error;
        });
    }
    pub fn retry_save(self: &Arc<Self>, job_id: Uuid, destination: PathBuf) -> Result<()> {
        let directory_id = destination_id(&destination)?;
        let mut state = self.state.lock().unwrap();
        if state.closing {
            return Err(closed());
        }
        let job = state
            .jobs
            .iter_mut()
            .find(|j| j.view.job_id == job_id)
            .ok_or_else(missing)?;
        let result = job
            .prepared
            .clone()
            .filter(|_| job.view.status == SaveFailed)
            .ok_or_else(|| AppError::new("SAVE_STATE", "There is no failed save to retry."))?;
        job.destination = destination;
        job.directory_id = directory_id;
        job.view.destination = job.destination.display().to_string();
        job.view.status = Saving;
        job.view.error = None;
        let target = job.destination.clone();
        let manager = self.clone();
        self.tasks.spawn(async move {
            manager.save(job_id, result, target, directory_id).await;
            manager.expire_later(job_id);
        });
        self.publish(&mut state);
        Ok(())
    }
    pub fn cancel(self: &Arc<Self>, job_id: Uuid) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        if state.closing {
            return Err(closed());
        }
        let job = state
            .jobs
            .iter_mut()
            .find(|j| j.view.job_id == job_id)
            .ok_or_else(missing)?;
        let mut entries = Vec::new();
        let stopped = if let Some(playlist_id) = job.view.playlist_id {
            self.stop_playlist(
                &mut state,
                playlist_id,
                "Playlist cancelled before this item.",
                &mut entries,
            )
        } else {
            self.stop_job(job, "Cancelled before the download started.", &mut entries)
        };
        if !stopped {
            return Err(AppError::new(
                "DOWNLOAD_STATE",
                "This download has already finished acquiring media.",
            ));
        }
        if !entries.is_empty() {
            let owner = self.clone();
            self.tasks.spawn(async move {
                owner.persist_history(entries).await;
            });
        }
        self.publish(&mut state);
        Ok(())
    }
    fn stop_playlist(
        self: &Arc<Self>,
        state: &mut State,
        playlist_id: Uuid,
        note: &str,
        entries: &mut Vec<history::Entry>,
    ) -> bool {
        let mut stopped = false;
        for job in state
            .jobs
            .iter_mut()
            .filter(|job| job.view.playlist_id == Some(playlist_id))
        {
            stopped |= self.stop_job(job, note, entries);
        }
        stopped
    }
    fn stop_job(
        self: &Arc<Self>,
        job: &mut Job,
        note: &str,
        entries: &mut Vec<history::Entry>,
    ) -> bool {
        match job.view.status {
            Queued => {
                entries.push(job.cancel_before_start(note));
                self.expire_later(job.view.job_id);
                return true;
            }
            Downloading | Processing | Cancelling => job.view.status = Cancelling,
            _ => return false,
        }
        job.updated = Instant::now();
        job.cancel.cancel();
        true
    }
    pub fn exported_path(&self, job_id: Uuid) -> Result<PathBuf> {
        self.exported_file(job_id, 0)
    }
    pub fn saved_video(&self, job_id: Uuid, index: usize) -> Result<SavedVideo> {
        let state = self.state.lock().unwrap();
        let job = state
            .jobs
            .iter()
            .find(|j| j.view.job_id == job_id)
            .ok_or_else(missing)?;
        let (path, seal) = job.exported.get(index).ok_or_else(missing)?;
        if !job.view.saved_files[index].video {
            return Err(AppError::new(
                "EXPORT_NOT_VIDEO",
                "Choose a saved video to edit.",
            ));
        }
        Ok(SavedVideo {
            path: path.clone(),
            seal: seal.clone(),
        })
    }
    pub fn exported_file(&self, job_id: Uuid, index: usize) -> Result<PathBuf> {
        let state = self.state.lock().unwrap();
        let (path, seal) = state
            .jobs
            .iter()
            .find(|j| j.view.job_id == job_id)
            .and_then(|j| j.exported.get(index))
            .ok_or_else(missing)?;
        seal.check(path).map_err(|_| {
            AppError::new(
                "EXPORT_CHANGED",
                "The saved file was moved, replaced or removed.",
            )
        })?;
        Ok(path.clone())
    }
    fn expire_later(self: &Arc<Self>, id: Uuid) {
        let manager = Arc::downgrade(self);
        let closing = self.cancel.clone();
        self.tasks.spawn(async move {
            tokio::select! { _=closing.cancelled()=>return, _=tokio::time::sleep(TTL)=>{} }
            let Some(manager) = manager.upgrade() else {
                return;
            };
            let mut state = manager.state.lock().unwrap();
            let count = state.jobs.len();
            state.jobs.retain(|j| {
                !(j.view.job_id == id
                    && matches!(j.view.status, Saved | Failed | Cancelled)
                    && j.updated.elapsed() >= TTL)
            });
            if state.jobs.len() != count {
                manager.publish(&mut state);
            }
        });
    }
    pub async fn shutdown(&self) -> Result<()> {
        let entries = {
            let mut state = self.state.lock().unwrap();
            state.closing = true;
            self.cancel.cancel();
            self.tasks.close();
            state
                .jobs
                .iter_mut()
                .filter(|job| job.view.status == Queued)
                .map(|job| job.cancel_before_start("LVOVD closed before the download started."))
                .collect()
        };
        self.persist_history(entries).await;
        self.supervisor.shutdown().await?;
        tokio::time::timeout(Duration::from_secs(5),self.tasks.wait()).await.map_err(|_| AppError::new("DOWNLOAD_CLOSING","Waiting for the download worker or destination write to finish. Try closing again."))?;
        {
            let mut state = self.state.lock().unwrap();
            state.jobs.clear();
            state.reviews.clear();
            state.pending.clear();
            self.publish(&mut state);
        }
        // TempDir also cleans up on drop. Explicitly check the private session
        // here so a locked partial download cannot silently survive shutdown.
        match tokio::fs::remove_dir_all(self.root.path()).await {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(AppError::new(
                "DOWNLOAD_CLEANUP",
                "Temporary download files are still in use. Close programs using them and retry closing.",
            )),
        }
    }
}
