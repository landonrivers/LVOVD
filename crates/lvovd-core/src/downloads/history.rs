use crate::{AppError, Result};
use serde::{Deserialize, Serialize};
use std::{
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
}

#[derive(Serialize, Deserialize)]
struct Document {
    version: u8,
    records: Vec<HistoryRecord>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPage {
    records: Vec<HistoryRecord>,
    has_more: bool,
}

#[derive(Default)]
pub(super) struct CompletedHistory {
    path: Option<PathBuf>,
    pending: Mutex<Vec<HistoryRecord>>,
}

impl CompletedHistory {
    pub(super) fn new(path: PathBuf) -> Self {
        Self {
            path: Some(path),
            ..Self::default()
        }
    }

    pub(super) fn record(&self, record: HistoryRecord) {
        let mut pending = self.pending.lock().unwrap();
        pending.insert(0, record);
        pending.truncate(MAX_RECORDS);
        // Saving a video has already succeeded. A failed history write keeps
        // the record pending for the next save or an explicit history retry.
        let _ = self.read_and_flush(&mut pending);
    }

    pub(super) fn page(&self, limit: usize) -> Result<HistoryPage> {
        let mut pending = self.pending.lock().unwrap();
        let mut records = self.read_and_flush(&mut pending)?;
        let limit = limit.clamp(1, MAX_RECORDS);
        let has_more = records.len() > limit;
        records.truncate(limit);
        Ok(HistoryPage { records, has_more })
    }

    fn read_and_flush(&self, pending: &mut Vec<HistoryRecord>) -> Result<Vec<HistoryRecord>> {
        let Some(path) = &self.path else {
            return Ok(pending.clone());
        };
        let mut records = match File::open(path) {
            Ok(file) => {
                let mut bytes = Vec::new();
                file.take(MAX_BYTES + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| read_error())?;
                if bytes.len() as u64 > MAX_BYTES {
                    return Err(read_error());
                }
                let doc: Document = serde_json::from_slice(&bytes).map_err(|_| read_error())?;
                if doc.version != 1 || doc.records.len() > MAX_RECORDS {
                    return Err(read_error());
                }
                doc.records
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(_) => return Err(read_error()),
        };
        if pending.is_empty() {
            return Ok(records);
        }
        records.retain(|record| !pending.iter().any(|new| new.id == record.id));
        records.splice(0..0, pending.iter().cloned());
        records.truncate(MAX_RECORDS);
        let parent = path.parent().ok_or_else(write_error)?;
        let doc = Document {
            version: 1,
            records,
        };
        let bytes = serde_json::to_vec(&doc).map_err(|_| write_error())?;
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
        pending.clear();
        Ok(doc.records)
    }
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
    fn retry_recovers_pending_history_without_replacing_an_unreadable_store() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("history.json");
        std::fs::write(&path, b"broken").unwrap();
        let history = CompletedHistory::new(path.clone());
        history.record(HistoryRecord {
            id: Uuid::new_v4(),
            title: "Fixture".into(),
            saved_at: 1,
            filenames: vec!["fixture.mp4".into()],
        });
        assert!(history.page(20).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"broken");
        std::fs::rename(&path, root.path().join("unreadable.json")).unwrap();
        assert_eq!(history.page(20).unwrap().records.len(), 1);
        let restarted = CompletedHistory::new(path);
        assert_eq!(
            restarted.page(20).unwrap().records[0].filenames,
            ["fixture.mp4"]
        );
    }
}
