'use strict';
(async function () {
  const native = globalThis.LVOVDNative;
  const el = id => document.getElementById(id);
  const url = el('download-url'), message = el('download-message');
  const previewButton = el('download-preview-button'), start = el('download-start');
  const edit = el('download-edit-source'), editNote = el('download-edit-note');
  const folders = [el('download-choose-folder'), el('editor-choose-folder'), el('settings-choose-folder')];
  const rows = new Map();
  const states = { queued: 'Queued', downloading: 'Downloading', processing: 'Processing',
    saving: 'Saving', saved: 'Saved', saveFailed: 'Save failed', failed: 'Failed', cancelling: 'Cancelling', cancelled: 'Cancelled' };
  let ready = false, choosing = false, submitting = false, previewing = false;
  let openingEditor = false, intakeBusy = false;
  let destination = null, preview = null, previewGeneration = 0, revision = -1;
  const queueList = el('download-jobs'), queuePages = el('download-queue-pages');
  const queuePrevious = el('download-queue-previous'), queueNext = el('download-queue-next');
  const queuePageLabel = el('download-queue-page'), queueError = el('download-queue-error');
  let queuePage = 0, queuePageCount = 1, queueBusy = false, historyRevision = 0;
  let failuresSeen = 0;
  const failureNotice = el('download-failure-notice');
  const historyList = el('desktop-history-list'), historyStatus = el('desktop-history-status');
  const historyMore = el('desktop-history-more'), historyRetry = el('desktop-history-retry');
  const historyClear = el('desktop-history-clear');
  const historyRows = new Map(), dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  let historyLimit = 20, historyRequest = 0;
  let historyMutating = false;

  async function removeHistory(id) {
    if (historyMutating) return;
    if (!id && !window.confirm('Clear all download history? Saved files will stay on disk.')) return;
    historyMutating = true;
    try {
      if (id) await native.call('delete_history', { id });
      else await native.call('clear_history');
      await refreshHistory();
    } catch (error) {
      historyStatus.textContent = error.message;
      historyStatus.classList.add('error');
    } finally {
      historyMutating = false;
    }
  }
  historyClear.onclick = () => removeHistory();

  function historyFile(list, record, index, name) {
    const file = child(list, 'li');
    file.className = 'history-file';
    child(file, 'span').textContent = name;
    if (!record.accessibleFiles.includes(index)) {
      const note = child(file, 'span');
      note.className = 'status';
      note.textContent = 'Location not recorded';
      return;
    }
    const actions = child(file, 'div'), status = child(file, 'p');
    actions.className = 'download-job-actions';
    actions.setAttribute('role', 'group');
    actions.setAttribute('aria-label', name);
    status.setAttribute('role', 'status');
    status.className = 'status error';
    for (const [label, command] of [['Open File', 'open_download'], ['Show in Folder', 'reveal_download']]) {
      const button = child(actions, 'button');
      button.type = 'button';
      button.className = 'text-button';
      button.textContent = label;
      button.onclick = async () => {
        if (historyMutating) return;
        for (const action of actions.children) action.disabled = true;
        status.textContent = '';
        try {
          await native.call(command, { request: { jobId: record.id, index, history: true } });
        } catch (error) {
          status.textContent = error.message;
        } finally {
          for (const action of actions.children) action.disabled = false;
        }
      };
    }
  }

  function historyOutcomeSummary(record) {
    const outcomes = record.outcomes || [];
    if (!outcomes.length) return 'Saved';
    const incomplete = outcomes.some(item => item.status === 'saved' && item.explanation);
    if (!record.reuse?.playlistItems) return incomplete ? 'Saved with missing extras' : states[outcomes[0].status];
    const parts = [];
    for (const status of ['saved', 'saveFailed', 'failed', 'cancelled']) {
      const count = outcomes.filter(outcome => outcome.status === status).length;
      if (count) parts.push(count + ' ' + states[status].toLowerCase());
    }
    if (incomplete) parts.push('Missing extras');
    return parts.join(' · ');
  }

  async function refreshHistory() {
    const request = ++historyRequest;
    historyMore.disabled = historyRetry.disabled = true;
    try {
      const { records, hasMore } = await native.call('list_history', { limit: historyLimit });
      if (request !== historyRequest) return;
      const seen = new Set();
      for (const [index, record] of records.entries()) {
        seen.add(record.id);
        let row = historyRows.get(record.id);
        if (!row) {
          row = document.createElement('li');
          historyRows.set(record.id, row);
          const heading = child(row, 'div');
          heading.className = 'history-record-heading';
          const title = child(heading, 'strong');
          title.textContent = record.title;
          const actions = child(heading, 'div');
          actions.className = 'download-job-actions';
          if (record.reuse) {
            const again = child(actions, 'button');
            again.type = 'button';
            again.className = 'text-button';
            again.textContent = 'Use Again';
            again.onclick = () => {
              url.value = record.reuse.url;
              url.focus({preventScroll: true});
              el('download-form').scrollIntoView({block: 'start'});
              readPreview(record.reuse);
            };
          } else {
            child(actions, 'span').textContent = 'Source settings not recorded';
          }
          const remove = child(actions, 'button');
          remove.type = 'button';
          remove.className = 'text-button';
          remove.textContent = 'Delete';
          remove.setAttribute('aria-label', 'Delete history for ' + record.title);
          remove.onclick = () => removeHistory(record.id);
          const summary = child(child(row, 'details'), 'summary');
          summary.id = 'history-outcome-' + record.id;
          child(summary.parentElement, 'div').className = 'history-outcomes';
          child(summary.parentElement, 'ul');
        }
        const summary = row.querySelector('summary');
        const saved = new Date(record.savedAt * 1000);
        const stamp = Number.isFinite(saved.valueOf()) ? dateFormat.format(saved) : 'Date unavailable';
        summary.textContent = historyOutcomeSummary(record) + ' · ' + stamp + ' · ' +
          record.filenames.length + (record.filenames.length === 1 ? ' file' : ' files');
        const details = summary.nextElementSibling;
        const notes = (record.outcomes || []).filter(outcome => outcome.explanation).map(outcome =>
          record.reuse?.playlistItems ? outcome.title + ' · ' + outcome.explanation : outcome.explanation);
        if (details.textContent !== notes.join('')) {
          details.replaceChildren();
          for (const note of notes) child(details, 'p').textContent = note;
        }
        const files = details.nextElementSibling;
        const presentation = JSON.stringify([record.filenames, record.accessibleFiles]);
        if (files.dataset.presentation !== presentation) {
          files.dataset.presentation = presentation;
          files.replaceChildren();
          for (const [index, name] of record.filenames.entries()) historyFile(files, record, index, name);
        }
        if (historyList.children[index] !== row) historyList.insertBefore(row, historyList.children[index] || null);
      }
      for (const [id, row] of historyRows) if (!seen.has(id)) { row.remove(); historyRows.delete(id); }
      historyList.hidden = records.length === 0;
      historyClear.hidden = records.length === 0;
      historyMore.hidden = !hasMore;
      historyRetry.hidden = true;
      historyStatus.classList.remove('error');
      historyStatus.textContent = records.length ? '' : 'No download history yet.';
    } catch (error) {
      if (request !== historyRequest) return;
      historyStatus.textContent = error.message;
      historyStatus.classList.add('error');
      historyRetry.hidden = false;
    } finally {
      if (request === historyRequest) historyMore.disabled = historyRetry.disabled = false;
    }
  }
  historyMore.onclick = () => { historyLimit += 20; refreshHistory(); };
  historyRetry.onclick = refreshHistory;

  const options = globalThis.LVOVDDownloadOptions(controls);
  const playlistEntries = el('playlist-entries');
  function selectedEntries() {
    return [...playlistEntries.querySelectorAll('input:checked')].map(input => input.value);
  }
  function selectPlaylist(checked) {
    for (const input of playlistEntries.querySelectorAll('input:not(:disabled)')) input.checked = checked;
    controls();
  }
  el('playlist-all').onclick = () => selectPlaylist(true);
  el('playlist-none').onclick = () => selectPlaylist(false);
  playlistEntries.onchange = controls;

  function controls() {
    const playlist = preview?.playlist;
    const selected = playlist ? selectedEntries().length : 0;
    previewButton.disabled = !ready || previewing || !url.value.trim();
    start.disabled = !ready || choosing || submitting || !destination || (playlist && !selected) ||
      !(preview && (preview.choices ? options.valid() : preview.canDownload));
    if (playlist) {
      start.textContent = 'Download Selected (' + selected + ')';
      el('playlist-count').textContent = selected + ' of ' + playlistEntries.querySelectorAll('input:not(:disabled)').length + ' selected';
    }
    const choices = preview?.choices;
    const content = choices?.available ? options.editorSource().content : null;
    const video = content === 'av' || content === 'video';
    const includesAudioOnly = playlistEntries.querySelector('input:checked[data-editor-eligible="false"]');
    edit.textContent = playlist ? 'Add Selected to Local Media' : 'Edit Source Video';
    edit.disabled = !ready || openingEditor || intakeBusy || !video || !choices[content] ||
      Boolean(playlist && (!selected || includesAudioOnly));
    if (!choices?.available) editNote.textContent = '';
    else if (openingEditor || intakeBusy) editNote.textContent = 'Local Media is adding files.';
    else if (playlist) editNote.textContent = includesAudioOnly ? 'Deselect audio-only items to add these videos to Local Media.' :
      !video ? 'Choose Video + Audio or Video Only to add these items to Local Media.' : '';
    else editNote.textContent = video ? 'Edit opens the full source. Ranges, extras and SponsorBlock apply to Download.' :
      choices.av || choices.video ? 'Choose Video + Audio or Video Only to edit the source.' : 'This source has no editable video.';
    for (const button of folders) button.disabled = !ready || choosing;
    for (const id of ['settings-folder', 'download-folder', 'editor-folder']) el(id).textContent = destination?.path || 'Choose a folder';
    for (const row of rows.values()) {
      row.retry.disabled = !destination || choosing || row.pending;
      row.edit.disabled = !ready || openingEditor || intakeBusy;
    }
  }
  function resetPreview() {
    previewGeneration++;
    previewing = false;
    preview = null;
    el('download-preview').hidden = true;
    el('download-artwork').removeAttribute('src');
    message.textContent = '';
    controls();
  }
  el('download-clear').addEventListener('click', () => {
    failureNotice.hidden = true;
    url.value = '';
    options.reset(null);
    playlistEntries.replaceChildren();
    resetPreview();
    url.focus();
  });
  function time(seconds) {
    const n = Math.ceil(seconds);
    const hours = Math.floor(n / 3600), minutes = Math.floor(n / 60) % 60;
    return (hours ? hours + ':' + String(minutes).padStart(2, '0') : minutes) + ':' + String(n % 60).padStart(2, '0');
  }
  function renderPreview(value) {
    preview = value;
    const playlist = value.playlist;
    el('download-preview').hidden = false;
    el('download-title').textContent = value.title;
    el('download-facts').textContent = [value.source,
      playlist ? 'Playlist · Formats and extras vary by item' : Number.isFinite(value.duration) ? time(value.duration) : 'Duration unknown',
      value.choices ? '' : value.profile === 'compatible' ? 'Compatible MP4' : 'Maximum Quality'].filter(Boolean).join(' · ');
    el('download-filename').textContent = value.canDownload ? value.filename : '';
    options.reset(value);
    el('download-playlist').hidden = !playlist;
    el('playlist-limit').hidden = !playlist?.limited;
    playlistEntries.replaceChildren();
    for (const [index, entry] of (playlist?.entries || []).entries()) {
      const label = child(playlistEntries, 'label'), input = child(label, 'input');
      input.type = 'checkbox';
      input.value = entry.id;
      input.dataset.historyKey = entry.historyKey || '';
      input.dataset.editorEligible = String(entry.editorEligible !== false);
      input.checked = entry.selectable && value.choices.available;
      input.disabled = !input.checked;
      child(label, 'span').textContent = (index + 1) + '. ' + entry.title +
        (Number.isFinite(entry.duration) ? ' · ' + time(entry.duration) : '') + (input.disabled ? ' · Unavailable' : '');
    }
    const artwork = el('download-artwork');
    const hasArt = typeof value.artwork === 'string' && /^data:image\/(?:jpeg|png|webp);base64,/.test(value.artwork);
    artwork.hidden = !hasArt;
    if (hasArt) artwork.src = value.artwork;
    else artwork.removeAttribute('src');
    message.textContent = (value.choices?.available ? '' : value.message) || (destination ? '' : 'Choose an output folder to download this video.');
  }
  url.addEventListener('input', resetPreview);
  el('download-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (previewButton.disabled) return;
    readPreview();
  });
  async function readPreview(saved) {
    resetPreview();
    const generation = previewGeneration;
    previewing = true;
    message.textContent = 'Reading source information…';
    controls();
    try {
      const value = await native.call('preview_download', { request: { url: url.value.trim() } });
      if (generation !== previewGeneration) return;
      renderPreview(value);
      if (saved && value.choices?.available) {
        const wasPlaylist = Array.isArray(saved.playlistItems);
        if (wasPlaylist !== Boolean(value.playlist)) {
          if (value.playlist) selectPlaylist(false);
          message.textContent = 'The source type has changed. Review the new Preview before downloading.';
          return;
        }
        const warnings = options.restore(saved.options);
        if (wasPlaylist) {
          const previous = new Set(saved.playlistItems);
          for (const input of playlistEntries.querySelectorAll('input:not(:disabled)')) {
            input.checked = previous.delete(input.dataset.historyKey);
          }
          if (previous.size) warnings.push(previous.size + (previous.size === 1 ? ' previously selected item is unavailable' : ' previously selected items are unavailable'));
        }
        message.textContent = warnings.length ? 'Review these settings again: ' + warnings.join(', ') + '.' :
          'Previous settings restored. Review before downloading.';
      }
    } catch (error) {
      if (generation === previewGeneration) message.textContent = error.message;
    } finally {
      if (generation === previewGeneration) { previewing = false; controls(); }
    }
  }
  function setDestination(choice) {
    destination = choice;
    globalThis.LVOVDWorkspaceTransport.setSaveDestination(choice?.id || null);
  }
  async function choose(event) {
    if (choosing) return;
    choosing = true; controls();
    const status = event.currentTarget.id === 'editor-choose-folder' ? el('editor-folder-status')
      : el('desktop-settings').hidden ? message : el('settings-message');
    try {
      const choice = await native.call('choose_download_destination');
      if (choice) { setDestination(choice); status.textContent = ''; }
    } catch (error) { status.textContent = error.message; }
    finally { choosing = false; controls(); }
  }
  for (const button of folders) button.addEventListener('click', choose);
  document.addEventListener('lvovd:workspace-state', event => {
    intakeBusy = Boolean(event.detail.nativeImporting);
    controls();
  });
  function revealLocalMedia() {
    const local = el('desktop-local');
    local.focus({ preventScroll: true });
    local.scrollIntoView({ block: 'start' });
  }
  edit.addEventListener('click', async () => {
    if (edit.disabled) return;
    const generation = previewGeneration, previewId = preview.previewId;
    const selection = options.editorSource();
    const entryIds = preview.playlist ? selectedEntries() : null;
    openingEditor = true; controls();
    try {
      // Let button activation finish before moving keyboard focus to Local Media.
      await Promise.resolve();
      if (generation !== previewGeneration) return;
      revealLocalMedia();
      const workspace = globalThis.LVOVDLocalWorkspace;
      const isCurrent = () => generation === previewGeneration;
      if (entryIds) await workspace.openDownloadPlaylist(previewId, entryIds, selection, isCurrent);
      else await workspace.openDownloadSource(previewId, selection, isCurrent);
    } catch (error) {
      if (generation === previewGeneration) message.textContent = error.message;
    } finally { openingEditor = false; controls(); }
  });
  start.addEventListener('click', async () => {
    if (start.disabled) return;
    failureNotice.hidden = true;
    const generation = previewGeneration;
    submitting = true; controls();
    try {
      const entryIds = preview.playlist ? selectedEntries() : null;
      const request = { previewId: preview.previewId, destinationId: destination.id,
        ...(preview.choices ? { options: options.read() } : {}), ...(entryIds ? { entryIds } : {}) };
      await native.call('start_download', { request });
      if (generation === previewGeneration) message.textContent = entryIds ?
        'Added ' + entryIds.length + (entryIds.length === 1 ? ' item' : ' items') + ' to the download queue.' : 'Added to the download queue.';
    } catch (error) { if (generation === previewGeneration) message.textContent = error.message; }
    finally { submitting = false; controls(); }
  });
  function child(parent, tag) {
    const node = document.createElement(tag);
    parent.append(node);
    return node;
  }
  function createRow(id) {
    const li = child(queueList, 'li');
    const row = { li, title: child(li, 'strong'), status: child(li, 'p'), meter: child(li, 'div'),
      path: child(li, 'p'), failure: child(li, 'p'), note: child(li, 'p'), pending: false };
    li.dataset.jobId = id;
    row.status.className = 'download-job-status';
    row.meter.className = 'progress-track';
    row.meter.setAttribute('role', 'progressbar');
    row.fill = child(row.meter, 'div');
    row.fill.className = 'progress-bar';
    row.note.setAttribute('role', 'status');
    const actions = child(li, 'div');
    actions.className = 'download-job-actions';
    for (const [key, label, command] of [
      ['cancel', 'Cancel', 'cancel_download'], ['retry', 'Retry Save', 'retry_download_save'],
      ['open', 'Open File', 'open_download'], ['reveal', 'Show in Folder', 'reveal_download']
    ]) {
      const button = row[key] = child(actions, 'button');
      button.dataset.action = key;
      button.type = 'button'; button.textContent = label; button.className = 'text-button';
      button.addEventListener('click', async () => {
        if (row.pending || (key === 'retry' && !destination)) return;
        row.pending = true; button.disabled = true; row.note.textContent = '';
        try {
          const request = { jobId: id };
          if (['open','reveal'].includes(key) && row.files.options.length>1) request.index=row.files.selectedIndex;
          if (key === 'retry') request.destinationId = destination.id;
          await native.call(command, { request });
        } catch (error) { row.note.textContent = error.message; }
        finally { row.pending = false; button.disabled = false; controls(); }
      });
    }
    row.files = child(actions,'select');
    row.files.setAttribute('aria-label','Saved output');
    row.files.addEventListener('change', () => {
      row.path.textContent = row.files.selectedOptions[0]?.dataset.path || '';
      row.edit.hidden = row.files.selectedOptions[0]?.dataset.video !== 'true';
    });
    row.edit = child(actions, 'button');
    row.edit.type = 'button'; row.edit.textContent = 'Edit Saved Video'; row.edit.className = 'text-button';
    row.edit.addEventListener('click', async () => {
      if (row.edit.hidden || row.edit.disabled) return;
      const index = row.files.selectedIndex;
      const isCurrent = () => row.li.isConnected && row.files.selectedIndex === index;
      openingEditor = true; controls();
      row.note.textContent = '';
      try {
        revealLocalMedia();
        await globalThis.LVOVDLocalWorkspace.openSavedVideo(id, index, isCurrent);
      } catch (error) {
        if (isCurrent()) row.note.textContent = error.message;
      } finally { openingEditor = false; controls(); }
    });
    return row;
  }
  function render(snapshot) {
    if (snapshot.revision <= revision) return;
    revision = snapshot.revision;
    if (snapshot.failures > failuresSeen) {
      failuresSeen = snapshot.failures;
      failureNotice.hidden = false;
    }
    queuePage = snapshot.page;
    queuePageCount = Math.max(1, Math.ceil(snapshot.total / snapshot.pageSize));
    const pageLabel = 'Page ' + (queuePage + 1) + ' of ' + queuePageCount + ' · ' + snapshot.total + ' jobs';
    if (queuePageLabel.textContent !== pageLabel) queuePageLabel.textContent = pageLabel;
    queuePages.hidden = queuePageCount === 1;
    updatePager();
    const seen = new Set();
    for (const [index, job] of snapshot.jobs.entries()) {
      const row = rows.get(job.jobId) || createRow(job.jobId);
      rows.set(job.jobId, row); seen.add(job.jobId);
      if (queueList.children[index] !== row.li) queueList.insertBefore(row.li, queueList.children[index] || null);
      row.title.textContent = job.title;
      row.li.dataset.status = job.status;
      const progress = job.progress;
      const stage = job.status === 'saved' && job.error ? 'Saved with missing extras' : states[job.status] || job.status;
      const details = [stage];
      const percent = job.status === 'saved' ? 100 : job.status === 'downloading' ? progress?.percent : null;
      row.meter.hidden = !['downloading', 'processing', 'saving', 'cancelling', 'saved'].includes(job.status);
      row.meter.setAttribute('aria-label', stage + ' · ' + job.title);
      globalThis.LVOVDProgress(row.fill, percent);
      if (job.status === 'downloading' && progress) {
        if (Number.isFinite(percent)) details.push(Math.floor(percent) + '%');
        if (Number.isFinite(progress.speed)) details.push((progress.speed / 1048576).toFixed(1) + ' MiB/s');
        if (Number.isFinite(progress.eta)) details.push(time(progress.eta) + ' remaining');
      }
      row.status.textContent = details.join(' · ');
      row.path.textContent = [job.savedName || job.filename, job.destination].filter(Boolean).join(' · ');
      row.failure.textContent = typeof job.error === 'string' ? job.error : job.error?.message || '';
      row.cancel.hidden = !['queued', 'downloading', 'processing'].includes(job.status);
      row.cancel.textContent = job.playlistId ? 'Cancel Playlist' : 'Cancel';
      row.retry.hidden = job.status !== 'saveFailed';
      const files = job.savedFiles || [];
      while(row.files.options.length<files.length) {
        const index=row.files.options.length;
        const file=files[index], option=new Option(file.name,String(index));
        option.dataset.path=file.name+' · '+file.folder;
        option.dataset.video=String(file.video === true);
        row.files.add(option);
      }
      if (files.length) row.path.textContent=row.files.selectedOptions[0]?.dataset.path || '';
      row.files.hidden=files.length<2;
      row.edit.hidden = row.files.selectedOptions[0]?.dataset.video !== 'true';
      row.edit.disabled = !ready || openingEditor || intakeBusy;
      row.open.hidden = row.reveal.hidden = job.status !== 'saved' && !files.length;
      row.retry.disabled = !destination || choosing || row.pending;
    }
    for (const [id, row] of rows) if (!seen.has(id)) { row.li.remove(); rows.delete(id); }
    el('download-queue').hidden = !snapshot.total;
    if (snapshot.historyRevision > historyRevision) {
      historyRevision = snapshot.historyRevision;
      if (ready) refreshHistory();
    }
  }
  function updatePager() {
    queuePrevious.disabled = queueBusy || queuePage === 0;
    queueNext.disabled = queueBusy || queuePage + 1 >= queuePageCount;
  }
  try {
    const handshake = await globalThis.LVOVDWorkspaceTransport.ready;
    setDestination(await native.call('download_destination'));
    el('editor-destination').hidden = false;
    let connectionId;
    let queueGeneration = handshake.downloadGeneration;
    function receive(value) {
      if (value.connectionId !== connectionId) return;
      render(value.snapshot);
      native.call('acknowledge_downloads', { request: { connectionId, revision: value.snapshot.revision } })
        .catch(error => {
          if (!queueBusy && value.connectionId === connectionId) {
            queueError.textContent = error.message;
            queueError.hidden = false;
          }
        });
    }
    async function showPage(page) {
      // Replacing a Tauri subscription closes its previous channel.
      const channel = new globalThis.__TAURI__.core.Channel();
      channel.onmessage = receive;
      const initial = await native.call('subscribe_downloads', { request: { generation: ++queueGeneration, page }, channel });
      connectionId = initial.connectionId;
      revision = -1;
      receive(initial);
    }
    async function movePage(page) {
      queueBusy = true;
      queueError.hidden = true;
      updatePager();
      try {
        await showPage(page);
      } catch (error) {
        queueError.textContent = error.message;
        queueError.hidden = false;
      } finally {
        queueBusy = false;
        updatePager();
      }
    }
    await showPage(0);
    queuePrevious.onclick = () => movePage(queuePage - 1);
    queueNext.onclick = () => movePage(queuePage + 1);
    ready = true; controls();
    refreshHistory();
  } catch (error) { message.textContent = error.message; }
})();
