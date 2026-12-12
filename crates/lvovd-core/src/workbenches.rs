//! Collection authority above the single application source/processing owners.
//! Transport lifetimes never own admitted imports or jobs.
use crate::{
    AppError, Result,
    analysis::{Analysis, Kind},
    assets::{Asset, Assets, Source},
    capabilities::CapabilityDiscovery,
    downloads::{Downloads, EditorAcquisition, SavedVideo, courtesy_pause},
    media::{Library, Reader},
    process::CancellationToken,
    processing_operation::{Admission, Processing, Published, ReviewRequest},
    processing_plan::ReviewedPlan,
    processing_queue::{Job, ProcessingQueue, Status},
};
use serde::Serialize;
use std::{
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio_util::task::TaskTracker;
use uuid::Uuid;

const MAX_WORKBENCHES: usize = 2;
const MAX_FILES: usize = 20;
const TTL: Duration = Duration::from_secs(60 * 60);

struct Retired {
    id: Uuid,
    // Keep source storage reserved even when only an encoded output is leased.
    lease: Option<Arc<Asset>>,
    failed: bool,
    retry: crate::cleanup_retry::Retry,
}
struct Workbench {
    id: Uuid,
    revision: u64,
    sources: Vec<Source>,
    saved: std::collections::HashMap<Uuid, SavedResult>,
    retired: Vec<Retired>,
    intake_failure: Option<AppError>,
    intake_cancel: Option<CancellationToken>,
    editor_acquisition_id: Option<Uuid>,
    playlist_intake: Option<PlaylistIntake>,
    discarded: bool,
    cancel: CancellationToken,
    touched: Instant,
    admission_epoch: Arc<AtomicU64>,
}
struct SavedResult {
    result_id: Uuid,
    path: PathBuf,
    seal: crate::owned_file::Seal,
}
#[derive(Default)]
struct Registry {
    entries: Vec<Workbench>,
    closing: bool,
}
struct State {
    assets: Assets,
    processing: Processing,
    queue: ProcessingQueue,
    capabilities: CapabilityDiscovery,
    ffprobe: PathBuf,
    registry: Mutex<Registry>,
    // Imports are admitted per collection, then serialized against the source
    // store's aggregate byte reservation. Waiting remains owned and cancellable.
    intake: tokio::sync::Mutex<()>,
    tasks: TaskTracker,
    analysis: Analysis,
}
#[derive(Clone)]
pub struct Workbenches(Arc<State>);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub workbench_id: Uuid,
    pub revision: u64,
    pub queue_revision: u64,
    pub discarded: bool,
    pub importing: bool,
    pub editor_acquisition_id: Option<Uuid>,
    pub playlist_intake: Option<PlaylistIntake>,
    pub intake_failure: Option<AppError>,
    pub sources: Vec<Source>,
    pub cleanup: Vec<Uuid>,
    pub jobs: Vec<Job>,
    pub results: Vec<Published>,
    pub saved_results: std::collections::BTreeMap<Uuid, String>,
    pub previews: Vec<crate::analysis::State>,
    pub waveforms: Vec<crate::analysis::State>,
    pub failed_cleanup: Vec<Uuid>,
    pub processing_revisions: Vec<(Uuid, u32)>,
    pub editors: Vec<serde_json::Value>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Intake {
    pub sources: Vec<Source>,
    pub failure: Option<AppError>,
}

#[derive(Clone, Serialize)]
pub struct PlaylistIntake {
    pub added: usize,
    pub total: usize,
    pub pending: Vec<PendingPlaylistItem>,
}

#[derive(Clone, Serialize)]
pub struct PendingPlaylistItem {
    pub id: Uuid,
    pub title: String,
    pub acquiring: bool,
}

enum IntakeFile {
    Local(PathBuf),
    Download {
        id: Uuid,
        downloads: Arc<Downloads>,
        acquisition: Box<EditorAcquisition>,
    },
    Saved(SavedVideo),
}

impl Workbenches {
    pub fn new(assets: Assets, processing: Processing, ffmpeg: PathBuf, ffprobe: PathBuf) -> Self {
        let queue = ProcessingQueue::new(processing.clone());
        Self(Arc::new(State {
            analysis: Analysis::new(assets.clone(), ffmpeg.clone(), ffprobe.clone()),
            assets,
            processing,
            queue,
            ffprobe,
            capabilities: CapabilityDiscovery::new(ffmpeg),
            registry: Mutex::new(Registry::default()),
            intake: tokio::sync::Mutex::new(()),
            tasks: TaskTracker::new(),
        }))
    }
    /// The native application has one active workbench. A second retained
    /// record may only hold discarded resources until their cleanup completes.
    pub fn open(&self) -> Result<Snapshot> {
        self.create_inner(true)
    }
    #[cfg(test)]
    fn create(&self) -> Result<Snapshot> {
        self.create_inner(false)
    }
    fn create_inner(&self, reuse: bool) -> Result<Snapshot> {
        let id = {
            let mut registry = self.0.registry.lock().unwrap();
            if registry.closing {
                return Err(closing());
            }
            if reuse && let Some(entry) = registry.entries.iter().find(|e| !e.discarded) {
                return Ok(self.snapshot_locked(entry));
            }
            if registry.entries.len() >= MAX_WORKBENCHES {
                return Err(AppError::new(
                    "WORKBENCH_LIMIT",
                    "Reopen or discard a retained workbench and finish cleanup first.",
                ));
            }
            let id = Uuid::new_v4();
            registry.entries.push(Workbench {
                id,
                revision: 1,
                sources: Vec::new(),
                saved: Default::default(),
                retired: Vec::new(),
                intake_failure: None,
                intake_cancel: None,
                editor_acquisition_id: None,
                playlist_intake: None,
                discarded: false,
                cancel: self.0.assets.cancellation().child_token(),
                touched: Instant::now(),
                admission_epoch: Arc::new(AtomicU64::new(0)),
            });
            id
        };
        self.snapshot(id)
    }
    pub fn list(&self) -> Vec<Snapshot> {
        let registry = self.0.registry.lock().unwrap();
        registry
            .entries
            .iter()
            .map(|entry| self.snapshot_locked(entry))
            .collect()
    }
    pub fn snapshot(&self, id: Uuid) -> Result<Snapshot> {
        let registry = self.0.registry.lock().unwrap();
        let entry = registry
            .entries
            .iter()
            .find(|entry| entry.id == id)
            .ok_or_else(gone)?;
        Ok(self.snapshot_locked(entry))
    }
    fn snapshot_locked(&self, entry: &Workbench) -> Snapshot {
        let queue = self.0.queue.snapshot();
        Snapshot {
            workbench_id: entry.id,
            revision: entry.revision + self.0.analysis.revision(),
            queue_revision: queue.revision,
            discarded: entry.discarded,
            importing: entry.intake_cancel.is_some(),
            editor_acquisition_id: entry.editor_acquisition_id,
            playlist_intake: entry.playlist_intake.clone(),
            intake_failure: entry.intake_failure.clone(),
            sources: entry.sources.clone(),
            cleanup: entry.retired.iter().map(|entry| entry.id).collect(),
            jobs: queue
                .jobs
                .into_iter()
                .filter(|job| entry.sources.iter().any(|s| s.asset_id == job.source_id))
                .collect(),
            results: entry
                .sources
                .iter()
                .filter_map(|source| self.0.processing.latest(source.asset_id))
                .collect(),
            saved_results: entry.saved.values().filter_map(|saved| {
                Some((saved.result_id, saved.path.file_name()?.to_string_lossy().into_owned()))
            }).collect(),
            previews: entry.sources.iter().map(|s| self.0.analysis.state(s.asset_id, Kind::Preview)).collect(),
            waveforms: entry.sources.iter().map(|s| self.0.analysis.state(s.asset_id, Kind::Waveform)).collect(),
            failed_cleanup: entry.retired.iter().filter(|r| r.failed).map(|r| r.id)
                .chain(entry.sources.iter().filter(|s| self.0.analysis.cleanup_pending(s.asset_id) || self.0.processing.source_cleanup_pending(s.asset_id)).map(|s| s.asset_id)).collect(),
            processing_revisions: entry.sources.iter().filter_map(|s| self.0.processing.revision(s.asset_id).map(|r| (s.asset_id,r))).collect(),
            editors: entry.sources.iter().map(|s| {
                let media = s.inspection.media.as_ref();
                let clock = media.map(crate::analysis::timeline);
                serde_json::json!({"sourceId":s.asset_id,"eligible":media.is_some_and(crate::analysis::eligible),
                    "durationSeconds":clock.and_then(|t| t.duration_seconds),"offsetSeconds":clock.and_then(|t| t.offset_seconds)})
            }).collect(),
        }
    }
    pub fn touch(&self, id: Uuid) -> Result<()> {
        let mut registry = self.0.registry.lock().unwrap();
        let entry = active(&mut registry, id)?;
        entry.touched = Instant::now();
        Ok(())
    }
    /// Discard revokes media operations, not access to outstanding cleanup.
    pub fn reopen(&self, id: Uuid) -> Result<Snapshot> {
        let mut registry = self.0.registry.lock().unwrap();
        if registry.closing {
            return Err(closing());
        }
        let entry = registry
            .entries
            .iter_mut()
            .find(|entry| entry.id == id)
            .ok_or_else(gone)?;
        entry.touched = Instant::now();
        Ok(self.snapshot_locked(entry))
    }
    fn member(&self, id: Uuid, source: Uuid) -> Result<()> {
        let mut registry = self.0.registry.lock().unwrap();
        let entry = active(&mut registry, id)?;
        if !entry.sources.iter().any(|s| s.asset_id == source) {
            return Err(AppError::new(
                "WORKBENCH_SOURCE",
                "This file does not belong to this workbench.",
            ));
        }
        entry.touched = Instant::now();
        Ok(())
    }
    /// Only native picker/drop code supplies paths. A disconnected caller does
    /// not abandon the batch: its collection receives the eventual owned state.
    pub async fn import(&self, id: Uuid, paths: Vec<PathBuf>) -> Result<Intake> {
        self.start_intake(
            id,
            paths.into_iter().map(IntakeFile::Local).collect(),
            None,
            false,
        )
        .await
    }

    pub async fn edit_download_source(
        &self,
        id: Uuid,
        operation_id: Uuid,
        downloads: Arc<Downloads>,
        acquisition: EditorAcquisition,
    ) -> Result<(Uuid, Snapshot)> {
        self.edit_intake(
            id,
            IntakeFile::Download {
                id: Uuid::new_v4(),
                downloads,
                acquisition: Box::new(acquisition),
            },
            Some(operation_id),
        )
        .await
    }

    pub async fn edit_saved_video(&self, id: Uuid, video: SavedVideo) -> Result<(Uuid, Snapshot)> {
        self.edit_intake(id, IntakeFile::Saved(video), None).await
    }

    pub async fn import_playlist(
        &self,
        id: Uuid,
        operation_id: Uuid,
        downloads: Arc<Downloads>,
        acquisitions: Vec<EditorAcquisition>,
    ) -> Result<Snapshot> {
        let files = acquisitions
            .into_iter()
            .map(|entry| IntakeFile::Download {
                id: Uuid::new_v4(),
                downloads: downloads.clone(),
                acquisition: Box::new(entry),
            })
            .collect();
        self.start_intake(id, files, Some(operation_id), true)
            .await?;
        self.snapshot(id)
    }

    async fn edit_intake(
        &self,
        id: Uuid,
        file: IntakeFile,
        operation_id: Option<Uuid>,
    ) -> Result<(Uuid, Snapshot)> {
        let intake = self
            .start_intake(id, vec![file], operation_id, false)
            .await?;
        if let Some(error) = intake.failure {
            return Err(error);
        }
        let source_id = intake.sources.first().ok_or_else(gone)?.asset_id;
        let snapshot = self.snapshot(id)?;
        if snapshot.discarded
            || !snapshot
                .sources
                .iter()
                .any(|source| source.asset_id == source_id)
        {
            return Err(gone());
        }
        Ok((source_id, snapshot))
    }

    async fn start_intake(
        &self,
        id: Uuid,
        files: Vec<IntakeFile>,
        operation_id: Option<Uuid>,
        playlist: bool,
    ) -> Result<Intake> {
        let (send, receive) = tokio::sync::oneshot::channel();
        {
            let mut registry = self.0.registry.lock().unwrap();
            let entry = active(&mut registry, id)?;
            if files.is_empty() || files.len() > MAX_FILES {
                return Err(AppError::new(
                    "INTAKE_LIMIT",
                    "Choose between one and twenty files.",
                ));
            }
            if entry.intake_cancel.is_some() {
                return Err(AppError::new(
                    "INTAKE_BUSY",
                    "Wait for this workbench's import to finish.",
                ));
            }
            if entry.sources.len() + entry.retired.len() + files.len() > MAX_FILES {
                return Err(AppError::new(
                    "WORKBENCH_FULL",
                    "Remove files and finish cleanup before adding more. A workbench holds twenty files.",
                ));
            }
            entry.editor_acquisition_id = operation_id;
            entry.playlist_intake = playlist.then(|| PlaylistIntake {
                added: 0,
                total: files.len(),
                pending: files
                    .iter()
                    .filter_map(|file| match file {
                        IntakeFile::Download {
                            id, acquisition, ..
                        } => Some(PendingPlaylistItem {
                            id: *id,
                            title: acquisition.title.clone(),
                            acquiring: false,
                        }),
                        _ => None,
                    })
                    .collect(),
            });
            entry.intake_failure = None;
            entry.revision += 1;
            entry.touched = Instant::now();
            let cancel = entry.cancel.child_token();
            entry.intake_cancel = Some(cancel.clone());
            let owner = self.clone();
            self.0.tasks.spawn(async move {
                let result = owner.import_owned(id, files, cancel, playlist).await;
                let _ = send.send(result);
            });
        }
        receive.await.map_err(|_| {
            AppError::new(
                "INTAKE_FAILED",
                "Media intake ended unexpectedly. Reopen this workbench.",
            )
        })?
    }
    async fn import_owned(
        &self,
        id: Uuid,
        files: Vec<IntakeFile>,
        cancel: CancellationToken,
        playlist: bool,
    ) -> Result<Intake> {
        let mut result = Intake {
            sources: Vec::new(),
            failure: None,
        };
        let admission = tokio::select! {
            biased;
            _ = cancel.cancelled() => None,
            guard = self.0.intake.lock() => Some(guard),
        };
        if admission.is_none() {
            result.failure = Some(cancelled());
        }
        let mut source_turn = None;
        for (index, file) in files.into_iter().enumerate() {
            if result.failure.is_some() || cancel.is_cancelled() {
                result.failure.get_or_insert_with(cancelled);
                break;
            }
            if playlist && index > 0 && !courtesy_pause(&cancel).await {
                result.failure = Some(cancelled());
                break;
            }
            let imported = match file {
                IntakeFile::Local(path) => {
                    self.0
                        .assets
                        .import_cancellable(&path, &self.0.ffprobe, &cancel)
                        .await
                }
                IntakeFile::Download {
                    id: source_id,
                    downloads,
                    acquisition,
                } => {
                    async {
                        if source_turn.is_none() {
                            source_turn = Some(downloads.source_turn(&cancel).await?);
                        }
                        if playlist {
                            let mut registry = self.0.registry.lock().unwrap();
                            let entry = registry
                                .entries
                                .iter_mut()
                                .find(|entry| entry.id == id)
                                .unwrap();
                            let pending = &mut entry.playlist_intake.as_mut().unwrap().pending;
                            let item = pending
                                .iter_mut()
                                .find(|item| item.id == source_id)
                                .ok_or_else(cancelled)?;
                            item.acquiring = true;
                            entry.revision += 1;
                        }
                        self.0
                            .assets
                            .acquire_source(
                                &downloads,
                                source_id,
                                &acquisition,
                                &self.0.ffprobe,
                                &cancel,
                                source_turn.as_ref().unwrap().clone(),
                            )
                            .await
                    }
                    .await
                }
                IntakeFile::Saved(video) => {
                    self.0
                        .assets
                        .import_saved_video(video, &self.0.ffprobe, &cancel)
                        .await
                }
            };
            let mut registry = self.0.registry.lock().unwrap();
            // An importing collection is retained even after discard.
            let entry = registry.entries.iter_mut().find(|e| e.id == id).unwrap();
            match imported {
                Ok(source) if !entry.discarded && !cancel.is_cancelled() => {
                    result.sources.push(source.clone());
                    if let Some(progress) = &mut entry.playlist_intake {
                        progress.added += 1;
                        progress.pending.retain(|item| item.id != source.asset_id);
                    }
                    entry.sources.push(source);
                }
                Ok(source) => {
                    self.retire(entry, source.asset_id);
                    result.failure = Some(cancelled());
                }
                Err(error) => {
                    if let Some(id) = error.cleanup_asset_id {
                        entry.retired.push(Retired {
                            id,
                            lease: None,
                            failed: true,
                            retry: {
                                let mut retry = crate::cleanup_retry::Retry::default();
                                retry.failed();
                                retry
                            },
                        });
                    }
                    result.failure = Some(error);
                }
            }
            entry.revision += 1;
        }
        let mut registry = self.0.registry.lock().unwrap();
        let entry = registry.entries.iter_mut().find(|e| e.id == id).unwrap();
        entry.intake_cancel = None;
        entry.editor_acquisition_id = None;
        if let Some(progress) = &mut entry.playlist_intake {
            progress.pending.clear();
        }
        if entry.intake_failure.is_none() {
            entry.intake_failure = result.failure.clone();
        }
        entry.revision += 1;
        Ok(result)
    }
    pub fn cancel_intake(&self, id: Uuid) -> Result<()> {
        self.cancel_intake_operation(id, None)
    }
    pub fn cancel_edit_download_source(&self, id: Uuid, operation_id: Uuid) -> Result<()> {
        self.cancel_intake_operation(id, Some(operation_id))
    }
    fn cancel_intake_operation(&self, id: Uuid, operation: Option<Uuid>) -> Result<()> {
        let mut registry = self.0.registry.lock().unwrap();
        let entry = active(&mut registry, id)?;
        if entry.editor_acquisition_id == operation
            && let Some(cancel) = &entry.intake_cancel
        {
            cancel.cancel();
        }
        Ok(())
    }
    pub async fn review(&self, id: Uuid, request: ReviewRequest) -> Result<ReviewedPlan> {
        let source = request.source_id;
        self.member(id, source)?;
        // Bound hostile nested settings before policy normalization or hashing.
        if serde_json::to_vec(&(&request.settings, &request.edit_plan))
            .map_or(true, |v| v.len() > 64 * 1024)
        {
            return Err(AppError::new(
                "PROCESSING_REQUEST",
                "The processing request is too large.",
            ));
        }
        let capabilities = self
            .0
            .capabilities
            .get(&self.0.assets.cancellation())
            .await?;
        self.member(id, source)?;
        let review = self
            .0
            .processing
            .review(request, Some(capabilities))
            .await?;
        self.member(id, source)?;
        Ok(review)
    }
    pub async fn enqueue(&self, id: Uuid, entries: Vec<Admission>) -> Result<Snapshot> {
        if entries.is_empty() || entries.len() > MAX_FILES {
            return Err(AppError::new(
                "PROCESSING_REQUEST",
                "Submit between one and twenty reviewed files.",
            ));
        }
        let (epoch, expected) = {
            let mut registry = self.0.registry.lock().unwrap();
            let workbench = active(&mut registry, id)?;
            if entries
                .iter()
                .any(|e| !workbench.sources.iter().any(|s| s.asset_id == e.source_id))
            {
                return Err(AppError::new(
                    "WORKBENCH_SOURCE",
                    "A submitted file does not belong to this workbench.",
                ));
            }
            workbench.touched = Instant::now();
            (
                workbench.admission_epoch.clone(),
                workbench.admission_epoch.load(Ordering::Acquire),
            )
        };
        // Source revocation and queue epoch invalidation linearize remove and
        // discard against the queue's final atomic admission.
        let _analysis = self.0.analysis.preempt().await;
        if entries
            .iter()
            .any(|entry| self.0.analysis.cleanup_pending(entry.source_id))
        {
            return Err(AppError::new(
                "CLEANUP_PENDING",
                "Retry temporary preview cleanup before processing this file.",
            ));
        }
        self.0
            .queue
            .enqueue_guarded(entries, move || epoch.load(Ordering::Acquire) == expected)
            .await?;
        self.update_analysis_priority();
        self.snapshot(id)
    }
    pub fn cancel(&self, id: Uuid, job: Option<Uuid>) -> Result<Snapshot> {
        let mut registry = self.0.registry.lock().unwrap();
        let entry = active(&mut registry, id)?;
        if let Some(job) = job
            && !self
                .0
                .queue
                .snapshot()
                .jobs
                .iter()
                .any(|j| j.id == job && entry.sources.iter().any(|s| s.asset_id == j.source_id))
        {
            return Err(AppError::new(
                "PROCESSING_JOB_GONE",
                "This job does not belong to this workbench.",
            ));
        }
        entry.admission_epoch.fetch_add(1, Ordering::AcqRel);
        self.0.queue.cancel_sources(
            &entry.sources.iter().map(|s| s.asset_id).collect::<Vec<_>>(),
            job,
        )?;
        entry.touched = Instant::now();
        Ok(self.snapshot_locked(entry))
    }
    fn retire(&self, entry: &mut Workbench, id: Uuid) {
        entry.saved.remove(&id);
        let lease = self.0.assets.lease(id).ok();
        let _ = self.0.assets.remove(id);
        self.0.analysis.retire(id);
        self.0.queue.forget_source(id);
        entry.admission_epoch.fetch_add(1, Ordering::AcqRel);
        entry.retired.push(Retired {
            id,
            lease,
            failed: false,
            retry: Default::default(),
        });
    }
    pub fn remove(&self, id: Uuid, source: Uuid) -> Result<Snapshot> {
        let mut registry = self.0.registry.lock().unwrap();
        let entry = active(&mut registry, id)?;
        if let Some(index) = entry.sources.iter().position(|s| s.asset_id == source) {
            entry.sources.remove(index);
            self.retire(entry, source);
            entry.revision += 1;
        } else if let Some(progress) = &mut entry.playlist_intake
            && progress.pending.iter().any(|item| item.id == source)
            && let Some(cancel) = &entry.intake_cancel
        {
            progress.pending.clear();
            entry.intake_failure = Some(AppError::new(
                "CANCELLED",
                "Playlist import stopped after an importing file was removed.",
            ));
            entry.revision += 1;
            cancel.cancel();
        } else if !entry.retired.iter().any(|e| e.id == source) {
            return Err(AppError::new(
                "WORKBENCH_SOURCE",
                "This file does not belong to this workbench.",
            ));
        }
        entry.touched = Instant::now();
        Ok(self.snapshot_locked(entry))
    }
    pub fn discard(&self, id: Uuid) -> Result<Snapshot> {
        let mut registry = self.0.registry.lock().unwrap();
        let entry = registry
            .entries
            .iter_mut()
            .find(|e| e.id == id)
            .ok_or_else(gone)?;
        self.discard_locked(entry);
        Ok(self.snapshot_locked(entry))
    }
    fn discard_locked(&self, entry: &mut Workbench) {
        entry.discarded = true;
        entry.admission_epoch.fetch_add(1, Ordering::AcqRel);
        entry.cancel.cancel();
        for source in std::mem::take(&mut entry.sources) {
            self.retire(entry, source.asset_id);
        }
        entry.revision += 1;
    }
    pub async fn cleanup(&self) -> Result<()> {
        self.cleanup_inner(true).await
    }
    pub async fn reconcile(&self) -> Result<()> {
        self.cleanup_inner(false).await
    }
    async fn cleanup_inner(&self, retry: bool) -> Result<()> {
        self.update_analysis_priority();
        let analysis_result = self.0.analysis.cleanup(retry).await;
        // Even a failed attempt leaves its cleanup registered. Always reconcile
        // sources whose independent cleanup can complete.
        let result = if retry {
            self.0.processing.cleanup().await
        } else {
            self.0.processing.reconcile_cleanup().await
        };
        let mut registry = self.0.registry.lock().unwrap();
        for entry in &mut registry.entries {
            let before = (
                entry.retired.len(),
                entry.retired.iter().filter(|r| r.failed).count(),
            );
            entry.retired.retain_mut(|retired| {
                if self.0.processing.retains_source(retired.id)
                    || self.0.analysis.retains_source(retired.id)
                {
                    return true;
                }
                retired.lease.take();
                if retired.failed && !retry && !retired.retry.due() {
                    return true;
                }
                let complete = self
                    .0
                    .assets
                    .remove(retired.id)
                    .is_ok_and(|r| r.cleanup_complete);
                retired.failed = !complete && !self.0.assets.cleanup_has_readers(retired.id);
                if retired.failed {
                    retired.retry.failed();
                }
                !complete
            });
            if before
                != (
                    entry.retired.len(),
                    entry.retired.iter().filter(|r| r.failed).count(),
                )
            {
                entry.revision += 1;
            }
        }
        registry
            .entries
            .retain(|e| !(e.discarded && e.intake_cancel.is_none() && e.retired.is_empty()));
        result.and(analysis_result)
    }
    pub fn expire(&self) {
        let mut registry = self.0.registry.lock().unwrap();
        let jobs = self.0.queue.snapshot().jobs;
        for entry in &mut registry.entries {
            let busy = entry.intake_cancel.is_some()
                || jobs.iter().any(|j| {
                    matches!(
                        j.status,
                        Status::Queued | Status::Running | Status::Cancelling
                    ) && entry.sources.iter().any(|s| s.asset_id == j.source_id)
                });
            if busy {
                // Active work is activity. A long encode must not publish a
                // result only to expire it on the very next idle sweep.
                entry.touched = Instant::now();
            } else if !entry.discarded && entry.touched.elapsed() >= TTL {
                self.discard_locked(entry);
            }
        }
    }
    pub fn busy(&self) -> bool {
        self.list().iter().any(|e| {
            e.importing
                || e.jobs.iter().any(|j| {
                    matches!(
                        j.status,
                        Status::Queued | Status::Running | Status::Cancelling
                    )
                })
        })
    }
    pub async fn shutdown(&self) -> Result<()> {
        {
            let mut registry = self.0.registry.lock().unwrap();
            registry.closing = true;
            for entry in &mut registry.entries {
                self.discard_locked(entry);
            }
            self.0.tasks.close();
        }
        self.0.queue.shutdown().await?;
        self.0.analysis.shutdown().await?;
        tokio::time::timeout(Duration::from_secs(5), self.0.tasks.wait())
            .await
            .map_err(|_| {
                AppError::new(
                    "CLEANUP_PENDING",
                    "Imports are still stopping. Retry closing shortly.",
                )
            })?;
        self.0.processing.shutdown().await?;
        self.cleanup().await?;
        self.0.assets.shutdown().await
    }
    fn update_analysis_priority(&self) {
        self.0
            .analysis
            .processing_busy(self.0.queue.snapshot().jobs.iter().any(|j| {
                matches!(
                    j.status,
                    Status::Queued | Status::Running | Status::Cancelling
                )
            }));
    }
    pub async fn review_render(
        &self,
        id: Uuid,
        source: Uuid,
        revision: u32,
        edit: serde_json::Value,
    ) -> Result<ReviewedPlan> {
        self.member(id, source)?;
        if serde_json::to_vec(&edit).map_or(true, |v| v.len() > 64 * 1024) {
            return Err(AppError::new(
                "PROCESSING_REQUEST",
                "The edit request is too large.",
            ));
        }
        let caps = self
            .0
            .capabilities
            .get(&self.0.assets.cancellation())
            .await?;
        self.member(id, source)?;
        let result = self
            .0
            .processing
            .review_render(source, revision, edit, caps)
            .await?;
        self.member(id, source)?;
        Ok(result)
    }
    pub async fn review_conversion(
        &self,
        id: Uuid,
        request: crate::processing_operation::ConversionReview,
    ) -> Result<ReviewedPlan> {
        let source = request.source_id;
        self.member(id, source)?;
        if serde_json::to_vec(&request.edit_plan).map_or(true, |v| v.len() > 64 * 1024) {
            return Err(AppError::new(
                "PROCESSING_REQUEST",
                "The edit request is too large.",
            ));
        }
        let caps = self
            .0
            .capabilities
            .get(&self.0.assets.cancellation())
            .await?;
        self.member(id, source)?;
        let result = self.0.processing.review_conversion(request, caps).await?;
        self.member(id, source)?;
        Ok(result)
    }
    pub fn prepare_analysis(&self, id: Uuid, source: Uuid, kind: Kind) -> Result<Snapshot> {
        self.member(id, source)?;
        self.0.analysis.start(source, kind)?;
        self.snapshot(id)
    }
    pub fn cancel_analysis(
        &self,
        id: Uuid,
        source: Uuid,
        kind: Kind,
        operation: Option<Uuid>,
    ) -> Result<()> {
        self.member(id, source)?;
        self.0.analysis.cancel(source, kind, operation);
        Ok(())
    }
    pub fn waveform_window(
        &self,
        id: Uuid,
        source: Uuid,
        operation: Uuid,
        start: f64,
        end: f64,
        points: usize,
    ) -> Result<serde_json::Value> {
        self.member(id, source)?;
        self.0
            .analysis
            .window(source, operation, start, end, points)
    }
    pub fn result(
        &self,
        id: Uuid,
        result: Uuid,
    ) -> Result<crate::processing_operation::OutputLease> {
        let lease = self.0.processing.lease(result)?;
        self.member(id, lease.descriptor().source_id)?;
        Ok(lease)
    }
    pub fn batch_result(
        &self,
        id: Uuid,
        result: Uuid,
    ) -> Result<crate::processing_operation::OutputLease> {
        let lease = self.result(id, result)?;
        self.0
            .queue
            .check_batch_result(lease.descriptor().source_id, result)?;
        Ok(lease)
    }
    /// The dialog and file copy may outlive selection or publication. A held
    /// lease preserves bytes, but only current membership authorizes saving.
    pub fn save_result(
        &self,
        id: Uuid,
        result: crate::processing_operation::OutputLease,
        destination: &std::path::Path,
    ) -> Result<PathBuf> {
        self.save_current_result(id, result, destination, None, false)
    }
    pub fn save_result_to_folder(
        &self,
        id: Uuid,
        result: crate::processing_operation::OutputLease,
        folder: &std::path::Path,
        identity: (u64, u64),
    ) -> Result<PathBuf> {
        let destination = folder.join(&result.descriptor().filename);
        self.save_current_result(id, result, &destination, Some(identity), false)
    }
    pub fn save_batch_result(
        &self,
        id: Uuid,
        result: crate::processing_operation::OutputLease,
        folder: &std::path::Path,
        identity: (u64, u64),
    ) -> Result<PathBuf> {
        let destination = folder.join(&result.descriptor().filename);
        self.save_current_result(id, result, &destination, Some(identity), true)
    }
    fn save_current_result(
        &self,
        id: Uuid,
        result: crate::processing_operation::OutputLease,
        destination: &std::path::Path,
        folder: Option<(u64, u64)>,
        batch: bool,
    ) -> Result<PathBuf> {
        let result_id = result.descriptor().result_id;
        let source_id = result.descriptor().source_id;
        let (path, seal) = crate::export::save_copy_checked(result, destination, folder, || {
            self.result(id, result_id)?;
            if batch {
                self.0.queue.check_batch_result(source_id, result_id)?;
            }
            if self
                .0
                .processing
                .latest(source_id)
                .is_none_or(|r| r.result_id != result_id)
            {
                return Err(AppError::new(
                    "ASSET_GONE",
                    "This result has been replaced. Save the current result.",
                ));
            }
            Ok(())
        })?;
        let mut registry = self.0.registry.lock().unwrap();
        if let Ok(entry) = active(&mut registry, id)
            && entry.sources.iter().any(|s| s.asset_id == source_id)
            && self
                .0
                .processing
                .latest(source_id)
                .is_some_and(|result| result.result_id == result_id)
        {
            entry.saved.insert(
                source_id,
                SavedResult {
                    result_id,
                    path: path.clone(),
                    seal,
                },
            );
            entry.revision += 1;
        }
        Ok(path)
    }
    pub fn saved_result_file(&self, id: Uuid, result_id: Uuid, reveal: bool) -> Result<PathBuf> {
        let result = self.result(id, result_id)?;
        let (path, seal) = {
            let mut registry = self.0.registry.lock().unwrap();
            let saved = active(&mut registry, id)?
                .saved
                .get(&result.descriptor().source_id)
                .filter(|saved| saved.result_id == result_id)
                .ok_or_else(|| AppError::new("RESULT_UNSAVED", "Save this result first."))?;
            (saved.path.clone(), saved.seal.clone())
        };
        seal.check(&path).map_err(|_| {
            AppError::new(
                "EXPORT_CHANGED",
                "The saved file was moved, replaced or removed.",
            )
        })?;
        // An unchanged original can carry an arbitrary filename extension.
        let extension = path
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !reveal
            && !matches!(
                extension.as_str(),
                "mp4"
                    | "m4v"
                    | "mov"
                    | "mkv"
                    | "webm"
                    | "avi"
                    | "wmv"
                    | "flv"
                    | "mpeg"
                    | "mpg"
                    | "ts"
                    | "m2ts"
                    | "ogv"
                    | "3gp"
                    | "3g2"
                    | "mp3"
                    | "m4a"
                    | "mka"
                    | "aac"
                    | "flac"
                    | "opus"
                    | "ogg"
                    | "oga"
                    | "wav"
                    | "aif"
                    | "aiff"
                    | "alac"
                    | "ac3"
                    | "weba"
                    | "m4b"
            )
        {
            return Err(AppError::new(
                "EXPORT_TYPE",
                "Use Show in Folder to choose a player for this file type.",
            ));
        }
        Ok(path)
    }
}

struct ResultReader {
    result: crate::processing_operation::OutputLease,
    source: Arc<Asset>,
}
impl Reader for ResultReader {
    fn size(&self) -> u64 {
        self.result.descriptor().size
    }
    fn mime(&self) -> Option<&str> {
        self.result.descriptor().mime.as_deref()
    }
    fn cancellation(&self) -> CancellationToken {
        self.source.cancellation()
    }
    fn read(&self, offset: u64, count: usize) -> Result<Vec<u8>> {
        if self.cancellation().is_cancelled() {
            return Err(gone());
        }
        let bytes = self.result.read(offset, count)?;
        if self.cancellation().is_cancelled() {
            return Err(gone());
        }
        Ok(bytes)
    }
}
impl Library for Workbenches {
    fn media_lease(&self, id: Uuid) -> Result<Arc<dyn Reader>> {
        if let Ok(source) = self.0.assets.lease(id) {
            return Ok(source);
        }
        if let Ok(proxy) = self.0.analysis.media_lease(id) {
            return Ok(proxy);
        }
        let result = self.0.processing.lease(id)?;
        let source = self.0.assets.lease(result.descriptor().source_id)?;
        Ok(Arc::new(ResultReader { result, source }))
    }
    fn reader_finished(&self, id: Uuid) {
        self.0.assets.reader_finished(id);
    }
}
fn active(registry: &mut Registry, id: Uuid) -> Result<&mut Workbench> {
    if registry.closing {
        return Err(closing());
    }
    registry
        .entries
        .iter_mut()
        .find(|e| e.id == id && !e.discarded)
        .ok_or_else(gone)
}
fn gone() -> AppError {
    AppError::new(
        "WORKBENCH_GONE",
        "This workbench has expired or been discarded.",
    )
}
fn closing() -> AppError {
    AppError::new("CLOSING", "The application is closing.")
}
fn cancelled() -> AppError {
    AppError::new("CANCELLED", "Import cancelled.")
}

#[cfg(test)]
mod tests;
