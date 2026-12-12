use lvovd_core::{
    downloads::{DownloadStatus, Downloads, Profile},
    process::{self, CancellationToken},
    tools::Tools,
};
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::watch,
};
use uuid::Uuid;

fn tools() -> Tools {
    fn path(key: &str) -> PathBuf {
        std::env::var_os(format!("LVOVD_DESKTOP_{key}"))
            .expect("an explicit fixture tool is required")
            .into()
    }
    Tools {
        ffprobe: path("FFPROBE"),
        ffmpeg: path("FFMPEG"),
        ytdlp: path("YTDLP"),
        node: path("NODE"),
    }
}
async fn fixture(tools: &Tools, destination: &Path, video: bool) -> Vec<u8> {
    let mut inputs = vec!["-hide_banner", "-loglevel", "error"];
    if video {
        inputs.extend(["-f", "lavfi", "-i", "testsrc2=size=160x90:rate=10"]);
    }
    inputs.extend(["-f", "lavfi", "-i", "sine=sample_rate=48000", "-t", "1"]);
    if video {
        inputs.extend(["-c:v", "libx264"]);
    }
    inputs.extend(["-c:a", "aac", "-movflags", "+faststart"]);
    let args = inputs
        .into_iter()
        .map(Into::into)
        .chain([destination.as_os_str().to_owned()])
        .collect::<Vec<_>>();
    process::run(
        &tools.ffmpeg,
        &args,
        Duration::from_secs(30),
        64 * 1024,
        &CancellationToken::new(),
    )
    .await
    .unwrap();
    std::fs::read(destination).unwrap()
}

async fn wait_for(
    manager: &Downloads,
    rx: &mut watch::Receiver<u64>,
    id: Uuid,
    status: DownloadStatus,
) {
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let _ = *rx.borrow_and_update();
            if let Some(row) = manager.snapshot().jobs.iter().find(|j| j.job_id == id) {
                if row.status == status {
                    break;
                }
                assert_ne!(
                    row.status,
                    DownloadStatus::Failed,
                    "unexpected provider failure: {:?}",
                    row.error
                );
            }
            rx.changed().await.unwrap();
        }
    })
    .await
    .expect("download did not reach expected state");
}

#[tokio::test]
async fn real_playlist_download_and_intake_stop_on_provider_rejection() {
    use lvovd_core::{
        assets::Assets,
        downloads::{DownloadOptions, EditorSourceOptions},
        processing_operation::{Limits, Processing},
        workbenches::Workbenches,
    };
    use std::{sync::Mutex, time::Instant};

    let root = tempfile::tempdir().unwrap();
    let tools = tools();
    let bytes = Arc::new(fixture(&tools, &root.path().join("fixture.mp4"), true).await);
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let playlist = format!(
        "<!doctype html><title>Test playlist</title><video src='{base}/first.mp4'></video><video src='{base}/denied.mp4'></video><video src='{base}/last.mp4'></video>"
    );
    let requests = Arc::new(Mutex::new(Vec::new()));
    let server = tokio::spawn({
        let requests = requests.clone();
        let bytes = bytes.clone();
        async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buffer = [0; 8192];
                let Ok(size) = socket.read(&mut buffer).await else {
                    continue;
                };
                let request = String::from_utf8_lossy(&buffer[..size]);
                let mut words = request.split_whitespace();
                let method = words.next().unwrap_or("");
                let path = words.next().unwrap_or("");
                requests
                    .lock()
                    .unwrap()
                    .push((path.to_owned(), Instant::now()));
                let (status, body, content_type): (_, &[u8], _) = match path {
                    "/playlist" => ("200 OK", playlist.as_bytes(), "text/html"),
                    "/first.mp4" | "/last.mp4" | "/contending.mp4" | "/editor-contending.mp4" => {
                        ("200 OK", &bytes, "video/mp4")
                    }
                    _ => ("403 Forbidden", b"", "text/plain"),
                };
                let headers = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                if socket.write_all(headers.as_bytes()).await.is_ok() && method == "GET" {
                    let _ = socket.write_all(body).await;
                }
            }
        }
    });
    let manager = Downloads::new(&root.path().join("sessions"), tools.clone()).unwrap();
    let mut events = manager.subscribe();
    let preview = manager.preview(format!("{base}/playlist")).await.unwrap();
    let payload = serde_json::to_value(&preview).unwrap();
    let entries = payload["playlist"]["entries"]
        .as_array()
        .expect("flat playlist preview");
    assert_eq!(entries.len(), 3);
    let ids: Vec<Uuid> = entries
        .iter()
        .map(|entry| {
            assert_eq!(entry["selectable"], true);
            serde_json::from_value(entry["id"].clone()).unwrap()
        })
        .collect();
    assert!(
        requests
            .lock()
            .unwrap()
            .iter()
            .all(|(path, _)| path == "/playlist")
    );
    let options = DownloadOptions {
        profile: Some(Profile::Maximum),
        max_height: Some(720),
        ..Default::default()
    };
    let output = root.path().join("output");
    std::fs::create_dir(&output).unwrap();
    assert!(
        manager
            .enqueue_selected(
                preview.preview_id,
                output.clone(),
                options.clone(),
                vec![ids[0], Uuid::new_v4()]
            )
            .is_err()
    );
    assert!(manager.snapshot().jobs.is_empty());
    manager
        .enqueue_selected(
            preview.preview_id,
            output.clone(),
            options.clone(),
            vec![ids[2], ids[1], ids[0], ids[0]],
        )
        .unwrap();
    let jobs = manager.snapshot().jobs;
    assert_eq!(jobs.len(), 3);
    assert!(jobs[0].playlist_id.is_some());
    assert!(
        jobs.iter()
            .all(|job| job.playlist_id == jobs[0].playlist_id)
    );
    wait_for(&manager, &mut events, jobs[0].job_id, DownloadStatus::Saved).await;
    manager
        .preview(format!("{base}/contending.mp4"))
        .await
        .unwrap();
    wait_for(
        &manager,
        &mut events,
        jobs[1].job_id,
        DownloadStatus::Failed,
    )
    .await;
    wait_for(
        &manager,
        &mut events,
        jobs[2].job_id,
        DownloadStatus::Cancelled,
    )
    .await;
    assert_eq!(
        std::fs::read(manager.exported_path(jobs[0].job_id).unwrap()).unwrap(),
        *bytes
    );
    {
        let requests = requests.lock().unwrap();
        let last_first = requests
            .iter()
            .rfind(|(path, _)| path == "/first.mp4")
            .unwrap()
            .1;
        let denied = requests
            .iter()
            .filter(|(path, _)| path == "/denied.mp4")
            .collect::<Vec<_>>();
        assert_eq!(denied.len(), 1, "provider rejection must not be retried");
        assert!(denied[0].1.duration_since(last_first) >= Duration::from_millis(500));
        let competing = requests
            .iter()
            .find(|(path, _)| path == "/contending.mp4")
            .unwrap();
        assert!(
            competing.1 >= denied[0].1,
            "Preview must wait behind the active playlist even between items"
        );
        assert!(requests.iter().all(|(path, _)| path != "/last.mp4"));
    }

    let next = manager
        .enqueue_selected(preview.preview_id, output, options, vec![ids[0], ids[2]])
        .unwrap();
    wait_for(&manager, &mut events, next[0], DownloadStatus::Saved).await;
    manager.cancel(next[1]).unwrap();
    wait_for(&manager, &mut events, next[1], DownloadStatus::Cancelled).await;

    let assets = Assets::new(root.path()).unwrap();
    let processing = Processing::new(
        assets.clone(),
        root.path(),
        tools.ffmpeg.clone(),
        tools.ffprobe.clone(),
        Limits {
            maximum_bytes: 1024 * 1024,
            worker_deadline: Duration::from_secs(30),
        },
    )
    .unwrap();
    let workbenches = Workbenches::new(assets, processing, tools.ffmpeg, tools.ffprobe);
    let workbench = workbenches.open().unwrap().workbench_id;
    let original = workbenches
        .import(workbench, vec![root.path().join("fixture.mp4")])
        .await
        .unwrap()
        .sources[0]
        .asset_id;
    let choices: EditorSourceOptions = serde_json::from_value(serde_json::json!({
        "content": "av", "profile": "maximum", "maxHeight": 360, "formatIds": []
    }))
    .unwrap();
    let acquisitions = manager
        .review_playlist_editor(
            preview.preview_id,
            vec![ids[2], ids[1], ids[0], ids[0]],
            choices.clone(),
        )
        .unwrap();
    let queue_jobs = manager.snapshot().jobs.len();
    let contention = async {
        wait_for_playlist_source(&workbenches, workbench).await;
        manager
            .preview(format!("{base}/editor-contending.mp4"))
            .await
            .unwrap();
    };
    let (snapshot, ()) = tokio::join!(
        workbenches.import_playlist(workbench, Uuid::new_v4(), manager.clone(), acquisitions),
        contention,
    );
    let snapshot = snapshot.unwrap();
    assert!(!snapshot.importing);
    assert_eq!(snapshot.intake_failure.unwrap().code, "PROVIDER_ACCESS");
    assert_eq!(snapshot.sources.len(), 2);
    assert_eq!(snapshot.sources[0].asset_id, original);
    let intake = snapshot.playlist_intake.unwrap();
    assert_eq!((intake.added, intake.total), (1, 3));
    assert!(snapshot.jobs.is_empty());
    assert_eq!(manager.snapshot().jobs.len(), queue_jobs);
    {
        let requests = requests.lock().unwrap();
        let denied = requests
            .iter()
            .rposition(|(path, _)| path == "/denied.mp4")
            .unwrap();
        let competing = requests
            .iter()
            .position(|(path, _)| path == "/editor-contending.mp4")
            .unwrap();
        assert!(
            denied < competing,
            "Preview must wait through the playlist intake pause"
        );
    }

    let acquisitions = manager
        .review_playlist_editor(preview.preview_id, vec![ids[0], ids[2]], choices)
        .unwrap();
    let remove_waiting = async {
        let progress = wait_for_playlist_source(&workbenches, workbench).await;
        assert_eq!(progress.pending.len(), 1);
        let pending = &progress.pending[0];
        assert!(!pending.acquiring);
        workbenches.remove(workbench, pending.id).unwrap();
    };
    let (snapshot, ()) = tokio::join!(
        workbenches.import_playlist(workbench, Uuid::new_v4(), manager.clone(), acquisitions),
        remove_waiting,
    );
    let snapshot = snapshot.unwrap();
    assert_eq!(snapshot.intake_failure.unwrap().code, "CANCELLED");
    assert_eq!(snapshot.sources.len(), 3);
    assert_eq!(snapshot.sources[0].asset_id, original);
    assert!(snapshot.playlist_intake.unwrap().pending.is_empty());
    workbenches.shutdown().await.unwrap();
    manager.shutdown().await.unwrap();
    let history = serde_json::to_value(manager.history_page(20).unwrap()).unwrap();
    let batch = history["records"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == jobs[0].playlist_id.unwrap().to_string())
        .unwrap();
    assert_eq!(batch["reuse"]["url"], format!("{base}/playlist"));
    assert_eq!(batch["reuse"]["options"]["maxHeight"], 720);
    assert_eq!(batch["reuse"]["playlistItems"].as_array().unwrap().len(), 3);
    assert_eq!(batch["filenames"].as_array().unwrap().len(), 1);
    assert_eq!(batch["accessibleFiles"], serde_json::json!([0]));
    assert_eq!(
        batch["outcomes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["status"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["saved", "failed", "cancelled"]
    );
    assert!(
        requests
            .lock()
            .unwrap()
            .iter()
            .all(|(path, _)| path != "/last.mp4")
    );
    server.abort();
}

async fn wait_for_playlist_source(
    workbenches: &lvovd_core::workbenches::Workbenches,
    workbench: Uuid,
) -> lvovd_core::workbenches::PlaylistIntake {
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let snapshot = workbenches.snapshot(workbench).unwrap();
            if snapshot.importing
                && let Some(progress) = snapshot.playlist_intake
                && progress.added > 0
            {
                return progress;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the first playlist source arrived before the next request")
}

#[tokio::test]
async fn real_single_url_review_acquire_retry_cancel_and_collision_safe_publication() {
    let root = tempfile::tempdir().unwrap();
    let tools = tools();
    let bytes = Arc::new(fixture(&tools, &root.path().join("fixture.mp4"), true).await);
    let audio_only = Arc::new(fixture(&tools, &root.path().join("audio.mp4"), false).await);
    let source = Arc::new(std::sync::Mutex::new(bytes.clone()));
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let url = format!("http://{}/fixture.mp4", listener.local_addr().unwrap());
    let requests = Arc::new(AtomicUsize::new(0));
    let stalled = Arc::new(AtomicBool::new(false));
    let stop = CancellationToken::new();
    let server = tokio::spawn({
        let source = source.clone();
        let requests = requests.clone();
        let stalled = stalled.clone();
        let stop = stop.clone();
        async move {
            loop {
                let (mut socket, _) = tokio::select! { _=stop.cancelled()=>return, incoming=listener.accept()=>incoming.unwrap() };
                let bytes = source.lock().unwrap().clone();
                let stall = stalled.load(Ordering::SeqCst);
                let stop = stop.clone();
                let requests = requests.clone();
                tokio::spawn(async move {
                    let mut request = [0; 8192];
                    let Ok(used) = socket.read(&mut request).await else {
                        return;
                    };
                    let line = String::from_utf8_lossy(&request[..used]);
                    let method = line.split_ascii_whitespace().next().unwrap_or("");
                    if !matches!(method, "HEAD" | "GET") || !line.contains(" /fixture.mp4 ") {
                        return;
                    }
                    requests.fetch_add(1, Ordering::SeqCst);
                    if stall {
                        stop.cancelled().await;
                        return;
                    }
                    let headers = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        bytes.len()
                    );
                    if socket.write_all(headers.as_bytes()).await.is_ok() && method == "GET" {
                        let _ = socket.write_all(&bytes).await;
                    }
                });
            }
        }
    });
    let history_path = root.path().join("download-history.json");
    let manager = Downloads::with_history(
        &root.path().join("sessions"),
        tools.clone(),
        history_path.clone(),
    )
    .unwrap();
    let mut events = manager.subscribe();
    let (one, two) = tokio::join!(manager.preview(url.clone()), manager.preview(url.clone()));
    let view = one.unwrap();
    assert_eq!(view.preview_id, two.unwrap().preview_id);
    assert!(view.can_download);
    assert_eq!(view.profile, Profile::Maximum);
    assert!(view.filename.ends_with(".mp4"));
    assert!(view.artwork.is_none());
    let output = root.path().join("output");
    std::fs::create_dir(&output).unwrap();
    assert!(manager.enqueue(Uuid::new_v4(), output.clone()).is_err());
    let job = manager.enqueue(view.preview_id, output.clone()).unwrap()[0];
    std::fs::remove_dir(&output).unwrap(); // destination disconnected after admission
    wait_for(&manager, &mut events, job, DownloadStatus::SaveFailed).await;
    assert_eq!(manager.page(0).jobs[0].status, DownloadStatus::SaveFailed);
    assert!(manager.needs_quit_confirmation());
    let finished = manager.snapshot();
    let progress = finished.jobs[0]
        .progress
        .as_ref()
        .expect("real yt-dlp emitted progress");
    assert_eq!(progress.percent, Some(100.0));
    let requests_before_retry = requests.load(Ordering::SeqCst);
    std::fs::create_dir(&output).unwrap();
    std::fs::write(output.join(&view.filename), b"earlier file").unwrap();
    manager.retry_save(job, output.clone()).unwrap();
    wait_for(&manager, &mut events, job, DownloadStatus::Saved).await;
    assert_eq!(requests.load(Ordering::SeqCst), requests_before_retry);
    let saved = manager.exported_path(job).unwrap();
    assert_ne!(saved, output.join(&view.filename));
    assert_eq!(std::fs::read(&saved).unwrap(), *bytes);
    assert_eq!(
        std::fs::read(output.join(&view.filename)).unwrap(),
        b"earlier file"
    );

    stalled.store(true, Ordering::SeqCst);
    let first = manager.enqueue(view.preview_id, output.clone()).unwrap()[0];
    let second = manager.enqueue(view.preview_id, output.clone()).unwrap()[0];
    manager.cancel(second).unwrap();
    wait_for(&manager, &mut events, first, DownloadStatus::Downloading).await;
    tokio::time::timeout(Duration::from_secs(30), async {
        while requests.load(Ordering::SeqCst) == requests_before_retry {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the queued worker reached the source");
    manager.cancel(first).unwrap();
    wait_for(&manager, &mut events, first, DownloadStatus::Cancelled).await;
    assert_eq!(
        manager.snapshot().jobs.last().unwrap().status,
        DownloadStatus::Cancelled
    );
    assert!(!manager.needs_quit_confirmation());
    // The original URL now serves an audio-only MP4. Reuse the review to
    // exercise validation of the actual downloaded streams before publication.
    stalled.store(false, Ordering::SeqCst);
    *source.lock().unwrap() = audio_only;
    let changed = manager.enqueue(view.preview_id, output.clone()).unwrap()[0];
    wait_for(&manager, &mut events, changed, DownloadStatus::Failed).await;
    let page = manager.page(0);
    assert_eq!(page.failures, 1);
    assert_eq!(page.total, 3);
    assert!(page.jobs.iter().all(|row| row.job_id != changed));
    assert!(manager.exported_path(changed).is_err());
    assert_eq!(std::fs::read_dir(&output).unwrap().count(), 2);
    std::fs::write(&saved, b"replaced content").unwrap();
    assert!(manager.exported_path(job).is_err());
    stalled.store(true, Ordering::SeqCst);
    let active_on_quit = manager.enqueue(view.preview_id, output.clone()).unwrap()[0];
    wait_for(
        &manager,
        &mut events,
        active_on_quit,
        DownloadStatus::Downloading,
    )
    .await;
    let queued_on_quit = manager.enqueue(view.preview_id, output.clone()).unwrap()[0];
    assert_eq!(
        manager.snapshot().jobs.last().unwrap().status,
        DownloadStatus::Queued
    );
    manager.shutdown().await.unwrap();
    let reopened = Downloads::with_history(root.path(), tools, history_path).unwrap();
    let history = serde_json::to_value(reopened.history_page(20).unwrap()).unwrap();
    let records = history["records"].as_array().unwrap();
    assert_eq!(records.len(), 6);
    for (id, status) in [
        (first, "cancelled"),
        (second, "cancelled"),
        (changed, "failed"),
        (active_on_quit, "cancelled"),
        (queued_on_quit, "cancelled"),
    ] {
        let row = records
            .iter()
            .find(|row| row["id"] == id.to_string())
            .unwrap();
        assert_eq!(row["outcomes"][0]["status"], status);
        assert!(row["outcomes"][0]["explanation"].as_str().is_some());
        assert_eq!(row["reuse"]["url"], url);
        assert_eq!(row["filenames"], serde_json::json!([]));
        assert_eq!(row["accessibleFiles"], serde_json::json!([]));
    }
    assert!(saved.exists());
    stop.cancel();
    server.await.unwrap();
}
