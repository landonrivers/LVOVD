use crate::{AppState, download_destination::Destination};
use lvovd_core::{
    AppError, Result,
    downloads::{DownloadPage, DownloadPreview, Downloads},
};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{State, ipc::Channel};
use tauri_plugin_dialog::DialogExt;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PreviewRequest {
    url: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StartRequest {
    preview_id: Uuid,
    destination_id: Uuid,
    #[serde(default)]
    entry_ids: Vec<Uuid>,
    #[serde(default)]
    options: lvovd_core::downloads::DownloadOptions,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EditSourceRequest {
    workbench_id: Uuid,
    operation_id: Uuid,
    preview_id: Uuid,
    options: lvovd_core::downloads::EditorSourceOptions,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ImportPlaylistRequest {
    workbench_id: Uuid,
    operation_id: Uuid,
    preview_id: Uuid,
    entry_ids: Vec<Uuid>,
    options: lvovd_core::downloads::EditorSourceOptions,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CancelEditSource {
    workbench_id: Uuid,
    operation_id: Uuid,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EditSavedVideoRequest {
    workbench_id: Uuid,
    job_id: Uuid,
    index: usize,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EditSourceReply {
    source_id: Uuid,
    snapshot: lvovd_core::workbenches::Snapshot,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DownloadJobRequest {
    job_id: Uuid,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RetrySave {
    job_id: Uuid,
    destination_id: Uuid,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SubscribeDownloads {
    generation: u32,
    #[serde(default)]
    page: usize,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DownloadAck {
    connection_id: Uuid,
    revision: u64,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DownloadEnvelope {
    connection_id: Uuid,
    snapshot: DownloadPage,
}

#[derive(Default)]
pub(crate) struct DownloadSubscription {
    pub(crate) generation: u32,
    current: Option<DownloadConnection>,
}
struct DownloadConnection {
    id: Uuid,
    channel: Channel<DownloadEnvelope>,
    sent: u64,
    awaiting_ack: bool,
    page: usize,
}
impl DownloadSubscription {
    pub(crate) fn publish(&mut self, downloads: &Downloads) {
        let Some(connection) = self.current.as_mut() else {
            return;
        };
        if connection.awaiting_ack {
            return;
        }
        let snapshot = downloads.page(connection.page);
        if snapshot.revision <= connection.sent {
            return;
        }
        let revision = snapshot.revision;
        let page = snapshot.page;
        if connection
            .channel
            .send(DownloadEnvelope {
                connection_id: connection.id,
                snapshot,
            })
            .is_err()
        {
            self.current = None;
        } else {
            connection.sent = revision;
            connection.page = page;
            connection.awaiting_ack = true;
        }
    }
}

#[tauri::command]
pub(crate) fn subscribe_downloads(
    state: State<'_, AppState>,
    request: SubscribeDownloads,
    channel: Channel<DownloadEnvelope>,
) -> Result<DownloadEnvelope> {
    let mut subscription = state.download_subscription.lock().unwrap();
    if request.generation <= subscription.generation {
        return Err(AppError::new(
            "CONNECTION_STALE",
            "The download connection was replaced.",
        ));
    }
    let snapshot = state.downloads.page(request.page);
    let id = Uuid::new_v4();
    subscription.current = Some(DownloadConnection {
        id,
        channel,
        sent: snapshot.revision,
        awaiting_ack: true,
        page: snapshot.page,
    });
    subscription.generation = request.generation;
    Ok(DownloadEnvelope {
        connection_id: id,
        snapshot,
    })
}

#[tauri::command]
pub(crate) fn acknowledge_downloads(
    state: State<'_, AppState>,
    request: DownloadAck,
) -> Result<()> {
    let mut subscription = state.download_subscription.lock().unwrap();
    let connection = subscription
        .current
        .as_mut()
        .filter(|c| c.id == request.connection_id && c.sent == request.revision)
        .ok_or_else(|| {
            AppError::new("CONNECTION_STALE", "The download connection was replaced.")
        })?;
    connection.awaiting_ack = false;
    subscription.publish(&state.downloads);
    Ok(())
}

#[tauri::command]
pub(crate) fn download_destination(state: State<'_, AppState>) -> Option<Destination> {
    state.destinations.selected()
}

#[tauri::command]
pub(crate) async fn choose_download_destination(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<Destination>> {
    let _picker = state
        .picker_admission
        .try_lock()
        .map_err(|_| AppError::new("PICKER_BUSY", "Finish the current file dialog first."))?;
    #[cfg(feature = "test-driver")]
    let selected = std::env::var_os("LVOVD_DESKTOP_TEST_DOWNLOAD_FOLDER").map(PathBuf::from);
    #[cfg(not(feature = "test-driver"))]
    let selected: Option<PathBuf> = None;
    let folder = if selected.is_some() {
        selected
    } else {
        let (send, receive) = tokio::sync::oneshot::channel();
        app.dialog()
            .file()
            .set_title("Choose output folder")
            .pick_folder(move |path| {
                let _ = send.send(path);
            });
        let cancel = state.assets.cancellation();
        tokio::select! {
            _ = cancel.cancelled() => return Err(AppError::new("CLOSING", "The application is closing.")),
            value = receive => value.map_err(|_| AppError::new("DESTINATION_UNAVAILABLE", "The folder picker closed."))?
                .map(|p| p.into_path().map_err(|_| AppError::new("DESTINATION_UNAVAILABLE", "Choose a local folder."))).transpose()?
        }
    };
    let Some(folder) = folder else {
        return Ok(None);
    };
    let destinations = state.destinations.clone();
    tauri::async_runtime::spawn_blocking(move || destinations.remember(folder).map(Some))
        .await
        .map_err(|_| AppError::new("SETTINGS_WRITE", "Could not remember the download folder."))?
}

#[tauri::command]
pub(crate) async fn preview_download(
    state: State<'_, AppState>,
    request: PreviewRequest,
) -> Result<DownloadPreview> {
    state.downloads.preview(request.url).await
}

#[tauri::command]
pub(crate) async fn list_history(
    state: State<'_, AppState>,
    limit: usize,
) -> Result<lvovd_core::downloads::HistoryPage> {
    let owner = state.downloads.clone();
    tauri::async_runtime::spawn_blocking(move || owner.history_page(limit))
        .await
        .map_err(|_| {
            AppError::new(
                "HISTORY_READ",
                "Could not read Download History. Try again.",
            )
        })?
}

#[tauri::command]
pub(crate) async fn delete_history(state: State<'_, AppState>, id: Uuid) -> Result<()> {
    remove_history(&state, Some(id)).await
}

#[tauri::command]
pub(crate) async fn clear_history(state: State<'_, AppState>) -> Result<()> {
    remove_history(&state, None).await
}

async fn remove_history(state: &AppState, id: Option<Uuid>) -> Result<()> {
    let owner = state.downloads.clone();
    tauri::async_runtime::spawn_blocking(move || owner.remove_history(id))
        .await
        .map_err(|_| {
            AppError::new(
                "HISTORY_WRITE",
                "Could not update Download History. Try again.",
            )
        })?
}

#[tauri::command]
pub(crate) async fn edit_download_source(
    state: State<'_, AppState>,
    request: EditSourceRequest,
) -> Result<EditSourceReply> {
    let acquisition = state
        .downloads
        .review_editor(request.preview_id, request.options)?;
    let result = state
        .workbenches
        .edit_download_source(
            request.workbench_id,
            request.operation_id,
            state.downloads.clone(),
            acquisition,
        )
        .await;
    state.publish();
    result.map(|(source_id, snapshot)| EditSourceReply {
        source_id,
        snapshot,
    })
}
#[tauri::command]
pub(crate) async fn import_playlist(
    state: State<'_, AppState>,
    request: ImportPlaylistRequest,
) -> Result<lvovd_core::workbenches::Snapshot> {
    let downloads = state.downloads.clone();
    let entries =
        downloads.review_playlist_editor(request.preview_id, request.entry_ids, request.options)?;
    let snapshot = state
        .workbenches
        .import_playlist(
            request.workbench_id,
            request.operation_id,
            downloads,
            entries,
        )
        .await;
    state.publish();
    snapshot
}

#[tauri::command]
pub(crate) fn cancel_edit_download_source(
    state: State<'_, AppState>,
    request: CancelEditSource,
) -> Result<()> {
    state
        .workbenches
        .cancel_edit_download_source(request.workbench_id, request.operation_id)
}
#[tauri::command]
pub(crate) async fn edit_saved_video(
    state: State<'_, AppState>,
    request: EditSavedVideoRequest,
) -> Result<EditSourceReply> {
    let video = state.downloads.saved_video(request.job_id, request.index)?;
    let result = state
        .workbenches
        .edit_saved_video(request.workbench_id, video)
        .await;
    state.publish();
    result.map(|(source_id, snapshot)| EditSourceReply {
        source_id,
        snapshot,
    })
}
#[tauri::command]
pub(crate) async fn start_download(
    state: State<'_, AppState>,
    request: StartRequest,
) -> Result<()> {
    let folder = state.destinations.capture(request.destination_id)?;
    let owner = state.downloads.clone();
    tauri::async_runtime::spawn_blocking(move || {
        owner
            .enqueue_selected(
                request.preview_id,
                folder,
                request.options,
                request.entry_ids,
            )
            .map(|_| ())
    })
    .await
    .map_err(|_| AppError::new("DOWNLOAD_START", "Could not add the download. Try again."))?
}
#[tauri::command]
pub(crate) async fn cancel_download(
    state: State<'_, AppState>,
    request: DownloadJobRequest,
) -> Result<()> {
    state.downloads.cancel(request.job_id)
}
#[tauri::command]
pub(crate) async fn retry_download_save(
    state: State<'_, AppState>,
    request: RetrySave,
) -> Result<()> {
    let folder = state.destinations.capture(request.destination_id)?;
    let owner = state.downloads.clone();
    tauri::async_runtime::spawn_blocking(move || owner.retry_save(request.job_id, folder))
        .await
        .map_err(|_| AppError::new("SAVE_FAILED", "Could not restart saving. Try again."))?
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ExportRequest {
    job_id: Uuid,
    #[serde(default)]
    index: usize,
    #[serde(default)]
    history: bool,
}
#[tauri::command]
pub(crate) async fn open_download(
    state: State<'_, AppState>,
    request: ExportRequest,
) -> Result<()> {
    export_action(&state, request, false).await
}
#[tauri::command]
pub(crate) async fn reveal_download(
    state: State<'_, AppState>,
    request: ExportRequest,
) -> Result<()> {
    export_action(&state, request, true).await
}
async fn export_action(state: &AppState, request: ExportRequest, reveal: bool) -> Result<()> {
    let owner = state.downloads.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let path = if request.history {
            owner.history_export(request.job_id, request.index)?
        } else {
            owner.exported_file(request.job_id, request.index)?
        };
        crate::export_actions::show(&path, reveal)
    })
    .await
    .map_err(|_| AppError::new("EXPORT_OPEN", "Could not open the saved file."))?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn renderer_can_only_reference_reviewed_inputs_and_native_destinations() {
        let id = Uuid::new_v4();
        let value = serde_json::json!({"previewId":id, "destinationId":id});
        assert!(serde_json::from_value::<StartRequest>(value.clone()).is_ok());
        for field in ["path", "url", "filename", "args", "executable"] {
            let mut excess = value.clone();
            excess[field] = "/untrusted".into();
            assert!(serde_json::from_value::<StartRequest>(excess).is_err());
        }
        assert!(
            serde_json::from_value::<DownloadJobRequest>(
                serde_json::json!({"jobId":id,"path":"/untrusted"})
            )
            .is_err()
        );
        let editor = serde_json::json!({
            "workbenchId": id, "operationId": id, "previewId": id,
            "options": {"content":"av", "profile":"compatible", "maxHeight":null, "formatIds":[]}
        });
        serde_json::from_value::<EditSourceRequest>(editor.clone()).expect("reviewed editor input");
        for field in ["url", "path", "filename", "destinationId"] {
            let mut excess = editor.clone();
            excess[field] = "/untrusted".into();
            assert!(serde_json::from_value::<EditSourceRequest>(excess).is_err());
        }
        assert!(
            serde_json::from_value::<CancelEditSource>(serde_json::json!({"workbenchId":id}))
                .is_err()
        );
    }
}
