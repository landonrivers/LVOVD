'use strict';

(function attachLocalWorkspace(root) {
  if (!root.document) return;
  const document = root.document, $ = selector => document.querySelector(selector);
  const panel = $('#media-workspace-panel');
  if (!panel) return;
  const transport = root.LVOVDWorkspaceTransport;
  const request = transport?.request || root.fetch.bind(root);
  const editor = root.LVOVDEditorView, facts = root.LVOVDMediaFacts, profiles = root.LVOVDProcessingProfile;
  const intake = $('#media-drop-zone'), input = $('#media-file-input'), choose = $('#media-choose-button');
  const ready = $('#local-media-ready'), status = $('#workspace-status'), progress = $('#workspace-progress');
  const settingsForm = $('#processing-settings'), start = $('#conversion-start'), retry = $('#conversion-retry'), cancel = $('#conversion-cancel');
  let generation = 0, workspaceId = null, snapshot = null, upload = null, starting = false, source = null, profile = null;
  let plan = null, planVersion = 0, planBusy = false, reviewInFlight = false, reviewQueued = false, reviewTimer = null, retryTimer = null;
  let operationRequest = false, discarding = false, resetting = false;
  const entries = new Map(), cleanupIds = new Set(), removedIds = new Set(), removedDuringUpload = new Set();
  const removals = new Map();
  let messageVersion = 0;
  let collectionId = null, collectionPromise = null, collectionRevision = -1, jobs = [], limits = { maxEntries: 20 }, pendingUploads = [], uploadName = null;
  let batchVersion = 0, batchPlans = [], batchBusy = false;
  let allDownloads = null;
  let savedFolder = null;
  let uploadGeneration = 0;
  let removedCleanup = new Map(), cleanupBusy = false;
  let acquiring = false, importStarting = false, importRequest = null, intakeBatch = null;
  let nativeImporting = false;
  const acquiredPreviews = new Map();
  let sharedSettings = profiles.defaults();
  let recoveryItems = [], recoveryBusy = false, recoveryVersion = 0;
  let connectionEpoch = 0;

  const processingHelp = {
    relationship: ['Choose what to control', 'The fields are linked, but one value drives the calculation. Bitrate targets data per second; size sets a maximum budget and calculates video bitrate. CRF targets visual quality, so bitrate and size vary. You cannot independently promise all three.', 'Editing a calculated bitrate or size selects that target. Audio and retained duration then update the budget. For a first H.264 trial, try Quality 22 with Medium speed, then inspect the result.'],
    quality: ['H.264 quality (CRF)', 'Trial starting points: 18 for more detail, 22 for a balance, 26 for a smaller file with more visible compression. Lower numbers preserve more detail and generally use more bytes. These are starting points, not quality guarantees.', 'CRF does not specify a bitrate or file size. The application default remains 18. Choose Bitrate or File size when a predictable budget matters more.'],
    video: ['Average video bitrate', 'Rough H.264 trial ranges at 24–30 fps: 480p: 1,000–2,500 kbps; 720p: 2,500–5,000; 1080p: 5,000–10,000. Motion, fine detail, grain and higher frame rates can need more. A small portrait video can be a reasonable place to try 2,000 kbps.', 'This is an average target, not a fixed stream rate. Short or simple clips can undershoot, especially in one pass. Two passes usually improve budget accuracy; actual size can still differ.'],
    audio: ['Audio bitrate', 'Mono/stereo trial examples: AAC speech at 64–96 kbps for mono; AAC music at 128–192 kbps for stereo, or 256 for more headroom. For stereo MP3, try 160–192 kbps. Listen to speech and music before choosing a lower rate.', 'Leaving this empty uses copied audio or the existing codec default. Entering a bitrate requests audio encoding. Channel count stays unchanged; the examples above are not surround-audio budgets.'],
    size: ['Estimated size and maximum size', 'Size ≈ (video kbps + audio kbps) × retained seconds ÷ 8,000 MB, plus container overhead. At 2,000 kbps, ten seconds of video is about 2.5 MB before audio and overhead.', 'An estimate is not a promise: the encoder may undershoot and the budget reserves extra space. Editing this field sets a maximum per output, with two-pass encoding and a completed-byte check. The result may be smaller. 1 MB = 1,000,000 bytes; other apps may display binary MiB.'],
    passes: ['Two-pass encoding', 'The first pass analyzes the retained video; the second allocates the bitrate using that analysis. It takes more processing time and usually gets closer to the requested average than one pass.', 'It does not guarantee an exact size or visual quality. File-size mode already uses two passes and validates the completed byte count.'],
    speed: ['Software encoding speed', 'Medium is the general starting point. Fast finishes sooner; Slow spends longer looking for efficient compression. This changes encoding effort, not playback speed.', 'Keep Medium while comparing quality or bitrate so you change one thing at a time.']
  };
  const helpTip = document.createElement('div');
  helpTip.id = 'processing-help-tooltip'; helpTip.className = 'processing-help-tooltip'; helpTip.setAttribute('role', 'tooltip'); helpTip.hidden = true;
  document.body.append(helpTip);
  let helpButton = null, helpPinned = false, helpTimer = null;
  function closeHelp() {
    clearTimeout(helpTimer); helpTip.hidden = true;
    helpButton?.removeAttribute('aria-describedby'); helpButton?.setAttribute('aria-expanded', 'false'); helpButton = null; helpPinned = false;
  }
  function positionHelp() {
    if (!helpButton || helpTip.hidden) return;
    if (!helpButton.getClientRects().length) { closeHelp(); return; }
    const rect = helpButton.getBoundingClientRect();
    helpTip.style.left = `${Math.max(8, Math.min(rect.left, root.innerWidth - helpTip.offsetWidth - 8))}px`;
    helpTip.style.top = `${rect.bottom + 6 + helpTip.offsetHeight <= root.innerHeight - 8 ? rect.bottom + 6 : Math.max(8, rect.top - helpTip.offsetHeight - 6)}px`;
  }
  function showHelp(button) {
    clearTimeout(helpTimer);
    if (helpButton !== button) closeHelp();
    helpButton = button; helpTip.replaceChildren();
    processingHelp[button.dataset.processingHelp].forEach((text, index) => {
      const item = document.createElement(index ? 'p' : 'strong'); item.textContent = text; helpTip.append(item);
    });
    button.setAttribute('aria-describedby', helpTip.id); button.setAttribute('aria-expanded', 'true');
    helpTip.hidden = false; positionHelp();
  }
  function dismissHelpLater() {
    clearTimeout(helpTimer); helpTimer = setTimeout(() => {
      if (!helpPinned && !helpButton?.matches(':hover, :focus') && !helpTip.matches(':hover')) closeHelp();
    }, 180);
  }
  for (const button of panel.querySelectorAll('[data-processing-help]')) {
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('pointerenter', event => { if (event.pointerType === 'mouse') showHelp(button); });
    button.addEventListener('pointerleave', dismissHelpLater);
    button.addEventListener('focus', () => showHelp(button)); button.addEventListener('blur', dismissHelpLater);
    button.addEventListener('click', event => { event.preventDefault(); if (helpButton === button && helpPinned) closeHelp(); else { showHelp(button); helpPinned = true; } });
  }
  helpTip.addEventListener('pointerenter', () => clearTimeout(helpTimer)); helpTip.addEventListener('pointerleave', dismissHelpLater);
  document.addEventListener('pointerdown', event => { if (helpButton && !helpButton.contains(event.target) && !helpTip.contains(event.target)) closeHelp(); });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && helpButton) { event.preventDefault(); closeHelp(); } });
  root.addEventListener('resize', positionHelp); document.addEventListener('scroll', positionHelp, true);

  function publish() {
    updateRecoveryControls();
    document.dispatchEvent(new root.CustomEvent('lvovd:workspace-state', { detail: {
      active: Boolean(entries.size || upload || starting || cleanupIds.size || removedCleanup.size || recoveryBusy || importStarting || intakeBatch?.active), importActive: Boolean(recoveryBusy || importStarting || intakeBatch?.active), nativeImporting, status: snapshot?.status || (upload ? 'uploading' : starting ? 'starting' : 'idle'),
      origin: snapshot?.source?.origin || (upload ? 'local' : starting ? 'url' : null)
    } }));
  }
  function message(text, error = false) { messageVersion++; status.textContent = text || ''; status.className = `status${error ? ' error' : ''}`; }
  function closeSource() { source?.close(); source = null; }
  async function post(url, body) {
    const response = await request(url, { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'The local operation could not complete.');
    return data;
  }
  function number(selector) { const value = $(selector).value.trim(); return value === '' ? null : Number(value); }
  function currentJob(id = workspaceId) { return jobs.find(job => job.workspaceId === id); }
  function jobActive(id = workspaceId) { return ['queued', 'starting', 'running', 'cancelling'].includes(currentJob(id)?.status); }
  function processingElsewhere() { return jobs.some(job => ['starting', 'running', 'cancelling'].includes(job.status)); }
  function saveSelected() {
    const entry = entries.get(workspaceId); if (!entry) return;
    if (profile && editor.authoringState().workspaceId === workspaceId) profile.update({ editorState: editor.authoringState() });
    Object.assign(entry, { snapshot, profile, plan,
      warnings: [...$('#conversion-warnings').querySelectorAll('input:checked')].map(box => box.value), detailsOpen: $('#local-media-details').open, scaleChoice: $('#processing-scale').value });
  }
  function setSelectValue(selector, value) {
    const select = $(selector), text = value == null ? '' : String(value);
    if (![...select.options].some(option => option.value === text)) {
      const option = document.createElement('option'); option.value = text; option.textContent = `${text} (review availability)`; select.append(option);
    }
    select.value = text;
  }
  function restoreSettings(settings, preferredScale = null) {
    settingsForm.reset();
    setSelectValue('#processing-video-codec', settings.videoCodec); setSelectValue('#processing-container', settings.container);
    const scale = settings.scale;
    const fitPreset = `${scale.width}x${scale.height}`;
    const fitChoice = preferredScale === 'fit' ? 'fit' : [...$('#processing-scale').options].some(option => option.value === fitPreset) ? fitPreset : 'fit';
    setSelectValue('#processing-scale', scale.mode === 'unchanged' ? 'unchanged' : scale.mode === 'fit' ? fitChoice : `${scale.mode}:${scale[scale.mode]}`);
    $('#processing-width').value = scale.width ?? ''; $('#processing-height').value = scale.height ?? '';
    $('#processing-no-upscale').checked = !scale.allowUpscale; setSelectValue('#processing-frame-rate', settings.frameRate);
    settingsForm.querySelector(`[name="processing-rate"][value="${settings.rate.mode}"]`).checked = true;
    $('#processing-crf').value = settings.rate.crf; setSelectValue('#processing-preset', settings.rate.preset);
    $('#processing-video-bitrate').value = settings.rate.videoKbps ?? ''; $('#processing-maximum-mb').value = settings.rate.maximumMB ?? '';
    $('#processing-two-pass').checked = settings.rate.twoPass;
    setSelectValue('#processing-audio-codec', settings.audio.codec); $('#processing-audio-bitrate').value = settings.audio.bitrateKbps ?? '';
    $('#processing-suffix-enabled').checked = settings.filenameSuffix !== ''; $('#processing-filename-suffix').value = settings.filenameSuffix;
  }
  function renderFiles() {
    const list = $('#processing-file-list'), scroll = list.scrollTop;
    // Keep native options mounted across progress updates: replacing the selected
    // row can flash the platform highlight and lose the keyboard selection.
    const options = new Map([...list.options].map(option => [option.value, option]));
    for (const [id, option] of options) if (!entries.has(id)) option.remove();
    for (const [id, entry] of entries) {
      let option = options.get(id);
      if (!option) { option = document.createElement('option'); option.value = id; list.append(option); }
      const job = currentJob(id), name = entry.snapshot.source?.name || 'Preparing local file…';
      const importing = intakeBatch?.items.find(item => item.id === id && !['ready', 'cancelled'].includes(item.status));
      const label = name + (job ? ' — ' + job.status : importing ? ' — ' + importing.status : entry.snapshot.intakePending ? ' — ' + entry.snapshot.status : '');
      if (option.textContent !== label) option.textContent = label;
      if (option.selected !== (id === workspaceId)) option.selected = id === workspaceId;
    }
    list.scrollTop = scroll;
    $('#processing-file-count').textContent = `${entries.size} ${entries.size === 1 ? 'file' : 'files'}`;
    $('#processing-add-files').disabled = entries.size + pendingUploads.length + (upload ? 1 : 0) >= (limits.maxEntries || 20) || Boolean(starting);
    const counts = ['queued', 'starting', 'running', 'completed', 'failed', 'cancelled'].map(state => {
      const count = jobs.filter(job => job.status === state).length; return count ? `${count} ${state}` : null;
    }).filter(Boolean);
    $('#processing-collection-status').textContent = [uploadName ? `Copying ${uploadName}${pendingUploads.length ? ` · ${pendingUploads.length} waiting` : ''}` : null, ...counts].filter(Boolean).join(' · ');
    renderProcessingResults();
  }
  function renderProcessingResults() {
    const list = $('#processing-results-list'), live = new Set();
    let completed = 0, downloads = 0, queued = 0, running = 0, failed = 0, cancelled = 0;
    // These IDs continue to identify the selected file's result, now within
    // the single shared results area instead of a duplicate download card.
    const selectedIds = { name: 'conversion-output-name', facts: 'conversion-output-facts', target: 'conversion-output-target', settings: 'conversion-output-settings', download: 'conversion-download' };
    for (const element of list.querySelectorAll('[id]')) element.removeAttribute('id');
    for (const [id, entry] of entries) {
      const conversion = entry.snapshot.conversion || {}, output = conversion.output, job = currentJob(id);
      if (!job && !output) continue;
      live.add(id);
      const active = jobActive(id), status = job?.status || conversion.status;
      const unsuccessful = status === 'failed' || status === 'cancelled';
      if (output?.downloadUrl) downloads++;
      if (status === 'queued') queued++;
      else if (active) running++;
      else if (status === 'failed') failed++;
      else if (status === 'cancelled') cancelled++;
      else if (output && (!job || job.planKey === output.planKey)) completed++;
      const details = describeProcessingResult(output, entry.profile?.draft().draftRevision);
      const previous = Boolean(output && (active || unsuccessful || details.older));
      const label = { queued: 'Queued', starting: 'Starting', running: 'Processing', cancelling: 'Cancelling', completed: 'Completed', ready: 'Completed', failed: 'Latest attempt failed', cancelled: 'Latest attempt cancelled' }[status] || status;
      const progress = status === 'running' && Number.isFinite(conversion.percent) ? `${Math.floor(conversion.percent)}%` : null;
      const sourceName = entry.snapshot.source?.name || 'Local file';
      const view = {
        source: `Source: ${sourceName}`, edit: `Edit source — ${sourceName}`,
        status: [label, active && conversion.status === 'running' && conversion.message, progress,
          (active || status === 'failed' || status === 'cancelled') && Number.isSafeInteger(job?.draftRevision) ? `Draft ${job.draftRevision}` : null,
          previous && 'Previous result available',
          status === 'failed' && (job?.failure?.explanation || conversion.failure?.explanation || job?.message)].filter(Boolean).join(' · '),
        name: output?.filename || 'Awaiting processed file', url: output?.downloadUrl || '', previous,
        ...details
      };
      let row = [...list.children].find(row => row.dataset.processingResult === id);
      if (!row) {
        row = $('#processing-result-template').content.firstElementChild.cloneNode(true); row.dataset.processingResult = id;
        row.parts = Object.fromEntries([...row.querySelectorAll('[data-result]')].map(element => [element.dataset.result, element]));
        row.parts.edit.addEventListener('click', () => {
          const previousFocus = document.activeElement;
          selectEntry(id);
          if (transport) {
            const owner = collectionId, selected = generation;
            // Finish restoring the selected draft and let button activation
            // finish assigning focus before moving it to the destination.
            queueMicrotask(() => {
              if (collectionId !== owner || generation !== selected || workspaceId !== id || !row.getClientRects().length) return;
              const focused = document.activeElement;
              if (focused !== previousFocus && focused !== row.parts.edit && focused !== document.body) return;
              const visible = !$('#media-editor').hidden;
              const target = visible ? $('#editor-media-name') : $('#processing-file-list');
              target.focus({ preventScroll: true });
              (visible ? $('#media-editor') : ready).scrollIntoView({ block: 'start', behavior: 'instant' });
            });
            return;
          }
          $('#processing-file-list').focus({ preventScroll: true });
          $('#local-media-ready').scrollIntoView({ block: 'start', behavior: 'instant' });
        });
        if (transport) {
          for (const [key, label] of [['openSaved', 'Open File'], ['revealSaved', 'Show in Folder']]) {
            const button = document.createElement('button');
            button.type = 'button'; button.className = 'text-button'; button.textContent = label;
            button.addEventListener('click', async () => {
              const output = entries.get(id)?.snapshot.conversion?.output;
              if (!output?.savedFilename) return;
              try {
                await transport.showSavedResult(collectionId, output.assetId, key === 'revealSaved');
              } catch (error) {
                if (!row.isConnected || entries.get(id)?.snapshot.conversion?.output?.assetId !== output.assetId) return;
                row.saveState = { assetId: output.assetId, message: error.message };
                renderProcessingResults();
              }
            });
            row.parts.edit.before(button); row.parts[key] = button;
          }
          row.parts.download.addEventListener('click', async event => {
            event.preventDefault();
            const output = entries.get(id)?.snapshot.conversion?.output;
            if (!output || row.saving) return;
            row.saving = true; row.saveState = { assetId: output.assetId, message: 'Saving…' }; renderProcessingResults();
            try {
              const filename = await transport.save(output);
              if (row.isConnected && entries.get(id)?.snapshot.conversion?.output?.assetId === output.assetId) {
                row.saveState = filename ? null : { assetId: output.assetId, message: 'Save cancelled. Prepared result remains available.' };
                renderProcessingResults();
              }
            } catch (error) { if (row.isConnected && entries.get(id)?.snapshot.conversion?.output?.assetId === output.assetId) { row.saveState.message = `Save failed. ${error.message}`; renderProcessingResults(); } }
            finally { row.saving = false; }
          });
          const preview = document.createElement('button'); preview.type = 'button'; preview.className = 'text-button'; preview.textContent = 'Preview result'; preview.dataset.result = 'preview';
          preview.addEventListener('click', () => { const output = entries.get(id)?.snapshot.conversion?.output; if (output?.playbackUrl) transport.preview(output); });
          row.parts.edit.before(preview); row.parts.preview = preview;
        }
        list.append(row);
      }
      if (id === workspaceId && output) {
        row.id = 'conversion-output';
        for (const [part, selectedId] of Object.entries(selectedIds)) row.parts[part].id = selectedId;
      }
      // Preserve links/focus and avoid replacing unchanged result DOM for every
      // other file's progress tick. The server-owned output is the authority.
      const saveMessage = row.saveState?.assetId === output?.assetId && row.saveState?.message || (output?.savedFilename && `Saved ${output.savedFilename}`);
      if (saveMessage) view.status = active || unsuccessful ? `${view.status} · ${saveMessage}` : saveMessage;
      if (row.parts.openSaved) row.parts.openSaved.hidden = row.parts.revealSaved.hidden = !output?.savedFilename;
      const key = JSON.stringify(view);
      if (row.resultKey === key) continue;
      row.resultKey = key;
      const { download, edit } = row.parts;
      for (const part of ['name', 'source', 'status', 'format', 'brief', 'summary', 'facts', 'target', 'settings']) row.parts[part].textContent = view[part] || '';
      row.parts.name.title = view.name;
      row.dataset.previous = String(previous); row.parts.details.hidden = !output;
      edit.setAttribute('aria-label', view.edit);
      download.hidden = !view.url;
      download.textContent = `${transport ? 'Save' : 'Download'} ${view.format || 'file'}`;
      if (row.parts.preview) row.parts.preview.hidden = !output?.playbackUrl;
      if (view.url) { download.href = view.url; download.download = view.name; download.setAttribute('aria-label', `${download.textContent} — ${view.name}${previous ? ' (previous result)' : ''}`); }
      else { download.removeAttribute('href'); download.removeAttribute('download'); download.removeAttribute('aria-label'); }
    }
    for (const row of [...list.children]) if (!live.has(row.dataset.processingResult)) row.remove();
    $('#processing-results').hidden = !live.size;
    const summary = [`${completed} of ${live.size} completed`, queued && `${queued} queued`, running && `${running} processing`, failed && `${failed} failed`, cancelled && `${cancelled} cancelled`, `${downloads} ${transport ? (downloads === 1 ? 'result' : 'results') : (downloads === 1 ? 'download' : 'downloads')} available`].filter(Boolean).join(' · ');
    if ($('#processing-results-summary').textContent !== summary) $('#processing-results-summary').textContent = summary;
    const all = $('#processing-download-all');
    all.hidden = live.size < 2;
    all.disabled = Boolean(allDownloads) || discarding || completed !== live.size || downloads !== completed || queued > 0 || running > 0;
    if (allDownloads) all.textContent = transport ? 'Saving…' : `Requesting ${allDownloads.index}/${allDownloads.outputs.length}…`;
    else all.textContent = `${transport ? 'Save' : 'Download'} All (${downloads})`;
  }
  function describeProcessingResult(output, currentRevision) {
    if (!output) return {};
    const inspection = output.inspection || {}, video = inspection.video, audio = inspection.audio;
    const processed = output.processingSnapshot, settings = processed?.settings, effective = processed?.output || {};
    const kind = inspection.container?.kind;
    const format = kind === 'mp4' && effective.extension === 'm4a' && !video ? 'M4A'
      : ({ mp3: 'MP3', mp4: 'MP4', mov: 'MOV', matroska: 'MKV', webm: 'WebM', wav: 'WAV', flac: 'FLAC', ogg: audio?.codec === 'opus' ? 'Opus' : 'Ogg', avi: 'AVI' })[kind] || inspection.format || 'file';
    const revision = output.draftRevision ?? processed?.draftRevision ?? output.provenance?.draftRevision;
    const older = Number.isInteger(revision) && revision !== currentRevision;
    const treatment = role => {
      const stream = inspection[role]; if (!stream) return null;
      const action = processed?.streams?.find(item => item.role === role)?.action;
      return `${facts.familiarCodecName(stream.codec)} ${role}${output.noOp ? ' in unchanged original bytes' : action === 'encode' ? ' encoded' : action === 'copy' ? ' copied without re-encoding' : ''}`;
    };
    return { format, older,
      brief: `${sizeInMB(output.size)} · ${facts.formatDuration(inspection.durationSeconds)}`,
      summary: [`${sizeInMB(output.size)}`, facts.formatDuration(inspection.durationSeconds), output.noOp && 'Unchanged file — original bytes', treatment('video'), treatment('audio')].filter(Boolean).join(' · '),
      facts: [`${sizeInMB(output.size)} (${output.size.toLocaleString()} bytes)`, facts.formatDuration(inspection.durationSeconds), inspection.format,
        video && `${facts.familiarCodecName(video.codec)} · ${video.width} × ${video.height}`,
        video?.sampleAspectRatio && !['1:1', '1/1'].includes(video.sampleAspectRatio) && `Pixel aspect ${video.sampleAspectRatio} preserves display proportions`,
        audio && `${facts.familiarCodecName(audio.codec)} · ${audio.sampleRate} Hz · ${audio.channels} channels · ${audio.channelLayout || 'layout unknown'} · ${facts.audioPrecisionLabel(audio)}`].filter(Boolean).join(' · '),
      target: `${output.noOp ? 'Existing original bytes; no processing required' : 'Processed from the original source'}`
        + (Number.isInteger(revision) ? ` · Draft ${revision}` : '') + (older ? ' · Previous draft; this download has not changed.' : ''),
      settings: settings ? [video && rateDescription(settings.rate), `Container: ${effective.container || kind || inspection.format}`,
        video && treatment('video'), audio && treatment('audio'),
        video && (settings.scale?.mode === 'fit' ? `Fit within ${settings.scale.width} × ${settings.scale.height}${settings.scale.allowUpscale ? '' : ' · no upscale'}`
          : settings.scale?.mode === 'percent' ? `Scale ${settings.scale.percent}%` : ['width', 'height'].includes(settings.scale?.mode) ? `Fit ${settings.scale.mode} ${settings.scale[settings.scale.mode]}` : 'Scale unchanged'),
        video && (settings.frameRate ? `${settings.frameRate} fps requested` : 'Frame rate unchanged'),
        settings.audio?.bitrateKbps ? `${settings.audio.bitrateKbps} kbps audio requested` : null,
        output.effectiveVideoBitrate ? `Final video bitrate budget ${(output.effectiveVideoBitrate / 1000).toFixed(1)} kbps` : null,
        video?.bitRate > 0 ? `Measured video ${(video.bitRate / 1000).toFixed(1)} kbps average` : null,
        output.attempts > 1 ? `Size fitting used ${output.attempts} attempts` : null].filter(Boolean).join(' · ') : ''
    };
  }
  function revealProcessingResults() {
    if ($('#processing-results').hidden) return;
    $('#processing-results-title').focus({ preventScroll: true });
    $('#processing-results').scrollIntoView({ block: 'start', behavior: 'instant' });
  }
  function clearSaveReceipt() {
    savedFolder = null;
    $('#processing-save-receipt').hidden = true;
    $('#processing-save-errors').hidden = true;
    $('#processing-save-errors').replaceChildren();
    $('#processing-save-summary').textContent = '';
    $('#processing-saved-files').replaceChildren();
    $('#processing-folder-error').textContent = '';
  }
  $('#processing-open-folder').addEventListener('click', async () => {
    const folder = savedFolder, button = $('#processing-open-folder');
    if (!folder || folder.owner !== collectionId || button.disabled) return;
    button.disabled = true;
    $('#processing-folder-error').textContent = '';
    try {
      await transport.openFolder(folder.owner, folder.id);
      if (savedFolder === folder) $('#processing-folder-error').textContent = 'Opened folder.';
    }
    catch (error) { if (savedFolder === folder) $('#processing-folder-error').textContent = error.message; }
    finally { if (savedFolder === folder) button.disabled = false; }
  });
  $('#processing-download-all').addEventListener('click', async () => {
    // Recheck the current authoritative results at the user's click. Never
    // substitute a previous output for a failed/cancelled/latest pending job.
    renderProcessingResults();
    if ($('#processing-download-all').hidden || $('#processing-download-all').disabled) return;
    const outputs = [...entries].flatMap(([id, entry]) => {
      const output = entry.snapshot.conversion?.output;
      return output?.downloadUrl ? [{ id, assetId: output.assetId, planKey: output.planKey, url: output.downloadUrl, filename: output.filename }] : [];
    });
    if (transport) {
      const run = { collectionId, outputs }, note = $('#processing-download-note');
      allDownloads = run; renderProcessingResults();
      $('#processing-save-errors').hidden = true; $('#processing-save-errors').replaceChildren();
      note.hidden = false; note.textContent = 'Saving…';
      try {
        const result = await transport.saveAll(run.collectionId, outputs);
        if (allDownloads !== run || collectionId !== run.collectionId) return;
        if (!result) { note.textContent = 'Save cancelled. Prepared results remain available.'; return; }
        const saved = result.files.filter(file => file.saved).length;
        result.files.forEach((file, index) => {
          if (!file.saved) return;
          const captured = outputs[index];
          const row = [...$('#processing-results-list').children].find(node => node.dataset.processingResult === captured.id);
          if (row?.saveState?.assetId === captured.assetId && !row.saving) row.saveState = null;
        });
        const summary = `Saved ${saved} of ${result.files.length} files to ${result.folder}.`;
        const items = result.files.map(file => {
          const item = document.createElement('li');
          item.textContent = file.saved ? `Saved ${file.filename}` : `${file.filename} — ${file.error}`;
          return item;
        });
        if (!saved) {
          note.textContent = summary;
          $('#processing-save-errors').replaceChildren(...items); $('#processing-save-errors').hidden = false;
          return;
        }
        note.hidden = true; note.textContent = '';
        $('#processing-save-summary').textContent = summary;
        $('#processing-saved-files').replaceChildren(...items);
        savedFolder = { owner: run.collectionId, id: result.receiptId };
        $('#processing-folder-error').textContent = '';
        $('#processing-open-folder').disabled = false; $('#processing-open-folder').hidden = false;
        $('#processing-save-details').open = saved !== result.files.length;
        $('#processing-save-receipt').hidden = false;
      } catch (error) {
        if (allDownloads === run && collectionId === run.collectionId) note.textContent = `Save failed. ${error.message}`;
      } finally {
        if (allDownloads === run) { allDownloads = null; renderProcessingResults(); }
      }
      return;
    }
    // Existing protected download endpoints own their readers. No new media
    // copies, browser buffers, or provider requests. Pace browser requests so
    // a full 20-file set is not dropped as one burst by the browser's limiter.
    const run = { collectionId, outputs, index: 0, timer: null }; allDownloads = run;
    const note = $('#processing-download-note'); note.hidden = false;
    const requestNext = () => {
      if (allDownloads !== run) return;
      const current = collectionId === run.collectionId && outputs.every(item => {
        const conversion = entries.get(item.id)?.snapshot.conversion, output = conversion?.output, job = currentJob(item.id);
        return !removedIds.has(item.id) && output?.assetId === item.assetId && output.planKey === item.planKey && output.downloadUrl === item.url
          && (!job || (job.status === 'completed' && job.planKey === output.planKey))
          && !['running', 'validating', 'cancelling', 'failed', 'cancelled'].includes(conversion.status);
      });
      if (!current) {
        allDownloads = null; renderProcessingResults();
        note.textContent = `Results changed. Download All stopped after ${run.index} download ${run.index === 1 ? 'request' : 'requests'}.`; return;
      }
      const output = outputs[run.index++];
      const link = document.createElement('a'); link.href = output.url; link.download = output.filename;
      link.hidden = true; document.body.append(link); link.click(); link.remove();
      note.textContent = `${run.index} of ${outputs.length} downloads requested. Your browser may ask to allow multiple downloads.`;
      if (run.index < outputs.length) run.timer = setTimeout(requestNext, 250);
      else allDownloads = null;
      renderProcessingResults();
    };
    requestNext();
  });
  function selectEntry(id) {
    const entry = entries.get(id); if (!entry) return;
    if (id === workspaceId) { if (!entry.previewAttempted) preparePreview(); return; }
    if (transport && workspaceId) { transport.cancelPreview(workspaceId, snapshot?.editor?.operationId); const previous = entries.get(workspaceId); if (previous && !previous.snapshot.playback) previous.previewAttempted = false; }
    saveSelected(); closeHelp(); generation++; planVersion++; clearTimeout(reviewTimer); clearTimeout(retryTimer);
    workspaceId = id; snapshot = entry.snapshot; profile = entry.profile; plan = entry.plan;
    operationRequest = false; discarding = false; planBusy = false; reviewQueued = false;
    resetting = true;
    if (profile) {
      const settings = profile.state().settings;
      restoreSettings(entry.videoDraft && profiles.audioContainers.includes(settings.container) ? { ...settings, ...entry.videoDraft } : settings, entry.scaleChoice);
    } else settingsForm.reset();
    editor.restore(snapshot, profile?.state().editorState); $('#local-media-details').open = Boolean(entry.detailsOpen);
    resetting = false;
    accept(snapshot);
    if (plan && plan.draftRevision === profile?.draft().draftRevision) {
      renderPlan(); for (const box of $('#conversion-warnings').querySelectorAll('input')) box.checked = entry.warnings?.includes(box.value) || false;
    } else if (profile) invalidatePlan();
    else {
      $('#processing-plan-facts').replaceChildren(); $('#conversion-warnings').replaceChildren(); $('#conversion-changes').replaceChildren();
      $('#conversion-plan-title').textContent = 'This file needs a complete inspection before processing.';
      $('#processing-filename-preview').textContent = '';
    }
    renderFiles(); processingControls();
  }
  function acceptCollection(data) {
    if (!data || data.id !== collectionId) return;
    if (Number.isSafeInteger(data.revision)) { if (data.revision < collectionRevision) return; collectionRevision = data.revision; }
    removedCleanup = new Map((data.removedCleanup || []).map(item => [item.workspaceId, item])); renderCleanup();
    jobs = data.jobs || []; limits = data.limits || limits; intakeBatch = data.intake || null;
    renderImport();
    if (transport) {
      nativeImporting = Boolean(data.importing);
      const note = $('#native-intake-status'), stop = $('#native-intake-cancel');
      const playlist = data.playlistIntake;
      const copy = playlist ? (nativeImporting ? 'Adding playlist videos · ' + playlist.added + ' of ' + playlist.total + ' added' :
        'Added ' + playlist.added + ' of ' + playlist.total + ' playlist videos.' + (data.intakeFailure ? ' ' + data.intakeFailure.message : '')) :
        data.editorAcquisitionId ? 'Acquiring source video…' : nativeImporting ? 'Copying selected files…' : data.intakeFailure?.message || '';
      if (note.textContent !== copy) note.textContent = copy;
      note.hidden = !note.textContent;
      stop.dataset.workbenchId = collectionId;
      stop.dataset.operationId = data.editorAcquisitionId || '';
      stop.textContent = playlist ? 'Cancel playlist import' : data.editorAcquisitionId ? 'Cancel acquisition' : 'Cancel adding files';
      stop.hidden = !nativeImporting;
    }
    // Descriptors have no source or inspection until the real acquisition starts.
    const workspaces = [...(data.workspaces || [])];
    for (const item of intakeBatch?.items || []) if (!item.workspaceId && !item.removed && item.status === 'waiting') {
      workspaces.push({ id: item.id, status: 'waiting', phase: 'waiting', message: item.message,
        source: { name: item.title, size: null, origin: 'url' }, sourceAssetId: null, inspection: null,
        activeOperation: null, editor: { eligible: false }, playback: null, intakePending: true });
    }
    const live = new Set(), authoritativeIds = new Set(workspaces.map(item => item.id));
    for (const [id, removal] of removals) {
      if (removal.collectionId === collectionId && removal.connectionEpoch === connectionEpoch
        && collectionRevision > removal.revision && !authoritativeIds.has(id)) removal.confirmedRemoved = true;
    }
    for (const id of removedIds) if (!authoritativeIds.has(id) && !removedDuringUpload.has(id)) removedIds.delete(id);
    for (const dataWorkspace of workspaces) {
      if (removedIds.has(dataWorkspace.id)) continue;
      live.add(dataWorkspace.id);
      let entry = entries.get(dataWorkspace.id);
      if (!entry) { entry = { snapshot: dataWorkspace, profile: null, plan: null }; entries.set(dataWorkspace.id, entry); }
      entry.snapshot = dataWorkspace; entry.seenInCollection = true;
      entry.progressRevision = collectionRevision;
      if (!entry.profile && dataWorkspace.inspection && dataWorkspace.sourceAssetId) {
        entry.profile = profiles.create(dataWorkspace); entry.needsInitialReview = true;
        if (sharedSettings) copyOutputSettings(entry, sharedSettings);
      }
      if (entry.profile && dataWorkspace.conversion?.output) entry.profile.acceptResult(dataWorkspace.conversion.output);
      if (dataWorkspace.playback?.url) { entry.previewRequest = false; entry.previewError = null; }
    }
    for (const [id, entry] of entries) if (entry.seenInCollection && !live.has(id)) { entries.delete(id); removedIds.add(id); invalidateBatch(); }
    for (const id of acquiredPreviews.keys()) if (!live.has(id)) acquiredPreviews.delete(id);
    if (!entries.has(workspaceId)) { const hadSelection = Boolean(workspaceId); workspaceId = null; profile = null; snapshot = null; editor.reset(); if (entries.size) selectEntry(entries.keys().next().value); else if (hadSelection) reset(); }
    else { const entry = entries.get(workspaceId); profile = entry.profile; accept(entry.snapshot); }
    renderFiles(); processingControls(); publish();
  }
  async function ensureCollection() {
    if (recoveryBusy) throw new Error('Wait for the previous workbench to finish opening or removing.');
    if (collectionId) return collectionId;
    if (!collectionPromise) collectionPromise = post('/api/processing/collection', {}).then(data => {
      const collection = data.collection || data; collectionId = collection.id;
      connectionEpoch = collection.connectionEpoch || 0;
      connect(); acceptCollection(collection); return collectionId;
    }).catch(error => { refreshRecovery(); throw error; }).finally(() => { collectionPromise = null; });
    return collectionPromise;
  }
  function openDownloadSource(previewId, options, previewIsCurrent) {
    // Exact stream IDs override the automatic profile and height.
    const streams = options.formatIds.length ? { ids: options.formatIds } : { profile: options.profile, height: options.maxHeight };
    const key = JSON.stringify([previewId, options.content, streams]);
    return openEditorIntake(key, previewIsCurrent, workbenchId => transport.editDownloadSource({
      workbenchId, operationId: root.crypto.randomUUID(), previewId, options
    }));
  }
  async function openDownloadPlaylist(previewId, entryIds, options, isCurrent) {
    const owner = await ensureCollection();
    if (!isCurrent()) return;
    try {
      const data = await transport.importDownloadPlaylist({
        workbenchId: owner, operationId: root.crypto.randomUUID(), previewId, entryIds, options
      });
      if (collectionId === owner && data) acceptCollection(data);
    } catch (error) {
      if (collectionId === owner && isCurrent() && !nativeImporting) {
        const note = $('#native-intake-status');
        note.textContent = error.message;
        note.hidden = false;
      }
      throw error;
    }
  }
  function openSavedVideo(jobId, index, isCurrent) {
    return openEditorIntake(JSON.stringify([jobId, index]), isCurrent, workbenchId =>
      transport.editSavedVideo({ workbenchId, jobId, index }));
  }
  async function openEditorIntake(key, isCurrent, importSource) {
    let owner = collectionId, selection = generation;
    try {
      owner = await ensureCollection();
      if (!isCurrent()) return;
      selection = generation;
      let sourceId = [...acquiredPreviews].find(([, value]) => value === key)?.[0];
      if (!sourceId) {
        if (nativeImporting) throw new Error('Wait for the current intake to finish.');
        if (entries.size >= limits.maxEntries) throw new Error('Remove a file from Local Media to make room for this source.');
        const result = await importSource(owner);
        if (collectionId !== owner || !result.collection) return;
        acceptCollection(result.collection);
        sourceId = result.sourceId;
        // A removal may have arrived on the workbench channel before this reply.
        if (!entries.has(sourceId) || removedIds.has(sourceId)) return;
        acquiredPreviews.set(sourceId, key);
      }
      if (!isCurrent() || (selection !== generation && workspaceId !== sourceId)) return;
      const section = $('#desktop-local');
      if (section.hidden || ![section, $('#native-intake-cancel'), document.body].includes(document.activeElement)) return;
      selectEntry(sourceId);
      const target = $('#media-editor').hidden ? $('#processing-file-list') : $('#editor-media-name');
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'start' });
    } catch (error) {
      if (collectionId === owner && isCurrent() && selection === generation) message(error.message, true);
      throw error;
    }
  }
  function updateRecoveryControls() {
    for (const button of panel.querySelectorAll('[data-recovery-action]')) {
      const item = recoveryItems.find(item => item.id === button.dataset.recoveryId);
      button.disabled = recoveryBusy || !item?.available || (button.dataset.recoveryAction === 'reopen'
        && Boolean(entries.size || upload || starting || pendingUploads.length || removedCleanup.size || cleanupIds.size || importStarting))
        || (button.dataset.recoveryAction === 'retry' && !item?.cleanup.some(cleanup => cleanup.status === 'failed'));
    }
    $('#workspace-recovery-refresh').disabled = recoveryBusy;
  }
  function renderRecovery() {
    const list = $('#workspace-recovery-list'); list.replaceChildren();
    for (const item of recoveryItems.filter(item => item.id !== collectionId)) {
      const row = document.createElement('div'); row.className = 'workspace-recovery-row'; row.dataset.recoveryCollection = item.id;
      const title = document.createElement('strong'); title.textContent = item.names.join(', ') || (item.cleanup.length ? 'Removed files awaiting cleanup' : 'Local workbench'); row.append(title);
      const summary = document.createElement('div'); summary.className = 'help';
      summary.textContent = `${item.files} ${item.files === 1 ? 'file' : 'files'}${item.cleanup.length ? ` · ${item.cleanup.length} pending/failed cleanups` : ''}${item.busy ? ' · Work still active' : ''}${item.available ? '' : ' · Open or being recovered in another tab; close it there, then refresh this list'}`; row.append(summary);
      const actions = document.createElement('div'); actions.className = 'inline-actions';
      const choices = transport ? [] : [['reopen', !item.files && item.cleanup.length && !item.busy ? 'Open cleanup' : 'Reopen files']];
      if (!transport && (item.files || item.busy || !item.cleanup.length)) choices.push(['remove', 'Remove workbench']);
      if (item.cleanup.length) choices.push(['retry', 'Retry cleanup']);
      for (const [action, label] of choices) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'button secondary mini'; button.textContent = label;
        button.dataset.recoveryAction = action; button.dataset.recoveryId = item.id; button.addEventListener('click', () => recoverWorkbench(item, action)); actions.append(button);
      }
      row.append(actions); list.append(row);
    }
    $('#workspace-recovery').hidden = !list.childElementCount; updateRecoveryControls();
  }
  async function refreshRecovery() {
    const version = ++recoveryVersion;
    try {
      const data = await post('/api/processing/collections', {});
      if (version !== recoveryVersion) return;
      recoveryItems = data.collections; renderRecovery();
    } catch (error) { if (version === recoveryVersion) $('#workspace-recovery-status').textContent = error.message; }
  }
  async function recoverWorkbench(item, action) {
    if (recoveryBusy) return;
    if (action === 'remove' && !root.confirm('Remove this previous workbench, cancel its active work, and delete its temporary files and downloads?')) return;
    recoveryBusy = true; ++recoveryVersion; publish();
    $('#workspace-recovery-status').textContent = action === 'remove' ? 'Removing owned files; waiting for any active resources to close…' : action === 'retry' ? 'Retrying owned cleanup…' : 'Reopening retained files…';
    try {
      if (action === 'retry') {
        for (const cleanup of item.cleanup) if (cleanup.status === 'failed') await post('/api/processing/cleanup', { collectionId: item.id, workspaceId: cleanup.workspaceId });
        $('#workspace-recovery-status').textContent = 'Cleanup retried. Any remaining owned files stay listed.'; return;
      }
      const data = await post(`/api/processing/collection/${action}`, { collectionId: item.id });
      if (action === 'reopen') {
        closeSource(); collectionId = item.id; connectionEpoch = data.collection.connectionEpoch; collectionRevision = -1; ++generation;
        // HTTP only claims the handoff. Fresh progress supplies files/results;
        // a delayed acknowledgement must not restore already-removed assets.
        connect();
      }
      $('#workspace-recovery-status').textContent = action === 'remove' ? 'Removal requested. Any pending cleanup remains listed until deletion succeeds.' : '';
    } catch (error) { $('#workspace-recovery-status').textContent = error.message; }
    finally { recoveryBusy = false; await refreshRecovery(); publish(); }
  }
  $('#workspace-recovery-refresh').addEventListener('click', refreshRecovery);
  function rateMode() { return settingsForm.querySelector('input[name="processing-rate"]:checked').value; }
  function readSettings() {
    const settings = profile?.state().settings || profiles.defaults(), hasVideo = Boolean(snapshot?.inspection?.video) && !profiles.audioContainers.includes($('#processing-container').value), hasAudio = Boolean(snapshot?.inspection?.audio);
    settings.container = $('#processing-container').value;
    settings.filenameSuffix = $('#processing-suffix-enabled').checked ? $('#processing-filename-suffix').value : '';
    if (hasVideo) {
      settings.scale = profiles.defaults().scale; settings.rate = profiles.defaults().rate;
      settings.videoCodec = $('#processing-video-codec').value;
      const scale = $('#processing-scale').value;
      settings.scale.mode = scale === 'unchanged' ? 'unchanged' : scale.includes(':') ? scale.split(':')[0] : 'fit';
      if (settings.scale.mode === 'fit') {
        const [width, height] = scale === 'fit' ? [number('#processing-width'), number('#processing-height')] : scale.split('x').map(Number);
        Object.assign(settings.scale, { width, height, allowUpscale: !$('#processing-no-upscale').checked });
      } else if (settings.scale.mode !== 'unchanged') {
        settings.scale[settings.scale.mode] = Number(scale.split(':')[1]);
        settings.scale.allowUpscale = !$('#processing-no-upscale').checked;
      }
      settings.frameRate = number('#processing-frame-rate');
      settings.rate.mode = rateMode();
      if (settings.rate.mode !== 'automatic') settings.rate.preset = $('#processing-preset').value;
      if (settings.rate.mode === 'quality') settings.rate.crf = number('#processing-crf');
      if (settings.rate.mode === 'bitrate') Object.assign(settings.rate, { videoKbps: number('#processing-video-bitrate'), twoPass: $('#processing-two-pass').checked });
      if (settings.rate.mode === 'size') Object.assign(settings.rate, { maximumMB: number('#processing-maximum-mb'), twoPass: true });
    } else if (snapshot?.inspection?.video && !entries.get(workspaceId)?.copiedInactiveVideo) {
      // An explicit audio target keeps the video's inactive controls available
      // for returning to video, while the submitted audio operation has no
      // video transforms. Copied incompatible requests still require review.
      const defaults = profiles.defaults();
      for (const key of ['videoCodec', 'scale', 'frameRate', 'rate']) settings[key] = defaults[key];
    }
    if (hasAudio) {
      const codec = $('#processing-audio-codec').value;
      const lossless = ['flac', 'wav'].includes(settings.container) || ['flac', 'pcm'].includes(codec) || codec === 'unchanged' && ['flac', 'wav'].includes(snapshot.inspection.container?.kind);
      settings.audio = { codec, bitrateKbps: lossless ? null : number('#processing-audio-bitrate') };
    }
    return settings;
  }
  function renderSettings() {
    const hasVideo = Boolean(snapshot?.inspection?.video) && !profiles.audioContainers.includes($('#processing-container').value), hasAudio = Boolean(snapshot?.inspection?.audio);
    for (const id of ['processing-video-settings', 'processing-transform-settings', 'processing-rate-mode', 'processing-rate-help', 'processing-bitrate-fields', 'processing-size-fields']) $(`#${id}`).hidden = !hasVideo;
    $('#processing-rate-settings').hidden = !hasVideo && !hasAudio;
    $('#processing-audio-settings').hidden = !hasAudio;
    const lossless = ['flac', 'wav'].includes($('#processing-container').value) || ['flac', 'pcm'].includes($('#processing-audio-codec').value)
      || $('#processing-audio-codec').value === 'unchanged' && ['flac', 'wav'].includes(snapshot?.inspection?.container?.kind);
    $('#processing-audio-bitrate').closest('label').hidden = lossless;
    $('#processing-audio-rate-help').hidden = lossless;
    const opus = $('#processing-container').value === 'opus' || $('#processing-audio-codec').value === 'opus';
    $('#processing-audio-bitrate').max = String(opus ? Math.min(1536, 256 * (snapshot?.inspection?.audio?.channels || 1)) : 1536);
    const requested = profile?.state().settings;
    $('#processing-clear-video-settings').hidden = hasVideo || !requested || (requested.videoCodec === 'unchanged' && requested.scale.mode === 'unchanged' && requested.frameRate == null && requested.rate.mode === 'automatic');
    $('#processing-scale-fields').hidden = $('#processing-scale').value !== 'fit';
    const mode = rateMode();
    $('#processing-quality-fields').hidden = !hasVideo || mode !== 'quality';
    $('#processing-two-pass-field').hidden = !hasVideo || mode !== 'bitrate';
    $('#processing-size-policy').hidden = mode !== 'size';
    $('#processing-preset-field').hidden = !hasVideo || mode === 'automatic';
    $('#processing-video-rate-label').textContent = mode === 'bitrate' ? 'Video bitrate (target)' : mode === 'size' ? 'Video bitrate (calculated)' : 'Video bitrate (auto)';
    $('#processing-size-label').textContent = mode === 'size' ? 'Maximum file size' : 'Estimated file size';
    $('#processing-video-bitrate').required = hasVideo && mode === 'bitrate';
    $('#processing-maximum-mb').required = hasVideo && mode === 'size';
    // Observed/calculated values are not requested limits. Large source rates
    // or estimates must not make an otherwise valid unchanged draft invalid.
    $('#processing-video-bitrate').max = mode === 'bitrate' ? '1000000' : '';
    $('#processing-maximum-mb').max = mode === 'size' ? '107374.1824' : '';
    $('#processing-rate-help').textContent = {
      automatic: '',
      quality: 'Quality is in control. Bitrate and file size vary with the footage.',
      bitrate: 'Video bitrate is in control. File size is an estimate, not an exact result.',
      size: 'Maximum size is in control. Video bitrate is calculated after reserving audio and container space.'
    }[mode];
    $('#processing-rate-help').hidden = !hasVideo || !$('#processing-rate-help').textContent;
    for (const control of settingsForm.elements) control.disabled = Boolean(control.closest('[hidden]'));
    const suffix = $('#processing-filename-suffix'); suffix.disabled = !$('#processing-suffix-enabled').checked;
    suffix.setCustomValidity(/[\u0000-\u001f\u007f<>:"/\\|?*]/.test(suffix.value) ? 'Use a suffix without path separators or reserved filename characters.' : '');
  }
  function renderEstimates() {
    const estimate = plan.sizeEstimate || {}, mode = rateMode();
    const video = $('#processing-video-bitrate'), size = $('#processing-maximum-mb');
    // Companion values come from the reviewed server plan. Editing either
    // selects it as the new controlling intent; programmatic updates do not.
    if (mode !== 'bitrate') {
      video.value = estimate.videoBitrate >= 1000 ? String(Number((estimate.videoBitrate / 1000).toFixed(3))) : '';
      video.placeholder = plan.streams?.find(stream => stream.role === 'video')?.action === 'encode' ? 'Variable' : 'Unknown';
    }
    if (mode !== 'size') {
      size.value = estimate.bytes >= 1000 ? String(Number((estimate.bytes / 1e6).toFixed(6))) : '';
      size.placeholder = estimate.bytes == null ? 'Variable' : '< 0.001';
    }
    const audioRate = estimate.audioBitrate;
    $('#processing-audio-bitrate').placeholder = audioRate > 0 ? `${Number((audioRate / 1000).toFixed(1))} auto` : 'Auto';
    $('#processing-audio-rate-help').textContent = `${audioRate > 0 ? `${Number((audioRate / 1000).toFixed(1))} kbps ${plan.streams?.find(stream => stream.role === 'audio')?.action === 'copy' ? 'copied (inspected average)' : 'encoding target'}. ` : 'Audio rate is variable or unknown. '}Enter a bitrate to encode explicitly. Clear it to use Auto. No automatic downmix.`;
  }
  function refreshDraft() {
    if (!profile || resetting) return;
    const authoring = editor.authoringState();
    const settings = readSettings(), settingsChanged = JSON.stringify(settings) !== JSON.stringify(profile.state().settings);
    const changed = profile.update({ ...(authoring.editPlan ? { editPlan: authoring.editPlan } : {}), editorState: authoring, settings });
    if (settingsChanged && sharedSettings) applyOutputSettings(settings);
    if (changed) invalidatePlan(true);
    renderSettings(); processingControls();
  }
  function invalidatePlan(draftChanged = false) {
    const entry = entries.get(workspaceId); if (entry) entry.plan = null;
    if (draftChanged) invalidateBatch();
    planVersion++; plan = null; planBusy = true; reviewQueued = true;
    clearTimeout(reviewTimer); clearTimeout(retryTimer); retry.hidden = true;
    $('#conversion-warnings').replaceChildren(); $('#conversion-changes').replaceChildren(); $('#processing-plan-facts').replaceChildren();
    $('#conversion-plan-title').textContent = 'Reviewing current cuts and output settings…';
    $('#processing-filename-preview').textContent = 'Reviewing download name…';
    reviewTimer = setTimeout(reviewPlan, 300);
  }
  function reset(text = '') {
    closeHelp();
    generation++; planVersion++;
    clearTimeout(reviewTimer); clearTimeout(retryTimer);
    workspaceId = null; snapshot = null; profile = null; starting = false; plan = null; planBusy = false; reviewQueued = false;
    operationRequest = false; discarding = false;
    $('#processing-file-list').replaceChildren();
    sharedSettings = profiles.defaults(); $('#processing-apply-all').checked = true;
    editor.reset(); ready.hidden = true; intake.hidden = false; choose.disabled = false; input.value = '';
    progress.hidden = !upload; $('#workspace-failure').hidden = true;
    clearTimeout(allDownloads?.timer); allDownloads = null;
    clearSaveReceipt();
    $('#processing-results-list').replaceChildren(); $('#processing-download-note').hidden = true; $('#conversion-warnings').replaceChildren();
    settingsForm.reset(); message(text); renderFiles(); publish();
  }
  function appendFact(list, label, value) {
    const item = document.createElement('div'), term = document.createElement('dt'), description = document.createElement('dd');
    term.textContent = label; description.textContent = value; item.append(term, description); list.append(item);
  }
  function rateDescription(rate = {}) {
    return rate.mode === 'quality' ? `CRF ${rate.crf} · ${rate.preset} · final size varies`
      : rate.mode === 'bitrate' ? `${rate.videoKbps} kbps average video · ${rate.preset}${rate.twoPass ? ' · two passes' : ''}`
      : rate.mode === 'size' ? `Maximum ${rate.maximumMB} MB · ${rate.preset} · two passes` : 'Automatic / no override';
  }
  function sizeInMB(bytes) { return Number.isFinite(bytes) && bytes >= 0 ? `${(bytes / 1e6).toFixed(3)} MB` : 'Size unavailable'; }
  function renderFacts(data) {
    $('#local-media-name').textContent = data.source?.name || 'Local media';
    $('#processing-file-list').title = data.source?.name || 'Local media';
    const inspection = data.inspection || {};
    $('#local-media-summary').textContent = [facts.mediaKindLabel(inspection.mediaKind), inspection.format,
      inspection.video && facts.familiarCodecName(inspection.video.codec), inspection.audio && facts.familiarCodecName(inspection.audio.codec),
      facts.formatDuration(inspection.durationSeconds)].filter(Boolean).join(' · ');
    const list = $('#conversion-facts'); list.replaceChildren();
    for (const [label, value] of facts.inspectionFacts(data)) appendFact(list, label, value);
  }
  function processingControls() {
    renderProcessingResults();
    const { previewRequest = false, previewError = null } = entries.get(workspaceId) || {};
    const state = snapshot?.conversion || {}, current = profile?.state();
    const busy = Boolean(snapshot?.activeOperation || operationRequest || previewRequest || discarding || jobActive());
    const acknowledged = [...$('#conversion-warnings').querySelectorAll('input[required]')].every(box => box.checked);
    start.disabled = !profile || busy || planBusy || Boolean(plan && !['executable', 'no-op'].includes(plan.status)) || !acknowledged
      || state.cleanupPending || snapshot?.outputCleanup?.blocked;
    start.textContent = 'Process Selected File';
    cancel.hidden = !jobActive() && !['running', 'validating', 'cancelling'].includes(state.status);
    cancel.disabled = state.status === 'cancelling' || discarding;
    $('#processing-reset').disabled = !profile || discarding;
    $('#processing-process-all').hidden = entries.size < 2;
    $('#processing-process-all').textContent = `Review All Files (${entries.size})`;
    $('#processing-process-all').disabled = batchBusy || Boolean(upload || starting);
    $('#processing-cancel-all').hidden = !jobs.some(job => ['queued', 'starting', 'running', 'cancelling'].includes(job.status));
    $('#processing-apply-all').disabled = !profile || discarding;
    const preview = $('#processing-prepare-preview');
    const interrupted = snapshot?.editor?.status === 'cancelled';
    preview.hidden = !snapshot?.editor?.eligible || Boolean(snapshot?.playback?.url) || (!previewError && !interrupted && snapshot?.editor?.status !== 'failed');
    preview.disabled = busy || processingElsewhere();
    $('#processing-preview-note').textContent = !snapshot?.inspection ? 'Source preparation must finish before preview or processing.' : !snapshot.inspection.video && !snapshot.editor?.eligible ? 'Audio timing is unavailable; review supported output settings.'
      : !snapshot?.editor?.eligible ? 'Video preview and cuts are unavailable for this source. Review the supported output settings.'
        : previewRequest || snapshot?.editor?.status === 'preparing' ? 'Preparing playback from the selected original file…'
          : interrupted ? 'Playback preparation was interrupted. Retry playback when processing finishes.'
          : !snapshot?.playback?.url && processingElsewhere() ? 'Playback will prepare after the current processing finishes.'
          : previewError ? `${previewError} You can still review processing settings or retry playback.` : '';
    $('#conversion-cleanup').hidden = !state.cleanupPending && !snapshot?.outputCleanup?.blocked;
    $('#conversion-cleanup').disabled = busy;
    $('#output-cleanup-status').textContent = snapshot?.outputCleanup?.message || (state.cleanupPending ? 'Temporary output cleanup needs a retry.' : '');
    $('#conversion-progress').hidden = !['running', 'validating', 'cancelling'].includes(state.status);
    root.LVOVDProgress($('#conversion-progress-bar'), state.percent);
    const phases = { preparing: 'Preparing', analyzing: 'Analyzing', 'pass-1': 'Pass 1', 'pass-2': 'Pass 2', encoding: 'Encoding', validating: 'Validating', retrying: 'Fitting the size target' };
    const phaseProgress = state.status === 'running' && Number.isFinite(state.phasePercent)
      ? `${Math.floor(state.phasePercent)}% of this phase${Number.isFinite(state.percent) ? ` · about ${Math.floor(state.percent)}% overall` : ' · overall progress indeterminate'}` : null;
    const queueJob = currentJob();
    const queueMessage = queueJob?.status === 'queued' ? `Queued · Draft ${queueJob.draftRevision}` : queueJob?.status === 'starting' ? `Starting · Draft ${queueJob.draftRevision}`
      : queueJob?.status === 'cancelled' ? `Cancelled · Draft ${queueJob.draftRevision}` : queueJob?.status === 'failed' ? queueJob.message : null;
    const nativePercent = transport && Number.isFinite(state.percent) ? Math.floor(state.percent) + '%' : null;
    $('#conversion-status').textContent = [queueMessage, phases[state.phase], state.message, phaseProgress || nativePercent, state.failure?.explanation, state.failure?.help,
      state.cleanupPending ? 'Some temporary attempt files remain. Retry cleanup or Remove File.' : null].filter(Boolean).join(' · ');
    const submitted = current?.submitted, newer = submitted && submitted.draftRevision !== current.draftRevision;
    $('#processing-draft-status').textContent = current ? [
      newer ? `Newer settings or cuts. The submitted work remains draft ${submitted.draftRevision}.` : null,
      editor.hasPendingWork() ? 'Pending cut selection is not applied until Remove Section.' : null
    ].filter(Boolean).join(' · ') : '';
    $('#processing-draft-status').hidden = !$('#processing-draft-status').textContent;
  }
  function accept(data) {
    if (!data || data.id !== workspaceId || discarding) return;
    snapshot = data; const entry = entries.get(workspaceId); if (entry) entry.snapshot = data; publish();
    if (data.playback?.url && entry) { entry.previewRequest = false; entry.previewError = null; }
    const inspected = Boolean(data.inspection && data.sourceAssetId);
    ready.hidden = !entries.size; intake.hidden = true; choose.disabled = false;
    settingsForm.hidden = !inspected; $('#local-media-details').hidden = !inspected; $('#processing-apply-settings').hidden = !inspected;
    renderFacts(data);
    progress.hidden = data.status === 'ready' && !upload;
    if (!upload) {
      $('#workspace-progress-label').textContent = data.message || 'Preparing local media…';
      root.LVOVDProgress($('#workspace-progress-bar'), data.percent);
    }
    $('#workspace-failure').hidden = data.status !== 'error';
    if (data.status === 'error') {
      $('#workspace-failure-title').textContent = data.failure?.title || data.message;
      $('#workspace-failure-explanation').textContent = data.failure?.explanation || '';
      $('#workspace-failure-help').textContent = [data.failure?.help, data.cleanup?.message].filter(Boolean).join(' ');
    }
    if (inspected) {
      editor.update(data); editor.show(Boolean(data.editor?.eligible));
      if (!profile) { profile = profiles.create(data); if (entry) { entry.profile = profile; if (sharedSettings) copyOutputSettings(entry, sharedSettings); }
        restoreSettings(profile.state().settings); profile.update({ editorState: editor.authoringState() }); invalidatePlan(); }
      if (data.conversion?.output) profile.acceptResult(data.conversion.output);
      if (entry?.needsInitialReview) { entry.needsInitialReview = false; restoreSettings(profile.state().settings); invalidatePlan(); }
      renderSettings();
    }
    message(data.status === 'error' ? data.message : '', data.status === 'error');
    processingControls();
    if (inspected && data.status === 'ready' && data.editor?.eligible && !data.playback?.url
      && !data.activeOperation && !jobActive() && !processingElsewhere() && !entry?.previewAttempted) preparePreview();
  }
  function connect() {
    closeSource();
    if (transport) {
      const owned = { close: () => {} }; source = owned;
      transport.subscribe(collectionId, data => { if (source === owned) acceptCollection(data); }, () => {
        if (source === owned) {
          closeSource(); collectionId = null; collectionRevision = -1; allDownloads = null;
          acquiredPreviews.clear(); nativeImporting = false;
          $('#native-intake-cancel').hidden = true; $('#native-intake-status').hidden = true; publish();
          clearSaveReceipt(); $('#processing-download-note').hidden = true;
          message("Local media expired. Add files to begin again.");
        }
      }).then(close => { if (source === owned) owned.close = close; else close(); }).catch(error => message(error.message, true));
      return;
    }
    const eventSource = new root.EventSource(`/api/processing/queue/progress?collection=${encodeURIComponent(collectionId)}&epoch=${connectionEpoch}`); source = eventSource;
    eventSource.onmessage = event => {
      if (source !== eventSource) return;
      try { acceptCollection(JSON.parse(event.data)); } catch { message('Unreadable local workspace update.', true); }
    };
    eventSource.onerror = () => {
      if (source !== eventSource) return;
      if (!entries.size && !upload && !starting && !importStarting && !intakeBatch?.active && !removedCleanup.size && !cleanupIds.size) {
        // An empty disconnected collection is reclaimable on the server.
        // A later intake creates one fresh collection instead of reusing a
        // permanently expired ID or keeping a reconnect loop alive.
        closeSource(); collectionId = null; collectionRevision = -1; jobs = [];
        message('Local connection closed. Add files to begin again.');
      } else message('Workspace connection interrupted; reconnecting…', true);
    };
  }
  async function removeOwned(id) {
    const response = await request(`/api/workspace?workspace=${encodeURIComponent(id)}`, { method: 'DELETE', cache: 'no-store' });
    const data = await response.json();
    if (!response.ok && response.status !== 404) throw new Error(data.error || 'Remove File could not complete.');
    return data;
  }
  function entryHasWork(entry) { return Boolean(entry?.snapshot.intakePending || entry?.profile?.hasChanges() || Object.values(entry?.profile?.state().editorState?.pendingCut || {}).some(Number.isFinite)
    || entry?.snapshot.activeOperation || entry?.snapshot.playback || entry?.snapshot.conversion?.output || entry?.snapshot.editedOutput || jobActive(entry?.snapshot.id)); }
  function hasTemporaryWork() { saveSelected(); return Boolean([...entries.values()].some(entryHasWork) || upload || pendingUploads.length || starting || importStarting || intakeBatch?.active || removedCleanup.size || cleanupIds.size); }
  async function discard() {
    if (discarding || removals.has(workspaceId)) return;
    saveSelected();
    const selected = entries.get(workspaceId);
    if (entryHasWork(selected) && !root.confirm(transport && selected.snapshot.intakePending
      ? 'Remove this file and stop adding the rest of the playlist? Files already added will remain.'
      : 'Remove this file and discard its cuts, output settings, and temporary results? Any queued or running work for this file will be cancelled.')) return;
    if (!workspaceId) { reset('Local copy cancelled. Cleanup of any partial copy will be attempted.'); return; }
    const id = workspaceId, entry = entries.get(id);
    ++generation;
    discarding = true; planVersion++; clearTimeout(reviewTimer); reviewQueued = false;
    editor.reset(); removedIds.add(id); if (upload) removedDuringUpload.add(id); invalidateBatch();
    message('Removing local file…'); processingControls();
    const removal = { collectionId, connectionEpoch, revision: collectionRevision, generation,
      messageVersion, confirmedRemoved: false };
    removals.set(id, removal);
    const current = () => removals.get(id) === removal && collectionId === removal.collectionId
      && connectionEpoch === removal.connectionEpoch;
    const ownsView = () => workspaceId === id && generation === removal.generation;
    try {
      const data = await removeOwned(id);
      // Progress may already have removed this file, completed cleanup, or
      // switched the selected view. The DELETE reply is an acknowledgement,
      // not a newer collection snapshot or a source of current cleanup copy.
      if (!current() || removal.confirmedRemoved) return;
      const showMessage = ownsView() && messageVersion === removal.messageVersion;
      if (!entry?.seenInCollection && data.cleanup && data.cleanup.status !== 'complete') cleanupIds.add(id);
      if (entries.get(id) === entry) entries.delete(id);
      if (workspaceId === id) { workspaceId = null; profile = null; snapshot = null; discarding = false; if (entries.size) selectEntry(entries.keys().next().value); else reset(); }
      renderCleanup();
      renderFiles(); if (showMessage) message('Local file removed.'); publish();
    } catch (error) {
      if (!current() || removal.confirmedRemoved) return;
      const restoreView = ownsView(), showMessage = restoreView && messageVersion === removal.messageVersion;
      removedIds.delete(id); if (!entries.has(id)) entries.set(id, entry);
      if (restoreView) { discarding = false; operationRequest = false; workspaceId = null; selectEntry(id); }
      renderFiles(); if (showMessage) message(error.message, true); processingControls(); publish();
    } finally {
      if (removals.get(id) === removal) removals.delete(id);
    }
  }
  async function beginUpload(file) {
    if (!file || upload) return;
    const uploadToken = uploadGeneration;
    if (!workspaceId) intake.hidden = true; progress.hidden = false;
    root.LVOVDProgress($('#workspace-progress-bar'), null);
    try { await ensureCollection(); } catch (error) {
      if (uploadToken !== uploadGeneration) return;
      pendingUploads = []; starting = false; progress.hidden = true; if (!workspaceId) intake.hidden = false;
      message(error.message, true); publish(); return;
    }
    if (uploadToken !== uploadGeneration) return;
    const xhr = new root.XMLHttpRequest(); upload = xhr; uploadName = file.name; starting = false;
    if (!workspaceId) intake.hidden = true; progress.hidden = false; publish(); renderFiles();
    xhr.open('POST', '/api/media/local'); xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.setRequestHeader('X-LVOVD-Filename', encodeURIComponent(file.name));
    xhr.setRequestHeader('X-LVOVD-Collection', collectionId);
    xhr.upload.onprogress = event => {
      if (upload !== xhr) return;
      $('#workspace-progress-label').textContent = `Copying ${file.name.slice(0, 255)} · ${facts.formatBytes(event.loaded)} / ${facts.formatBytes(file.size)}`;
      root.LVOVDProgress($('#workspace-progress-bar'), event.loaded / file.size * 100);
    };
    function finish(text) {
      if (upload !== xhr) return;
      upload = null; uploadName = null; input.value = ''; progress.hidden = snapshot?.status === 'ready' || !snapshot;
      removedDuringUpload.clear();
      if (!workspaceId) intake.hidden = false;
      if (text) message(text, true);
      renderFiles(); publish();
      const next = pendingUploads.shift(); if (next) beginUpload(next);
    }
    xhr.onerror = () => finish('The local file copy was interrupted. Other files are unchanged.');
    xhr.onabort = () => finish('Local copy cancelled. Cleanup of the partial copy will be attempted.');
    xhr.onload = () => {
      let data; try { data = JSON.parse(xhr.responseText); } catch {}
      if (upload !== xhr) return;
      if (xhr.status < 200 || xhr.status >= 300 || !data?.workspaceId) { finish([data?.error || 'Local intake failed.', data?.cleanup?.message].filter(Boolean).join(' ')); return; }
      if (!removedIds.has(data.workspaceId) && !removedDuringUpload.has(data.workspaceId)) {
        let entry = entries.get(data.workspaceId);
        if (!entry) {
          entry = { snapshot: data.workspace, profile: data.workspace.inspection ? profiles.create(data.workspace) : null, plan: null, needsInitialReview: true };
          if (entry.profile && sharedSettings) copyOutputSettings(entry, sharedSettings);
          entries.set(data.workspaceId, entry);
        }
        if (!workspaceId) selectEntry(data.workspaceId);
      }
      finish();
    };
    xhr.send(file);
  }
  function addFiles(files) {
    if (recoveryBusy) return message('Wait for the previous workbench to finish opening or removing.', true);
    if (!files.length) return;
    const maximum = limits.maxEntries || 20;
    if (files.length + entries.size + pendingUploads.length + (upload || starting ? 1 : 0) > maximum) return message(`Add at most ${maximum} files in total. No files were added.`, true);
    if (files.some(file => !file.size || file.size > 100 * 1024 ** 3)) return message('Each file must be nonempty and no larger than 100 GiB. No files were added.', true);
    const sourceBytes = [...entries.values()].reduce((sum, entry) => sum + (entry.snapshot.source?.size || 0), 0);
    if (sourceBytes + [...pendingUploads, ...files].reduce((sum, file) => sum + file.size, 0) > 100 * 1024 ** 3) return message('Combined source files must fit within 100 GiB. No files were added.', true);
    pendingUploads.push(...files); if (!upload && !starting) { starting = true; beginUpload(pendingUploads.shift()); }
    publish(); renderFiles();
  }
  async function acquire(detail) {
    if (!detail || entries.size || upload || starting || cleanupIds.size || removedCleanup.size) { publish(); return; }
    const token = ++generation; starting = true; acquiring = true; publish(); intake.hidden = true; progress.hidden = false;
    message('Acquiring the selected source once for local use…'); panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    try {
      const ownedCollection = await ensureCollection();
      const data = await post('/api/workspace/url', detail);
      if (generation !== token) { if (data.workspaceId) await removeOwned(data.workspaceId); return; }
      const attached = await post('/api/processing/collection/attach', { collectionId: ownedCollection, workspaceId: data.workspaceId });
      starting = false; acquiring = false; acceptCollection(attached.collection || attached);
    } catch (error) { if (generation === token) { acquiring = false; reset(error.message); } }
  }
  function renderOptions(options) {
    if (!options) return;
    $('#processing-capability-note').textContent = options.checked === false
      ? 'Local capabilities could not be checked. Keep the original bytes, or retry the capability check to show available output choices.' : '';
    const choices = [
      ['#processing-video-codec', options.videoCodecs], ['#processing-container', options.containers], ['#processing-audio-codec', options.audioCodecs],
      ['#processing-frame-rate', [{ value: '', label: 'Unchanged' }, ...(options.frameRates || []).map(value => ({ value: String(value), label: `${value} fps` }))]],
      ['#processing-preset', (options.presets || []).map(value => ({ value, label: value[0].toUpperCase() + value.slice(1) }))]
    ];
    for (const [selector, entries] of choices) {
      if (!entries?.length) continue;
      const select = $(selector), chosen = select.value;
      select.replaceChildren();
      const defaultValue = selector === '#processing-container' ? 'source' : selector === '#processing-frame-rate' ? '' : selector === '#processing-preset' ? 'medium' : 'unchanged';
      for (const entry of entries) { const option = document.createElement('option'); option.value = entry.value; option.textContent = entry.label; option.defaultSelected = entry.value === defaultValue; select.append(option); }
      if (![...select.options].some(option => option.value === chosen)) {
        const option = document.createElement('option'); option.value = chosen; option.textContent = `${chosen} (unavailable)`; option.disabled = true; select.append(option);
      }
      select.value = chosen;
    }
  }
  function renderPlan() {
    $('#conversion-plan-title').textContent = plan.message;
    const list = $('#processing-plan-facts'); list.replaceChildren();
    appendFact(list, 'Source duration', facts.formatDuration(plan.inputDurationSeconds ?? snapshot.inspection.durationSeconds));
    appendFact(list, 'Retained duration', facts.formatDuration(plan.timing?.durationSeconds));
    const output = plan.output || {}, settings = plan.settings || profile.draft().settings;
    appendFact(list, 'Output', [output.videoCodec && facts.familiarCodecName(output.videoCodec), output.container || output.extension].filter(Boolean).join(' · ') || 'See review');
    if (output.width && output.height) appendFact(list, 'Dimensions', `${output.width} × ${output.height}${settings.scale?.mode !== 'unchanged' ? ' (adjusted to fit aspect)' : ''}${output.frameRate ? ` · ${output.frameRate} fps` : ''}`);
    if (output.sampleAspectRatio && !['1:1', '1/1'].includes(output.sampleAspectRatio)) appendFact(list, 'Pixel aspect', `${output.sampleAspectRatio} · preserves display proportions`);
    appendFact(list, 'Encoding', rateDescription(settings.rate));
    const estimate = plan.sizeEstimate;
    appendFact(list, 'Estimated size', estimate?.bytes != null ? `${sizeInMB(estimate.bytes)}${estimate.exact ? ' (exact original bytes)' : ' (approx.)'}` : estimate?.explanation || 'Size varies with quality and content');
    if (plan.rateBudget?.videoBitrate != null) appendFact(list, 'Video bitrate budget', `${(plan.rateBudget.videoBitrate / 1000).toFixed(1)} kbps`);
    if (plan.rateBudget?.audioBitsPerSecond != null) appendFact(list, 'Audio budget', `${(plan.rateBudget.audioBitsPerSecond / 1000).toFixed(1)} kbps · ${sizeInMB(plan.rateBudget.audioBytes)}`);
    if (plan.rateBudget?.overheadBytes != null) appendFact(list, 'Container reserve', sizeInMB(plan.rateBudget.overheadBytes));
    appendFact(list, 'Audio', output.audioCodec ? `${facts.familiarCodecName(output.audioCodec)}${settings.audio?.bitrateKbps ? ` · ${settings.audio.bitrateKbps} kbps` : ''} · ${plan.streams?.find(stream => stream.role === 'audio')?.action || 'unchanged'}` : 'No audio output');
    if (output.sampleRate) appendFact(list, 'Audio format', `${output.sampleRate} Hz · ${output.channelLayout || output.channels + ' channels'} · ${output.bitDepth ? output.bitDepth + '-bit ' + output.representation : ['aac', 'mp3', 'opus'].includes(output.audioCodec) ? 'lossy; decoded precision measured after processing' : 'precision unknown'}`);
    $('#conversion-changes').replaceChildren(); $('#conversion-warnings').replaceChildren();
    for (const change of plan.changes || []) { const item = document.createElement('li'); item.textContent = change; $('#conversion-changes').append(item); }
    for (const warning of plan.warnings || []) {
      const label = document.createElement('label'), text = document.createElement('span'); text.textContent = warning.message; label.className = 'conversion-warning';
      if (warning.required !== false) { const box = document.createElement('input'); box.type = 'checkbox'; box.required = true; box.value = warning.id; box.addEventListener('change', processingControls); label.append(box); }
      label.append(text); $('#conversion-warnings').append(label);
    }
    $('#processing-filename-preview').textContent = plan.downloadFilename || snapshot.source?.name || '';
    renderEstimates(); renderOptions(plan.options); renderSettings();
  }
  async function reviewPlan() {
    clearTimeout(reviewTimer);
    if (!workspaceId || !profile || discarding) return;
    if (reviewInFlight) { reviewQueued = true; return; }
    reviewQueued = false;
    if (!settingsForm.checkValidity()) { planBusy = false; $('#conversion-plan-title').textContent = 'Enter valid values in the output settings.'; processingControls(); return; }
    const token = generation, version = planVersion, submittedDraft = profile.draft();
    reviewInFlight = true; planBusy = true; retry.hidden = true; clearTimeout(retryTimer); processingControls();
    try {
      const data = await post('/api/processing/plan', submittedDraft);
      if (token !== generation || version !== planVersion || submittedDraft.draftRevision !== profile?.draft().draftRevision) return;
      plan = data.plan; renderPlan();
      const entry = entries.get(workspaceId); if (entry) entry.plan = plan;
      if (plan.reason === 'capability-check' || plan.options?.checked === false) {
        retry.hidden = false; retry.disabled = true; retry.textContent = 'Retry Capability Check (available in 30 seconds)';
        retryTimer = setTimeout(() => { if (token === generation && version === planVersion) { retry.disabled = false; retry.textContent = 'Retry Capability Check'; } }, 30000);
      }
    } catch (error) { if (token === generation && version === planVersion) $('#conversion-plan-title').textContent = error.message; }
    finally {
      reviewInFlight = false;
      if (token === generation && version === planVersion) { planBusy = false; processingControls(); }
      if (reviewQueued && workspaceId && !discarding) reviewTimer = setTimeout(reviewPlan, 300);
    }
  }
  async function preparePreview() {
    const id = workspaceId, entry = entries.get(id);
    if (!profile || !entry || !snapshot?.editor?.eligible || snapshot?.playback?.url || snapshot?.activeOperation || jobActive() || processingElsewhere() || entry.previewRequest || discarding) return;
    const sourceAssetId = snapshot.sourceAssetId, request = { progressRevision: entry.progressRevision };
    Object.assign(entry, { previewRequest: true, previewAttempted: true, previewError: null, previewToken: request });
    const ownsRequest = () => entries.get(id) === entry && !removedIds.has(id)
      && entry.previewToken === request && entry.snapshot.sourceAssetId === sourceAssetId;
    processingControls();
    try {
      const data = await post('/api/workspace/editor', { workspaceId: id, sourceAssetId });
      // A preparing acknowledgement can arrive after aggregate progress has
      // already supplied ready playback or a retryable failure for this entry.
      // Use HTTP only while no newer authoritative entry snapshot has arrived.
      if (ownsRequest() && entry.progressRevision === request.progressRevision) {
        entry.snapshot = { ...entry.snapshot, playback: data.workspace.playback, editor: data.workspace.editor };
        if (workspaceId === id) accept(entry.snapshot);
      }
    } catch (error) {
      if (ownsRequest() && !entry.snapshot.playback?.url) entry.previewError = error.message;
    } finally {
      // Selection can move A -> B -> A while the request is pending. Settlement
      // belongs to the live entry/request; controls read that entry directly.
      if (ownsRequest()) { entry.previewRequest = false; if (workspaceId === id) processingControls(); }
    }
  }
  $('#processing-prepare-preview').addEventListener('click', preparePreview);
  $('#processing-file-list').addEventListener('change', event => selectEntry(event.target.value));
  settingsForm.addEventListener('submit', event => event.preventDefault());
  $('#processing-clear-video-settings').addEventListener('click', () => {
    if (!profile) return;
    const settings = profile.state().settings, defaults = profiles.defaults();
    for (const key of ['videoCodec', 'scale', 'frameRate', 'rate']) settings[key] = defaults[key];
    const entry = entries.get(workspaceId); entry.copiedInactiveVideo = false; entry.videoDraft = null;
    profile.update({ settings }); if (sharedSettings) applyOutputSettings(settings);
    restoreSettings(settings); invalidatePlan(true); renderSettings(); processingControls();
  });
  function settingsChanged(event) {
    if (event.target.id === 'processing-container') {
      const entry = entries.get(workspaceId);
      if (entry) {
        entry.copiedInactiveVideo = false;
        if (snapshot?.inspection?.video && profiles.audioContainers.includes(event.target.value) && !profiles.audioContainers.includes(profile.state().settings.container)) {
          const previous = profile.state().settings; entry.videoDraft = {};
          for (const key of ['videoCodec', 'scale', 'frameRate', 'rate']) entry.videoDraft[key] = structuredClone(previous[key]);
        }
      }
    }
    if (event.target.id === 'processing-container' && profiles.audioContainers.includes(event.target.value)) {
      const codec = ({ m4a: 'aac', mp3: 'mp3', opus: 'opus', flac: 'flac', wav: 'pcm' })[event.target.value];
      setSelectValue('#processing-audio-codec', codec);
    }
    if (['processing-container', 'processing-audio-codec'].includes(event.target.id)
      && (['flac', 'wav'].includes($('#processing-container').value) || ['flac', 'pcm'].includes($('#processing-audio-codec').value))) $('#processing-audio-bitrate').value = '';
    if (event.target.id === 'processing-video-bitrate') settingsForm.querySelector('[name="processing-rate"][value="bitrate"]').checked = true;
    if (event.target.id === 'processing-maximum-mb') settingsForm.querySelector('[name="processing-rate"][value="size"]').checked = true;
    if (event.target.name === 'processing-rate') {
      if (rateMode() === 'bitrate' && !$('#processing-video-bitrate').value) $('#processing-video-bitrate').value = '2000';
      if (rateMode() === 'size' && !$('#processing-maximum-mb').value) $('#processing-maximum-mb').value = '10';
    }
    refreshDraft();
  }
  settingsForm.addEventListener('change', settingsChanged); settingsForm.addEventListener('input', settingsChanged);
  for (const id of ['processing-suffix-enabled', 'processing-filename-suffix']) {
    $(`#${id}`).addEventListener('change', refreshDraft); $(`#${id}`).addEventListener('input', refreshDraft);
  }
  document.addEventListener('lvovd:editor-plan-changed', refreshDraft);
  document.addEventListener('lvovd:editor-state-changed', () => { if (profile && !resetting && editor.authoringState().workspaceId === workspaceId) { profile.update({ editorState: editor.authoringState() }); processingControls(); } });
  $('#processing-reset').addEventListener('click', () => {
    if (!profile) return;
    if ((profile.hasChanges() || editor.hasPendingWork()) && !root.confirm('Reset this file’s cuts and output settings? The original source and any previous download will be kept.')) return;
    sharedSettings = null; $('#processing-apply-all').checked = false;
    resetting = true; settingsForm.reset(); editor.resetFile(); profile.reset(); resetting = false;
    const entry = entries.get(workspaceId); entry.videoDraft = null; entry.copiedInactiveVideo = false;
    profile.update({ editorState: editor.authoringState() }); invalidatePlan(true); renderSettings(); processingControls();
  });
  retry.addEventListener('click', reviewPlan);
  function invalidateBatch() {
    batchVersion++; batchPlans = []; $('#processing-batch-submit').disabled = true;
    if (!$('#processing-batch-review').hidden) $('#processing-batch-files').textContent = 'Files or settings changed. Choose Review All Files to review the current drafts again.';
  }
  function batchCanSubmit() {
    const selected = batchPlans.filter(item => item.selected?.checked);
    $('#processing-batch-submit').disabled = batchBusy || !selected.length || selected.some(item => item.warnings.some(box => !box.checked)
      || item.entry.profile.draft().draftRevision !== item.plan.draftRevision || jobActive(item.entry.snapshot.id));
  }
  function copyOutputSettings(entry, settings) {
    const changed = entry.profile.update({ settings: profiles.copySettings(settings) });
    if (changed) {
      entry.plan = null; entry.scaleChoice = null; entry.copiedInactiveVideo = true; entry.videoDraft = null;
    }
    return changed;
  }
  function applyOutputSettings(settings) {
    sharedSettings = profiles.copySettings(settings);
    let changed = false;
    for (const [id, entry] of entries) {
      if (id !== workspaceId && entry.profile) changed = copyOutputSettings(entry, settings) || changed;
    }
    if (changed) invalidateBatch();
  }
  $('#processing-apply-all').addEventListener('change', event => {
    if (!event.target.checked || !profile) { sharedSettings = null; return; }
    saveSelected(); applyOutputSettings(profile.state().settings);
    message('All output settings now apply to every file. Cuts, queued work and existing downloads stay unchanged.');
  });
  $('#processing-process-all').addEventListener('click', async () => {
    saveSelected(); invalidateBatch(); const version = batchVersion;
    batchBusy = true; $('#processing-batch-review').hidden = false; $('#processing-batch-files').textContent = 'Reviewing files…'; processingControls();
    const reviewed = [];
    try {
      for (const entry of entries.values()) {
        if (version !== batchVersion) return;
        const draft = entry.profile?.draft(), output = entry.snapshot.conversion?.output;
        const revision = output?.draftRevision ?? output?.processingSnapshot?.draftRevision ?? output?.provenance?.draftRevision;
        let reason = !draft ? 'Source preparation is not complete.' : jobActive(entry.snapshot.id) ? 'Already queued or running.'
          : output && revision === draft.draftRevision ? 'This draft already has a successful download.' : null;
        let reviewedPlan = null;
        if (!reason) {
          try {
            reviewedPlan = (await post('/api/processing/plan', draft)).plan;
            if (!['executable', 'no-op'].includes(reviewedPlan.status)) reason = reviewedPlan.message;
          } catch (error) { reason = error.message; }
        }
        if (version !== batchVersion) return;
        reviewed.push({ entry, plan: reviewedPlan, reason });
      }
      $('#processing-batch-files').replaceChildren(); batchPlans = reviewed;
      for (const item of reviewed) {
        const row = document.createElement('div'); row.className = 'processing-batch-row';
        const label = document.createElement('label'), checkbox = document.createElement('input'), title = document.createElement('span');
        checkbox.type = 'checkbox'; checkbox.checked = !item.reason; checkbox.disabled = Boolean(item.reason); item.selected = checkbox; item.warnings = [];
        title.textContent = item.entry.snapshot.source?.name || 'Local file'; label.append(checkbox, title); row.append(label);
        const summary = document.createElement('p'); summary.className = 'help';
        summary.textContent = item.reason || [`Draft ${item.plan.draftRevision}`, facts.formatDuration(item.plan.timing?.durationSeconds), item.plan.downloadFilename, item.plan.message].filter(Boolean).join(' · ');
        row.append(summary); checkbox.addEventListener('change', batchCanSubmit);
        if (!item.reason) {
          const details = document.createElement('details'), heading = document.createElement('summary'), settings = document.createElement('p');
          heading.textContent = 'Output settings'; details.className = 'processing-review-details'; settings.className = 'help';
          const output = item.plan.output || {}, requested = item.plan.settings;
          settings.textContent = [output.videoCodec && facts.familiarCodecName(output.videoCodec), output.container,
            output.width && `${output.width} × ${output.height}`, output.frameRate && `${output.frameRate} fps`,
            output.videoCodec && rateDescription(requested.rate), output.audioCodec ? `${facts.familiarCodecName(output.audioCodec)} audio${requested.audio.bitrateKbps ? ` · ${requested.audio.bitrateKbps} kbps` : ''}` : 'No audio output',
            item.plan.sizeEstimate?.bytes != null ? `${sizeInMB(item.plan.sizeEstimate.bytes)} ${item.plan.sizeEstimate.exact ? 'exact' : 'estimated'}` : item.plan.sizeEstimate?.explanation].filter(Boolean).join(' · ');
          const changes = document.createElement('ul');
          for (const change of item.plan.changes || []) { const line = document.createElement('li'); line.textContent = change; changes.append(line); }
          details.append(heading, settings, changes); row.append(details);
        }
        if (!item.reason) for (const warning of item.plan.warnings || []) {
          const warningLabel = document.createElement('label'); warningLabel.className = 'conversion-warning';
          if (warning.required !== false) { const box = document.createElement('input'); box.type = 'checkbox'; box.value = warning.id; box.addEventListener('change', batchCanSubmit); item.warnings.push(box); warningLabel.append(box); }
          const text = document.createElement('span'); text.textContent = warning.message; warningLabel.append(text); row.append(warningLabel);
        }
        $('#processing-batch-files').append(row);
      }
    } finally { batchBusy = false; batchCanSubmit(); processingControls(); }
  });
  $('#processing-batch-close').addEventListener('click', () => { invalidateBatch(); $('#processing-batch-review').hidden = true; });
  $('#processing-batch-submit').addEventListener('click', async () => {
    batchCanSubmit(); if ($('#processing-batch-submit').disabled) return;
    const chosen = batchPlans.filter(item => item.selected.checked);
    const id = collectionId, token = generation, initiatingFocus = document.activeElement;
    batchBusy = true; batchCanSubmit(); processingControls();
    try {
      const requests = chosen.map(item => ({ ...item.entry.profile.submit(item.plan), acknowledgedWarnings: item.warnings.filter(box => box.checked).map(box => box.value) }));
      const data = await post('/api/processing/queue', { collectionId, entries: requests });
      if (collectionId !== id) return;
      acceptCollection(data.collection || data); invalidateBatch(); $('#processing-batch-review').hidden = true;
      if (token === generation && (document.activeElement === initiatingFocus || document.activeElement === document.body)) revealProcessingResults();
    } catch (error) { message(error.message, true); invalidateBatch(); }
    finally { batchBusy = false; processingControls(); }
  });
  start.addEventListener('click', async () => {
    if (start.disabled) return;
    if (!settingsForm.reportValidity()) return;
    if (!plan) { await reviewPlan(); return; }
    const token = generation, reviewed = plan, submitted = profile.submit(reviewed);
    operationRequest = true; processingControls();
    try {
      const data = await post('/api/processing/queue', { collectionId, entries: [{ ...submitted,
        acknowledgedWarnings: [...$('#conversion-warnings').querySelectorAll('input:checked')].map(box => box.value) }] });
      acceptCollection(data.collection || data);
      if (token === generation) revealProcessingResults();
    } catch (error) { if (token === generation) { $('#conversion-plan-title').textContent = error.message; plan = null; } }
    finally { if (token === generation) { operationRequest = false; processingControls(); } }
  });
  for (const [button, endpoint] of [[cancel, '/api/processing/queue/cancel'], [$('#processing-cancel-all'), '/api/processing/queue/cancel'], [$('#conversion-cleanup'), '/api/conversion/cleanup']]) {
    button.addEventListener('click', async () => {
      const token = generation; button.disabled = true;
      try {
        const selected = button === cancel ? { workspaceId, ...(transport ? { jobId: currentJob()?.id } : {}) } : {};
        const data = await post(endpoint, endpoint.includes('/queue/') ? { collectionId, ...selected } : { workspaceId });
        if (data.collection || data.id === collectionId) acceptCollection(data.collection || data);
        else if (token === generation) accept(data.workspace);
      }
      catch (error) { if (token === generation) $('#conversion-status').textContent = error.message; }
      finally { if (token === generation) processingControls(); }
    });
  }
  function renderCleanup() {
    const list = $('#workspace-removed-cleanup'); list.replaceChildren(); list.hidden = !removedCleanup.size;
    for (const item of removedCleanup.values()) {
      const row = document.createElement('li'); row.textContent = item.name + ' — cleanup ' + item.status + '. ' + item.message; list.append(row);
    }
    const button = $('#workspace-retry-cleanup'); button.hidden = !cleanupIds.size && !removedCleanup.size;
    button.disabled = cleanupBusy || (!cleanupIds.size && ![...removedCleanup.values()].some(item => item.status === 'failed'));
  }
  $('#workspace-retry-cleanup').addEventListener('click', async () => {
    if (cleanupBusy) return; cleanupBusy = true; renderCleanup();
    const owner = collectionId;
    try {
      for (const item of [...removedCleanup.values()]) if (item.status === 'failed') {
        const data = await post('/api/processing/cleanup', { collectionId: owner, workspaceId: item.workspaceId });
        if (collectionId === owner) acceptCollection(data.collection);
      }
      for (const id of cleanupIds) { const data = await removeOwned(id); if (!data.cleanup || data.cleanup.status === 'complete') cleanupIds.delete(id); }
      publish();
    } catch (error) { if (cleanupIds.size || removedCleanup.size) message(error.message, true); }
    finally { cleanupBusy = false; renderCleanup(); }
  });
  async function chooseFiles() {
    if (!transport) { input.click(); return; }
    choose.disabled = true; $('#processing-add-files').disabled = true;
    const token = generation;
    try { const owner = await ensureCollection(); const result = await transport.pick(owner);
      if (result?.failure && token === generation) message(result.failure.message, true);
    } catch (error) { if (token === generation) message(error.message, true); }
    finally { choose.disabled = false; $('#processing-add-files').disabled = false; }
  }
  choose.addEventListener('click', chooseFiles);
  $('#processing-add-files').addEventListener('click', chooseFiles);
  input.addEventListener('change', () => addFiles([...input.files || []]));
  for (const selector of ['#workspace-discard', '#workspace-failure-discard']) $(selector).addEventListener('click', discard);
  $('#workspace-cancel').addEventListener('click', () => {
    if (upload || pendingUploads.length || starting) {
      uploadGeneration++; pendingUploads = []; starting = false;
      if (acquiring) { acquiring = false; generation++; }
      if (upload) upload.abort(); else { progress.hidden = true; if (!workspaceId) intake.hidden = false; publish(); }
    }
    else discard();
  });
  for (const name of ['dragenter', 'dragover']) panel.addEventListener(name, event => { event.preventDefault(); intake.classList.add('dragover'); });
  panel.addEventListener('dragleave', () => intake.classList.remove('dragover'));
  panel.addEventListener('drop', event => {
    event.preventDefault(); intake.classList.remove('dragover');
    if (!transport) addFiles([...(event.dataTransfer?.files || [])]);
  });
  root.addEventListener('beforeunload', event => { if (hasTemporaryWork()) { event.preventDefault(); event.returnValue = ''; } });
  function renderImport() {
    $('#processing-import').hidden = !intakeBatch && !importStarting;
    $('#processing-import-status').textContent = intakeBatch?.active || !importStarting ? intakeBatch?.message || '' : 'Submitting selected items…';
    if (intakeBatch) $('#processing-import-status').textContent += ` ${intakeBatch.items.filter(item => item.status === 'ready' && !item.removed).length} of ${intakeBatch.items.length} ready.`;
    $('#processing-import-cancel').hidden = !intakeBatch?.active;
    $('#processing-import-cancel').disabled = intakeBatch?.status === 'cancelled';
    const list = $('#processing-import-items'); list.replaceChildren();
    for (const item of intakeBatch?.items || []) {
      const row = document.createElement('li'); row.textContent = item.title + ' — ' + (item.removed ? 'Removed' : item.status) + (item.message === 'Not started' || item.message === 'Cancelled — not started' ? ' (not started)' : '');
      if (item.failure && (!item.workspaceId || item.removed)) {
        const detail = document.createElement('div'); detail.textContent = [item.failure.title, item.failure.explanation, item.failure.help].filter(Boolean).join(' '); row.append(detail);
      }
      list.append(row);
    }
  }
  async function importPlaylist(detail) {
    if (importStarting || intakeBatch?.active) { publish(); return; }
    const token = {}; importRequest = token; importStarting = true; renderImport(); publish();
    try {
      const id = await ensureCollection();
      const data = await post('/api/processing/import', { collectionId: id, requestId: root.crypto.randomUUID(), ...structuredClone(detail) });
      if (importRequest !== token || collectionId !== id) return;
      acceptCollection(data.collection);
      panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (error) { if (importRequest === token) message(error.message, true); }
    finally { if (importRequest === token) { importStarting = false; renderImport(); publish(); } }
  }
  $('#processing-import-cancel').addEventListener('click', async () => {
    if (!intakeBatch?.active) return;
    const id = collectionId, requestId = intakeBatch.id;
    try {
      const data = await post('/api/processing/import/cancel', { collectionId: id, requestId });
      if (collectionId === id) acceptCollection(data.collection);
    } catch (error) { message(error.message, true); }
  });
  document.addEventListener('lvovd:workspace-import-playlist', event => importPlaylist(event.detail));
  document.addEventListener('lvovd:workspace-acquire-url', event => acquire(event.detail));
  root.LVOVDLocalWorkspace = { accept, openDownloadSource, openDownloadPlaylist, openSavedVideo, profileState() { saveSelected(); return profile?.state() || null; },
    collectionState() { saveSelected(); return { collectionId, selectedId: workspaceId, entries: [...entries.values()].map(entry => ({ ...entry.profile?.state(), workspace: structuredClone(entry.snapshot) })), jobs: structuredClone(jobs), limits: structuredClone(limits), intake: structuredClone(intakeBatch) }; } };
  publish();
  if (transport) transport.ready.then(ensureCollection).then(refreshRecovery).catch(error => message(error.message, true));
  else refreshRecovery();
})(typeof globalThis !== 'undefined' ? globalThis : this);
