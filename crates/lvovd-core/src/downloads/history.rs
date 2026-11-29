use crate::{AppError, Result, owned_file::Seal};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::File,
    io::{Read, Write},
    path::PathBuf,
    sync::Mutex,
};
use uuid::Uuid;

const MAX_RECORDS: usize = 200;
const MAX_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryRecord {
    pub(super) id: Uuid,
    pub(super) title: String,
    pub(super) saved_at: u64,
    pub(super) filenames: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) reuse: Option<HistoryRequest>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct HistoryRequest {
    pub(super) url: String,
    pub(super) options: super::DownloadOptions,
}

#[derive(Serialize, Deserialize)]
struct Document {
    version: u8,
    records: Vec<HistoryRecord>,
    #[serde(default)]
    exports: BTreeMap<Uuid, Vec<ExportReceipt>>,
}

impl Default for Document {
    fn default() -> Self {
        Self {
            version: 2,
            records: Vec::new(),
            exports: BTreeMap::new(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct ExportReceipt {
    pub(super) path: PathBuf,
    pub(super) seal: Seal,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HistoryRow {
    #[serde(flatten)]
    record: HistoryRecord,
    accessible_files: Vec<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPage {
    records: Vec<HistoryRow>,
    has_more: bool,
}

#[derive(Default)]
pub(super) struct CompletedHistory {
    path: Option<PathBuf>,
    pending: Mutex<Vec<(HistoryRecord, Vec<ExportReceipt>)>>,
}

impl CompletedHistory {
    pub(super) fn new(path: PathBuf) -> Self {
        Self {
            path: Some(path),
            ..Self::default()
        }
    }

    pub(super) fn record(&self, record: HistoryRecord, exports: Vec<ExportReceipt>) {
        let mut pending = self.pending.lock().unwrap();
        pending.insert(0, (record, exports));
        pending.truncate(MAX_RECORDS);
        // Saving a video has already succeeded. A failed history write keeps
        // the record pending for the next save or an explicit history retry.
        let _ = self.read_and_flush(&mut pending);
    }

    pub(super) fn page(&self, limit: usize) -> Result<HistoryPage> {
        let mut pending = self.pending.lock().unwrap();
        let doc = self.read_and_flush(&mut pending)?;
        let limit = limit.clamp(1, MAX_RECORDS);
        let has_more = doc.records.len() > limit;
        let records = doc
            .records
            .into_iter()
            .take(limit)
            .map(|record| {
                let accessible_files = doc
                    .exports
                    .get(&record.id)
                    .into_iter()
                    .flatten()
                    .enumerate()
                    .filter_map(|(index, receipt)| receipt.matches(&record, index).then_some(index))
                    .collect();
                HistoryRow {
                    record,
                    accessible_files,
                }
            })
            .collect();
        Ok(HistoryPage { records, has_more })
    }

    pub(super) fn exported_file(&self, id: Uuid, index: usize) -> Result<PathBuf> {
        let doc = self.read_and_flush(&mut self.pending.lock().unwrap())?;
        let record = doc
            .records
            .iter()
            .find(|record| record.id == id)
            .ok_or_else(location_unknown)?;
        let receipt = doc
            .exports
            .get(&id)
            .and_then(|files| files.get(index))
            .filter(|receipt| receipt.matches(record, index))
            .ok_or_else(location_unknown)?;
        receipt.seal.check(&receipt.path).map_err(|_| {
            AppError::new(
                "EXPORT_CHANGED",
                "The saved file was moved, replaced or removed.",
            )
        })?;
        Ok(receipt.path.clone())
    }

    pub(super) fn remove(&self, id: Option<Uuid>) -> Result<()> {
        let mut pending = self.pending.lock().unwrap();
        let mut doc = Document::default();
        if let Some(id) = id {
            doc = self.read()?;
            doc.merge(&pending);
            doc.records.retain(|record| record.id != id);
            doc.exports.remove(&id);
            doc.version = 2;
        }
        self.persist(&doc)?;
        // Commit the metadata change before dropping pending records.
        pending.retain(|(record, _)| self.path.is_none() && id.is_some_and(|id| id != record.id));
        Ok(())
    }

    fn read(&self) -> Result<Document> {
        match self.path.as_deref().map(File::open).transpose() {
            Ok(Some(file)) => {
                let mut bytes = Vec::new();
                file.take(MAX_BYTES + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| read_error())?;
                if bytes.len() as u64 > MAX_BYTES {
                    return Err(read_error());
                }
                let doc: Document = serde_json::from_slice(&bytes).map_err(|_| read_error())?;
                if !matches!(doc.version, 1 | 2) || doc.records.len() > MAX_RECORDS {
                    return Err(read_error());
                }
                Ok(doc)
            }
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(read_error()),
            _ => Ok(Document::default()),
        }
    }

    fn read_and_flush(
        &self,
        pending: &mut Vec<(HistoryRecord, Vec<ExportReceipt>)>,
    ) -> Result<Document> {
        let mut doc = self.read()?;
        if !pending.is_empty() {
            doc.merge(pending);
            if self.path.is_some() {
                self.persist(&doc)?;
                pending.clear();
            }
        }
        Ok(doc)
    }

    fn persist(&self, doc: &Document) -> Result<()> {
        let Some(path) = self.path.as_deref() else {
            return Ok(());
        };
        let parent = path.parent().ok_or_else(write_error)?;
        let bytes = serde_json::to_vec(doc).map_err(|_| write_error())?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err(write_error());
        }
        std::fs::create_dir_all(parent).map_err(|_| write_error())?;
        let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|_| write_error())?;
        temporary
            .write_all(&bytes)
            .and_then(|_| temporary.flush())
            .and_then(|_| temporary.as_file().sync_all())
            .map_err(|_| write_error())?;
        temporary.persist(path).map_err(|_| write_error())?;
        Ok(())
    }
}

impl Document {
    fn merge(&mut self, pending: &[(HistoryRecord, Vec<ExportReceipt>)]) {
        self.version = 2;
        self.records
            .retain(|record| !pending.iter().any(|(new, _)| new.id == record.id));
        self.records
            .splice(0..0, pending.iter().map(|(record, _)| record.clone()));
        self.records.truncate(MAX_RECORDS);
        for (record, exports) in pending {
            self.exports.insert(record.id, exports.clone());
        }
        self.exports
            .retain(|id, _| self.records.iter().any(|record| record.id == *id));
    }
}

impl ExportReceipt {
    fn matches(&self, record: &HistoryRecord, index: usize) -> bool {
        self.path.is_absolute()
            && !self
                .path
                .components()
                .any(|part| part == std::path::Component::ParentDir)
            && record.filenames.get(index).is_some_and(|name| {
                super::outputs::history_export_name(name)
                    && self.path.file_name().and_then(|file| file.to_str()) == Some(name.as_str())
            })
    }
}

fn location_unknown() -> AppError {
    AppError::new(
        "HISTORY_LOCATION_UNKNOWN",
        "This history entry has no recorded location for that file.",
    )
}

fn read_error() -> AppError {
    AppError::new(
        "HISTORY_READ",
        "Could not read Download History. Check access to the app’s settings folder and retry.",
    )
}

fn write_error() -> AppError {
    AppError::new(
        "HISTORY_WRITE",
        "Could not save Download History. Check free space and access to the app’s settings folder, then retry.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deleting_and_clearing_history_leaves_published_files_intact() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("history.json");
        let history = CompletedHistory::new(path.clone());
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let media = root.path().join("Fixture.mp4");
        std::fs::write(&media, b"keep this file").unwrap();
        for id in [first, second] {
            history.record(
                HistoryRecord {
                    id,
                    title: "Fixture".into(),
                    saved_at: 1,
                    filenames: vec!["Fixture.mp4".into()],
                    reuse: None,
                },
                vec![ExportReceipt {
                    path: media.clone(),
                    seal: Seal::capture(&media).unwrap(),
                }],
            );
        }
        history.remove(Some(first)).unwrap();
        let restarted = CompletedHistory::new(path.clone());
        assert!(restarted.exported_file(first, 0).is_err());
        assert_eq!(restarted.exported_file(second, 0).unwrap(), media);
        restarted.remove(None).unwrap();
        let cleared = CompletedHistory::new(path);
        assert!(cleared.page(20).unwrap().records.is_empty());
        assert!(cleared.exported_file(second, 0).is_err());
        assert_eq!(std::fs::read(media).unwrap(), b"keep this file");
    }

    #[test]
    fn legacy_history_does_not_guess_file_locations() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("history.json");
        let id = Uuid::new_v4();
        std::fs::write(root.path().join("fixture.mp4"), b"unrelated").unwrap();
        std::fs::write(&path, serde_json::to_vec(&serde_json::json!({
            "version":1, "records":[{"id":id,"title":"Legacy","savedAt":1,"filenames":["fixture.mp4"]}]
        })).unwrap()).unwrap();
        let history = CompletedHistory::new(path);
        assert!(
            history.page(20).unwrap().records[0]
                .accessible_files
                .is_empty()
        );
        assert_eq!(
            history.exported_file(id, 0).unwrap_err().code,
            "HISTORY_LOCATION_UNKNOWN"
        );
    }

    #[test]
    fn retry_recovers_pending_history_without_replacing_an_unreadable_store() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("history.json");
        std::fs::write(&path, b"broken").unwrap();
        let history = CompletedHistory::new(path.clone());
        history.record(
            HistoryRecord {
                id: Uuid::new_v4(),
                title: "Fixture".into(),
                saved_at: 1,
                filenames: vec!["fixture.mp4".into()],
                reuse: Some(HistoryRequest {
                    url: "https://example.invalid/fixture".into(),
                    options: super::super::DownloadOptions {
                        metadata: true,
                        ..Default::default()
                    },
                }),
            },
            Vec::new(),
        );
        assert!(history.page(20).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"broken");
        std::fs::rename(&path, root.path().join("unreadable.json")).unwrap();
        assert_eq!(history.page(20).unwrap().records.len(), 1);
        let restarted = CompletedHistory::new(path);
        let page = restarted.page(20).unwrap();
        let request = page.records[0].record.reuse.as_ref().unwrap();
        assert!(request.options.metadata);
        assert_eq!(request.url, "https://example.invalid/fixture");
        assert_eq!(
            restarted.page(20).unwrap().records[0].record.filenames,
            ["fixture.mp4"]
        );
    }
}
