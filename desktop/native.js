'use strict';
// No HTTP fallback: an accidentally opened browser copy has no desktop authority.
(function exposeNative(root) {
  const allowed = new Set(['desktop_handshake', 'prepare_editor', 'save_result', 'save_results', 'prepare_waveform', 'cancel_editor', 'cancel_waveform', 'waveform_window', 'runtime_health', 'create_workbench', 'list_workbenches', 'subscribe_workbench', 'acknowledge_workbench', 'review_render', 'review_conversion', 'review_processing', 'queue_processing', 'cancel_processing', 'discard_workbench', 'cleanup_workbench', 'cancel_intake', 'pick_source', 'remove_source', 'shutdown_desktop']);
  let connectionGeneration = 0, disposeCurrent = () => {};
  allowed.add('open_result_folder');
  allowed.add('show_saved_result');
  allowed.add('edit_download_source');
  allowed.add('import_playlist');
  allowed.add('edit_saved_video');
  allowed.add('list_history');
  allowed.add('delete_history');
  allowed.add('clear_history');
  allowed.add('cancel_edit_download_source');
  for (const name of ['download_destination', 'choose_download_destination', 'preview_download', 'start_download', 'cancel_download', 'retry_download_save', 'open_download', 'reveal_download', 'subscribe_downloads', 'acknowledge_downloads']) allowed.add(name);
  root.LVOVDNative = Object.freeze({
    async call(command, args = {}) {
      if (!allowed.has(command)) throw new Error('Unknown desktop operation.');
      if (!root.__TAURI__?.core) throw new Error('Open lvovd.exe instead of this HTML file. The Windows development build is in target/debug. If it has not been built yet, run npm run build:desktop from the project folder.');
      try {
        const result = await root.__TAURI__.core.invoke(command, args);
        if (command === 'desktop_handshake') connectionGeneration = Math.max(connectionGeneration, result.connectionGeneration);
        return result;
      }
      catch (error) { throw Object.assign(new Error(error?.message || String(error)), { code: error?.code }); }
    },
    async subscribe(workbenchId, onSnapshot) {
      disposeCurrent();
      const generation = ++connectionGeneration;
      const channel = new root.__TAURI__.core.Channel();
      let active = true, connectionId = null, last = null, heartbeat = null;
      const acknowledge = () => last && this.call('acknowledge_workbench', { request: {
        connectionId, revision: last.revision, queueRevision: last.queueRevision
      } }).catch(() => {});
      const accept = value => {
        if (!active || generation !== connectionGeneration || value.connectionId !== connectionId) return;
        const snapshot = value.snapshot;
        if (snapshot && (snapshot.workbenchId !== workbenchId || (last &&
          (snapshot.revision < last.revision || snapshot.queueRevision < last.queueRevision)))) return;
        last = snapshot;
        try { onSnapshot(snapshot); } finally { acknowledge(); }
      };
      const dispose = () => { active = false; clearInterval(heartbeat); channel.onmessage = () => {}; };
      disposeCurrent = dispose;
      channel.onmessage = accept;
      try {
        const initial = await this.call('subscribe_workbench', { request: { workbenchId, generation }, channel });
        if (!active || generation !== connectionGeneration) return dispose;
        connectionId = initial.connectionId;
        accept(initial);
        heartbeat = setInterval(acknowledge, 15000);
        return dispose;
      } catch (error) { dispose(); throw error; }
    },
    mediaUrl(assetId) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(assetId)) throw new Error('Invalid media identity.');
      return root.__TAURI__.core.convertFileSrc(assetId, 'lvovd-media');
    }
  });
})(globalThis);
