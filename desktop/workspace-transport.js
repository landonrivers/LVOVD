'use strict';
// Presentation adapter for the released editor. Every operation is an explicit
// native command; endpoint-shaped names here never start an HTTP request.
(function(root) {
  const native = root.LVOVDNative;
  let active = null, current = null, revision = 0, connection = 0;
  let destinationId = null;
  function saveDestination() {
    if (!destinationId) throw new Error('Choose an output folder under Save to, then try again.');
    return destinationId;
  }
  const ready = native.call('desktop_handshake').then(value => {
    if (value.protocolVersion !== 1) throw new Error('The desktop interface and backend versions do not match.');
    return value;
  });
  function projection(value, epoch) {
    if (!value || connection !== epoch || value.workbenchId !== active) return null;
    if (current?.workbenchId === value.workbenchId && (value.revision < current.revision || value.queueRevision < current.queueRevision)) value = current;
    else { current = value; revision++; }
    const jobs = value.jobs.map(job => { const failure = job.failure?.workspaceFailure || job.failure; return { ...job, workspaceId: job.sourceId, message: job.failure?.message, failure: failure && { ...failure, explanation: failure.explanation || job.failure.message } }; });
    return { id: value.workbenchId, revision, connectionEpoch: connection, limits: { maxEntries: 20 }, jobs,
      intakeFailure: value.intakeFailure, importing: value.importing, editorAcquisitionId: value.editorAcquisitionId, playlistIntake: value.playlistIntake,
      removedCleanup: value.cleanup.map(id => ({ workspaceId: id, name: 'Removed file', status: value.failedCleanup.includes(id) ? 'failed' : 'pending', message: value.failedCleanup.includes(id) ? 'Retry temporary-file cleanup.' : 'Waiting for active resources to close.' })),
      workspaces: value.sources.map(source => {
        const id = source.assetId, preview = value.previews.find(p => p.sourceAssetId === id), waveform = value.waveforms.find(p => p.sourceAssetId === id);
        const editor = value.editors.find(p => p.sourceId === id) || { eligible: false };
        const job = jobs.find(j => j.sourceId === id), result = value.results.find(r => r.sourceId === id);
        const output = result && { ...result, assetId: result.resultId, planKey: result.review.key, processingSnapshot: result.review,
          savedFilename: value.savedResults?.[result.resultId],
          downloadUrl: native.mediaUrl(result.resultId), playbackUrl: result.mime ? native.mediaUrl(result.resultId) : null };
        const duration = job?.durationSeconds || job?.result?.review?.output?.durationSeconds || result?.review?.output?.durationSeconds || editor.durationSeconds;
        const progress = job?.progress;
        const encoding = job?.status === 'running' && !progress?.validating;
        let percent = null, message = job?.message;
        if (encoding && Number.isFinite(progress?.outTimeUs) && duration > 0) {
          const completedPasses = Math.max(0, progress.pass - 1);
          percent = Math.min(99, (completedPasses * 100 + progress.outTimeUs / (duration * 10000)) / Math.max(1, progress.passes));
        }
        if (job?.status === 'running') {
          message = progress?.validating ? 'Validating output…' : progress?.passes === 2
            ? `Pass ${progress.pass} of 2 · Attempt ${progress.attempt}` : 'Processing…';
        } else if (job?.status === 'cancelling') message = 'Cancelling…';
        return { id, sourceAssetId: id, purpose: 'local', source: { name: source.name, size: source.size, origin: source.origin || 'local' }, inspection: source.inspection.media,
          status: 'ready', activeOperation: preview?.status === 'preparing' ? 'proxying' : null,
          processingRevision: value.processingRevisions.find(([sourceId]) => sourceId === id)?.[1] ?? null,
          editor: { ...editor, operationId: preview?.operationId, status: preview?.status || 'idle', message: preview?.message }, waveform: waveform || { status: 'idle' },
          playback: preview?.status === 'ready' && preview.assetId ? { assetId: preview.assetId, role: preview.proxy ? 'playback-proxy' : 'original', proxy: preview.proxy, mime: source.inspection.media?.video ? 'video/mp4' : 'audio/mp4', url: native.mediaUrl(preview.assetId) } : null,
          conversion: { status: job?.status || (result ? 'ready' : 'idle'), percent, message,
            failure: job?.failure, output, cleanupPending: value.failedCleanup.includes(id) },
          outputCleanup: { blocked: value.failedCleanup.includes(id) } };
      }).concat((value.playlistIntake?.pending || []).map(item => ({
        id: item.id, sourceAssetId: null, source: { name: item.title, size: null, origin: 'url' },
        status: item.acquiring ? 'acquiring' : 'waiting', intakePending: true,
        message: item.acquiring ? 'Acquiring source video…' : 'Waiting to add this playlist video.',
        editor: { eligible: false }, playback: null
      }))) };
  }
  const scoped = sourceId => {
    if (!active) throw new Error('Local Media is not connected. Reopen the application.');
    return { workbenchId: active, sourceId };
  };
  async function perform(path, body, method, query) {
    await ready;
    const epoch = connection;
    if (path === '/api/processing/collection') {
      const result = await native.call('create_workbench');
      if (epoch !== connection) throw new Error('The active workbench changed.');
      if (active !== result.workbenchId) current = null;
      active = result.workbenchId;
      return { collection: projection(result, epoch) };
    }
    if (path === '/api/processing/collections') {
      const entries = await native.call('list_workbenches');
      return { collections: entries.filter(e => e.discarded).map(e => ({ id: e.workbenchId, names: [], files: 0, busy: e.importing, available: true,
        cleanup: e.cleanup.map(id => ({ workspaceId: id, status: e.failedCleanup.includes(id) ? 'failed' : 'pending' })) })) };
    }
    if (path === '/api/processing/plan') {
      if (body.workspaceId !== body.sourceAssetId) throw new Error('The review belongs to another source.');
      const plan = await native.call('review_processing', { request: { ...scoped(body.sourceAssetId), draftRevision: body.draftRevision, settings: body.settings, editPlan: body.editPlan } });
      return { plan: { ...plan, workspaceId: body.workspaceId } };
    }
    if (path === '/api/processing/queue') {
      return { collection: projection(await native.call('queue_processing', { request: { workbenchId: body.collectionId,
        entries: body.entries.map(e => ({ sourceId: e.sourceAssetId, key: e.planKey, acknowledgements: e.acknowledgedWarnings || [] })) } }), epoch) };
    }
    if (path === '/api/processing/queue/cancel') {
      if (active !== body.collectionId) throw new Error('The active workbench changed.');
      const job = body.workspaceId && current?.jobs.find(j => j.sourceId === body.workspaceId
        && j.id === body.jobId && ['queued', 'running', 'cancelling'].includes(j.status));
      if (body.workspaceId && !job) throw new Error('This processing job has finished or expired.');
      return { collection: projection(await native.call('cancel_processing', { request: { workbenchId: body.collectionId, jobId: job?.id || null } }), epoch) };
    }
    if (path === '/api/workspace' && method === 'DELETE') {
      const result = await native.call('remove_source', { request: scoped(query.get('workspace')) });
      return { cleanup: { status: result.cleanup.includes(query.get('workspace')) ? 'pending' : 'complete' } };
    }
    if (path === '/api/processing/cleanup' || path === '/api/conversion/cleanup') {
      const result = await native.call('cleanup_workbench', { request: { workbenchId: body.collectionId || active } });
      return { collection: projection(result, epoch) };
    }
    if (path === '/api/processing/collection/remove') {
      return { collection: projection(await native.call('discard_workbench', { request: { workbenchId: body.collectionId } }), epoch) };
    }
    if (path === '/api/workspace/editor' || path === '/api/workspace/waveform') {
      const sourceId = body.sourceAssetId || query.get('sourceAssetId'), workspaceId = body.workspaceId || query.get('workspaceId');
      if (sourceId !== workspaceId) throw new Error('The request belongs to another source.');
      if (method === 'DELETE') { await native.call('cancel_waveform', { request: { ...scoped(sourceId), operationId: body.operationId } }); return {}; }
      if (method === 'GET') return native.call('waveform_window', { request: { ...scoped(sourceId), operationId: query.get('operationId'),
        startSeconds: Number(query.get('startSeconds')), endSeconds: Number(query.get('endSeconds')), points: Number(query.get('points')) } });
      const collection = projection(await native.call(path.endsWith('/editor') ? 'prepare_editor' : 'prepare_waveform', { request: scoped(sourceId) }), epoch);
      const workspace = collection?.workspaces.find(w => w.id === sourceId);
      if (!workspace) throw new Error('The selected file is no longer available.');
      return { workspace };
    }
    throw new Error('This operation is not available in the desktop application yet.');
  }
  root.LVOVDWorkspaceTransport = Object.freeze({ ready,
    async request(url, options = {}) {
      const [path, rawQuery = ''] = url.split('?');
      try {
        if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const value = await perform(path, JSON.parse(options.body || '{}'), options.method || 'GET', new URLSearchParams(rawQuery));
        if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        return { ok: true, status: 200, json: async () => value };
      } catch (error) {
        if (error.name === 'AbortError') throw error;
        return { ok: false, status: error.code === 'ASSET_GONE' ? 404 : 400, json: async () => ({ error: error.message }) };
      }
    },
    async subscribe(id, accept, expired) {
      if (active !== id) current = null;
      active = id;
      const epoch = ++connection;
      return native.subscribe(id, value => {
        if (connection !== epoch || active !== id) return;
        if (!value) {
          current = null;
          active = null;
          connection++;
          expired();
          return;
        }
        const collection = projection(value, epoch);
        if (collection) accept(collection);
      });
    },
    async pick(id) { return native.call('pick_source', { request: { workbenchId: id } }); },
    async editDownloadSource(request) {
      const epoch = connection;
      const result = await native.call('edit_download_source', { request });
      return { sourceId: result.sourceId, collection: projection(result.snapshot, epoch) };
    },
    async importDownloadPlaylist(request) {
      const epoch = connection;
      const result = await native.call('import_playlist', { request });
      return result.discarded ? null : projection(result, epoch);
    },
    async editSavedVideo(request) {
      const epoch = connection;
      const result = await native.call('edit_saved_video', { request });
      return { sourceId: result.sourceId, collection: projection(result.snapshot, epoch) };
    },
    async save(output) {
      return native.call('save_result', { request: { workbenchId: active, resultId: output.assetId, destinationId: saveDestination() } });
    },
    async saveAll(workbenchId, outputs) {
      return native.call('save_results', { request: { workbenchId, resultIds: outputs.map(o => o.assetId), destinationId: saveDestination() } });
    },
    setSaveDestination(id) { destinationId = id; },
    openFolder(workbenchId, receiptId) { return native.call('open_result_folder', { request: { workbenchId, receiptId } }); },
    showSavedResult(workbenchId, resultId, reveal) { return native.call('show_saved_result', { request: { workbenchId, resultId, reveal } }); },
    preview(output) {
      root.document.dispatchEvent(new CustomEvent('lvovd:preview-result', { detail: { url: output.playbackUrl, name: output.filename, audio: !output.inspection?.video } }));
    },
    cancelPreview(sourceId, operationId) { return native.call('cancel_editor', { request: { ...scoped(sourceId), operationId } }).catch(() => {}); },
    owner() { return active; }
  });
})(globalThis);
