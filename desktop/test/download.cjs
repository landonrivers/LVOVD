'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Transform } = require('node:stream');
const { captureLayout, checkDownloadDisclosures } = require('./layout.cjs');

// Serve only this generated fixture. Blocking an acquisition GET after Preview lets
// the native workflow deterministically exercise a disconnected folder and cancellation.
async function startProvider(video, ffmpeg, extraAssets = []) {
  // The extracted-ZIP harness serves a single prepared MP4 without build tools.
  const assets = new Map([['/fixture.mp4',video], ...extraAssets]);
  assets.set('/playlist-first.mp4', video);
  assets.set('/playlist-second.mp4', video);
  assets.set('/playlist-third.mp4', video);
  let playlistItems = ['first', 'second'];
  let dash;
  if (ffmpeg) {
    dash = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'lvovd-dash-'));
    const generated = spawnSync(ffmpeg,['-nostdin','-hide_banner','-loglevel','error','-i',path.resolve(video),'-t','3',
      '-map','0:v:0','-map','0:a:0','-c','copy','-f','dash','fixture.mpd'],{cwd:dash,encoding:'utf8',timeout:30000,windowsHide:true});
    if (generated.status!==0) {
      fs.rmSync(dash,{recursive:true,force:true});
      throw new Error(generated.error?.message || generated.stderr);
    }
    for (const name of fs.readdirSync(dash)) assets.set('/dash/'+name,path.join(dash,name));
  }
  let hold = false, holdMedia = false, gets = 0;
  const mediaReads = new Map();
  const waiting = new Set();
  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/playlist') {
      const origin = 'http://127.0.0.1:' + server.address().port;
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end('<!doctype html><title>Playlist fixture</title>' +
        playlistItems.map(item => '<video src="' + origin + '/playlist-' + item + '.mp4"></video>').join(''));
      return;
    }
    // Read the same observed track counts from a separate packaged-app test
    // process. This fixture listens on loopback and serves generated media only.
    if (request.method === 'GET' && request.url === '/fixture-media-reads.json') {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(Object.fromEntries(mediaReads)));
      return;
    }
    const file = assets.get(request.url);
    if (!file || !['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(404).end(); return;
    }
    const bytes=fs.statSync(file).size;
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range || '');
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(bytes - 1, Number(range[2])) : bytes - 1;
    if (start > end) { response.writeHead(416).end(); return; }
    const type = request.url.endsWith('.mpd') ? 'application/dash+xml' : request.url.endsWith('.m4a') ? 'audio/mp4' : 'video/mp4';
    const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 };
    if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + bytes;
    response.writeHead(range ? 206 : 200, headers);
    if (request.method === 'HEAD') { response.end(); return; }
    gets++;
    const stream = fs.createReadStream(file, { start, end });
    response.once('close', () => stream.destroy());
    stream.on('error', () => response.destroy());
    if (!request.url.endsWith('.mpd')) {
      mediaReads.set(request.url, (mediaReads.get(request.url) || 0) + 1);
      if (holdMedia) {
        const resume = () => stream.pipe(response);
        waiting.add(resume);
        response.once('close', () => waiting.delete(resume));
        return;
      }
    }
    if (!hold) { stream.pipe(response); return; }

    // Let yt-dlp report actual received bytes during its 250ms progress sampling
    // interval, then pause this transfer halfway for progress and cancellation QA.
    let sent = 0;
    const paced = new Transform({ transform(chunk, encoding, next) {
      if (hold && sent >= (end - start + 1) / 2) {
        const resume = () => next(null, chunk);
        waiting.add(resume);
        response.once('close', () => waiting.delete(resume));
      } else {
        sent += chunk.length;
        if (hold) setTimeout(next, 15, null, chunk);
        else next(null, chunk);
      }
    } });
    response.once('close', () => paced.destroy());
    stream.pipe(paced).pipe(response);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/fixture.mp4',
    playlist: 'http://127.0.0.1:' + server.address().port + '/playlist',
    setPlaylistItems(items) { playlistItems = items; },
    dash: dash && 'http://127.0.0.1:' + server.address().port + '/dash/fixture.mpd',
    hold() { hold = true; },
    holdMedia() { holdMedia = true; },
    held() { return waiting.size; },
    gets() { return gets; },
    mediaReads() { return Object.fromEntries(mediaReads); },
    release() { hold = false; holdMedia = false; for (const send of waiting) send(); waiting.clear(); },
    async close() {
      this.release(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
      if (dash) fs.rmSync(dash,{recursive:true,force:true});
    }
  };
}

async function expectDownloadFailure(browser) {
  const jobs = () => browser.execute(() => Array.from(document.querySelectorAll('#download-jobs > li'), row => row.dataset.jobId));
  const before = await jobs();
  const newest = () => browser.execute(() => {
    const summary = document.querySelector('#desktop-history-list > li:first-child summary');
    return summary && { id:summary.id, label:summary.textContent, reason:summary.nextElementSibling.textContent };
  });
  const previous = (await newest())?.id;
  await browser.$('#download-start').click();
  await browser.waitUntil(async () => {
    const latest = await newest();
    return latest && latest.id !== previous && latest.label.startsWith('Failed ·');
  }, { timeout: 90000, timeoutMsg: 'Failed download did not appear in History' });
  assert.deepEqual(await jobs(), before);
  assert.ok(await browser.$('#download-failure-notice').isDisplayed());
  return (await newest()).reason;
}

async function playlistScenario(browser, provider, destination, ffprobe) {
  const wait = (test, timeoutMsg) => browser.waitUntil(test, { timeout: 45000, timeoutMsg });
  await browser.$('#download-url').setValue(provider.playlist);
  await browser.$('#download-preview-button').click();
  await wait(async () => (await browser.$$('#playlist-entries input')).length === 2, 'Playlist items did not appear');
  await browser.$('#playlist-none').click();
  assert.equal(await browser.$('#download-start').isEnabled(), false, 'An empty selection cannot download');
  await browser.$('#playlist-all').click();
  assert.equal(await browser.$('#download-start').getText(), 'Download Selected (2)');
  assert.equal(await browser.$('#dl-times').isDisplayed(), false);
  assert.equal(await browser.$('#dl-formats').isDisplayed(), false);
  await browser.$('#dl-maximum-title').click();
  assert.ok(await browser.execute(() => [...document.getElementById('dl-height').options].some(option => option.value === '360')));
  await browser.execute(() => {
    const height = document.getElementById('dl-height');
    height.value = '360';
    height.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('dl-metadata').click();
  });
  const priorFiles = new Set(fs.readdirSync(destination));
  await browser.$('#download-start').click();
  await wait(async () => (await browser.$$('#download-jobs li[data-status="saved"]')).length === 2, 'Both selected items must be saved');
  const files = fs.readdirSync(destination).filter(file => !priorFiles.has(file) && file.endsWith('.mp4'));
  assert.equal(files.length, 2);
  for (const file of files) {
    const result = spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type,height', '-of', 'json',
      path.join(destination, file)], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    const streams = JSON.parse(result.stdout).streams;
    assert.deepEqual(streams.map(stream => stream.codec_type).sort(), ['audio', 'video']);
    assert.equal(streams.find(stream => stream.codec_type === 'video').height, 360);
  }
  console.log('PASS native playlist selection, resolution and two verified saved videos');

  await wait(() => browser.execute(() => {
    const rows = document.querySelectorAll('#desktop-history-list > li');
    return rows.length === 1 && rows[0].querySelectorAll('details ul > li').length === 4;
  }), 'Both playlist videos and companions must share one History row');
  const before = provider.mediaReads();
  provider.setPlaylistItems(['third', 'second']);
  try {
    await browser.execute(() => {
      const actions = document.querySelectorAll('#desktop-history-list > li button');
      [...actions].find(button => button.textContent === 'Use Again').click();
    });
    await wait(() => browser.execute(() => /1 previously selected item is unavailable/.test(document.getElementById('download-message').textContent)),
      'Use Again must report the missing playlist item');
    const restored = await browser.execute(() => ({
      url: document.getElementById('download-url').value,
      selected: [...document.querySelectorAll('#playlist-entries input')].map(input => input.checked),
      profile: document.getElementById('dl-profile-maximum').checked,
      height: document.getElementById('dl-height').value,
      metadata: document.getElementById('dl-metadata').checked,
      jobs: document.querySelector('#download-jobs').childElementCount
    }));
    assert.deepEqual(restored, {url: provider.playlist, selected: [false, true], profile: true, height: '360', metadata: true, jobs: 2});
    assert.deepEqual(provider.mediaReads(), before, 'Use Again must never fetch media or enqueue a download');
  } finally {
    provider.setPlaylistItems(['first', 'second']);
  }
  console.log('PASS native playlist History grouped both saves and refreshed matching items and choices without downloading');
}

async function playlistIntakeScenario(browser, provider, destination) {
  const wait = (test, timeoutMsg) => browser.waitUntil(test, { timeout: 45000, timeoutMsg });
  const clickImport = async () => {
    const activated = await browser.execute(() => {
      const button = document.getElementById('download-edit-source');
      button.scrollIntoView({block: 'center', behavior: 'instant'});
      const bounds = button.getBoundingClientRect();
      const hit = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      if (button.disabled || !button.contains(hit)) return false;
      button.click();
      return true;
    });
    assert.ok(activated, 'The playlist import button must be enabled and reachable');
  };
  const status = () => browser.execute(() => document.getElementById('native-intake-status').textContent);
  const before = await browser.execute(() => ({
    jobs: document.querySelector('#download-jobs').childElementCount,
    history: document.querySelector('#desktop-history-list').childElementCount
  }));
  const exports = fs.readdirSync(destination);
  await browser.$('#download-url').setValue(provider.playlist);
  await browser.$('#download-preview-button').click();
  await wait(async () => (await browser.$$('#playlist-entries input')).length === 2, 'Playlist items did not appear');
  await wait(() => browser.execute(() => document.getElementById('download-edit-source').textContent === 'Add Selected to Local Media'), 'Playlist action did not update');
  await browser.$('#playlist-none').click();
  await wait(() => browser.execute(() => document.getElementById('download-edit-source').disabled), 'An empty playlist selection must block import');
  await browser.$('#playlist-all').click();
  await browser.$('#dl-maximum-title').click();
  await browser.execute(() => {
    const height = document.getElementById('dl-height');
    height.value = '360';
    height.dispatchEvent(new Event('change', { bubbles: true }));
  });

  const counts = provider.mediaReads();
  provider.holdMedia();
  try {
    await clickImport();
    await wait(async () => {
      const note = await status();
      assert.ok(!note || note.startsWith('Adding playlist videos'), note);
      return provider.held() > 0;
    }, 'The first playlist video did not start transferring');
    await wait(() => browser.execute(() => !document.getElementById('native-intake-cancel').hidden), 'Playlist import needs a reachable cancel action');
    await browser.execute(() => document.getElementById('native-intake-cancel').click());
    await wait(async () => /cancelled/i.test(await status()), 'The playlist did not report cancellation');
    assert.equal(await browser.execute(() => document.getElementById('processing-file-list').length), 0, 'A cancelled transfer must not publish an editable source');
    assert.equal(provider.mediaReads()['/playlist-second.mp4'], counts['/playlist-second.mp4'], 'Cancellation must leave the next item unstarted');
  } finally {
    provider.release();
  }

  await browser.execute(() => document.getElementById('nav-download').click());
  await wait(() => browser.execute(() => !document.getElementById('download-edit-source').disabled), 'A cancelled batch must release intake');
  provider.holdMedia();
  try {
    await clickImport();
    await wait(async () => provider.held() > 0 && (await browser.$$('#processing-file-list option')).length === 2,
      'The active and waiting playlist sources must appear in the Files list');
    const labels = await browser.execute(() => [...document.querySelector('#processing-file-list').options].map(option => option.textContent));
    assert.match(labels[0], /acquiring$/);
    assert.match(labels[1], /waiting$/);
    await browser.execute(() => {
      const files = document.getElementById('processing-file-list');
      files.selectedIndex = 1;
      files.dispatchEvent(new Event('change', { bubbles: true }));
      const confirm = window.confirm;
      window.confirm = () => true;
      try { document.getElementById('workspace-discard').click(); }
      finally { window.confirm = confirm; }
    });
    await wait(async () => /stopped after an importing file was removed/i.test(await status()), 'Removing a waiting file must stop the batch');
    await wait(async () => (await browser.$$('#processing-file-list option')).length === 0, 'Removed pending files must leave the Files list');
    assert.equal(provider.mediaReads()['/playlist-second.mp4'], counts['/playlist-second.mp4'], 'The removed item must never reach the provider');
  } finally {
    provider.release();
  }

  await browser.execute(() => document.getElementById('nav-download').click());
  await wait(() => browser.execute(() => !document.getElementById('download-edit-source').disabled), 'A cancelled batch must release intake');
  await clickImport();
  await wait(async () => (await status()) === 'Added 2 of 2 playlist videos.', 'The two playlist sources did not arrive');
  const after = await browser.execute(() => {
    const { entries, selectedId } = window.LVOVDLocalWorkspace.collectionState();
    return {
      selectedId,
      sources: entries.map(({ workspace }) => ({ id: workspace.id, height: workspace.inspection.video.height })),
      jobs: document.querySelector('#download-jobs').childElementCount,
      history: document.querySelector('#desktop-history-list').childElementCount
    };
  });
  assert.equal(after.sources.length, 2);
  assert.deepEqual(after.sources.map(source => source.height), [360, 360]);
  assert.equal(after.selectedId, after.sources[0].id);
  assert.equal(after.jobs, before.jobs);
  assert.equal(after.history, before.history);
  assert.deepEqual(fs.readdirSync(destination), exports);
  console.log('PASS native playlist intake, cancellation and two editable sources without exports or History entries');
}

async function downloadScenario(browser, provider, destination, ffprobe, evidence, ffmpeg, localExports) {
  const wait = (test, message) => browser.waitUntil(test, { timeout: 60000, timeoutMsg: message });
  async function preview(url=provider.url) {
    await browser.$('#download-url').setValue(url);
    await browser.$('#download-preview-button').click();
    await wait(async () => (await browser.$('#download-preview').isDisplayed()), 'yt-dlp returned no single-media Preview');
  }
  await browser.$('#download-choose-folder').click();
  await wait(async () => (await browser.$('#download-folder').getText()) === destination, 'Native folder selection did not complete');
  await preview(provider.dash);
  for (const [width, height] of [[1280, 720], [960, 640]]) {
    await captureLayout(browser, width, height, path.join(evidence, 'download-preview-' + width + '-' + process.platform + '.png'),
      'desktop-download', ['nav-download', 'nav-settings', 'download-url', 'download-preview-button',
        'download-choose-folder', 'dl-content-av', 'dl-content-extras', 'dl-profile-compatible', 'dl-profile-maximum', 'download-start']);
    // The default, collapsed short-name fixture should show the entire primary action.
    const initial = await browser.execute(() => {
      const pane = document.querySelector('main');
      const button = document.getElementById('download-start').getBoundingClientRect();
      const { top, bottom } = pane.getBoundingClientRect();
      return { scrollTop: pane.scrollTop, above: top - button.top, below: button.bottom - bottom };
    });
    assert.ok(initial.scrollTop === 0 && initial.above <= 1 && initial.below <= 1,
      'Download Video is clipped before scrolling at ' + width + '×' + height + ': ' + JSON.stringify(initial));
    await checkDownloadDisclosures(browser);
  }
  async function moveRadio(from, arrow, to) {
    // The embedded driver clicks and focuses the card face itself. Model keyboard
    // entry separately so the arrow is delivered to the selected radio on every engine.
    const entered = await browser.execute(id => {
      const radio = document.getElementById(id);
      radio.focus();
      return document.activeElement === radio && radio.checked && !radio.disabled;
    }, from);
    assert.ok(entered, 'Could not focus selected radio ' + from);
    await browser.keys(arrow);
    assert.equal(await browser.execute(() => document.activeElement.id), to, arrow + ' must move radio focus');
    assert.equal(await browser.$('#' + to).isSelected(), true, arrow + ' must select the focused radio');
  }
  await browser.$('#dl-maximum-title').click();
  assert.equal(await browser.$('#dl-profile-maximum').isSelected(), true);
  await moveRadio('dl-profile-maximum', 'ArrowLeft', 'dl-profile-compatible');
  assert.equal(await browser.execute(() => document.getElementById('dl-height').selectedOptions[0].text), 'Best compatible resolution');
  await browser.$('label:has(#dl-content-audio)').click();
  assert.equal(await browser.$('#download-start').getText(), 'Download Audio');
  assert.equal(await browser.$('#dl-profile-cards').isDisplayed(), false);
  await moveRadio('dl-content-audio', 'ArrowRight', 'dl-content-extras');
  assert.equal(await browser.$('#download-start').getText(), 'Download Extras');
  await preview();
  assert.equal(await browser.$('#dl-height').isEnabled(), false, 'An unknown source height offers only uncapped Download');
  assert.equal(await browser.$('#dl-height').getValue(), '');
  assert.equal(await browser.$('#dl-sponsors').isDisplayed(), false, 'Generic sources are ineligible for SponsorBlock');
  assert.equal(await browser.$('#dl-thumbnail').isEnabled(), false, 'A source without artwork cannot offer a thumbnail');
  const filename = await browser.$('#download-filename').getText();
  assert.ok(filename && path.basename(filename) === filename, 'Preview exposes the reviewed media filename');
  const collision = path.join(destination, filename);
  fs.writeFileSync(collision, 'prior export', { flag: 'wx' });
  provider.hold();
  await browser.$('#download-start').click();
  await wait(() => provider.held() > 0, 'The queued acquisition never read the fixture');
  assert.equal(await browser.$('#download-preview').isDisplayed(), true, 'Preview remains available during acquisition');
  assert.equal(await browser.$('#download-url').getValue(), provider.url);
  const active = '#download-jobs li[data-status="downloading"] [role="progressbar"]';
  await wait(async () => {
    const percent = Number(await browser.$(active).getAttribute('aria-valuenow'));
    return percent > 0 && percent < 100;
  }, 'The paused fixture should report measured progress during the download');
  for (const [width, height] of [[1280,720], [960,640]]) {
    await browser.setWindowSize(width, height);
    await browser.execute(() => document.getElementById('download-queue').scrollIntoView({block:'center'}));
    await browser.saveScreenshot(path.join(evidence, 'download-active-' + width + '-' + process.platform + '.png'));
  }
  const disconnected = destination + '-disconnected';
  fs.renameSync(destination, disconnected);
  provider.release();
  const failed = '#download-jobs li[data-status="saveFailed"]';
  await wait(async () => browser.$(failed).isDisplayed(), 'An unavailable destination did not retain the prepared result');
  const reads = provider.gets();
  fs.renameSync(disconnected, destination);
  await browser.$(failed + ' [data-action="retry"]').click();
  const saved = '#download-jobs li[data-status="saved"]';
  await wait(async () => browser.$(saved).isDisplayed(), 'Retry Save did not publish the prepared result');
  assert.equal(provider.gets(), reads, 'Retry Save reacquired the source');
  assert.equal(fs.readFileSync(collision, 'utf8'), 'prior export');
  const outputs = fs.readdirSync(destination).filter(name => name !== filename);
  assert.equal(outputs.length, 1, 'Publish one collision-safe saved file');
  const probe = spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'json', path.join(destination, outputs[0])], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  assert.equal(probe.status, 0, probe.error?.message || probe.stderr);
  assert.deepEqual(JSON.parse(probe.stdout).streams.map(s => s.codec_type).sort(), ['audio', 'video']);
  assert.equal(await browser.$(saved + ' [data-action="open"]').isDisplayed(), true);
  assert.equal(await browser.$(saved + ' [data-action="reveal"]').isDisplayed(), true);
  await browser.saveScreenshot(path.join(evidence, 'download-saved-' + process.platform + '.png'));
  const exported = path.join(destination, outputs[0]);
  fs.renameSync(exported, exported + '.moved');
  try {
    await browser.$(saved + ' [data-action="reveal"]').click();
    await wait(async () => /moved|removed/i.test(await browser.$(saved + ' [role="status"]').getText()), 'Moved exports must report that their receipt no longer resolves');
  } finally { fs.renameSync(exported + '.moved', exported); }
  await preview();
  provider.hold();
  await browser.$('#download-start').click();
  await wait(() => provider.held() > 0, 'Cancellation requires an active provider read');
  await browser.$('#download-jobs li[data-status="downloading"] [data-action="cancel"]').click();
  await wait(async () => browser.$('#download-jobs li[data-status="cancelled"]').isDisplayed(), 'The active download did not cancel');
  provider.release();
  assert.equal(fs.readdirSync(destination).length, 2, 'Cancelled work published an extra file');
  await preview();
  await browser.$('#dl-content-extras').click();
  await wait(async()=>await browser.$('#download-start').getText()==='Download Extras','Content selection did not change to Extras Only');
  assert.equal(await browser.execute(()=>document.getElementById('download-start').disabled), true);
  await browser.$('#dl-metadata').click();
  await browser.$('#download-start').click();
  await wait(async () => fs.readdirSync(destination).some(name=>name.endsWith('.info.json')), 'Extras Only did not publish metadata');
  const metadata=fs.readdirSync(destination).find(name=>name.endsWith('.info.json'));
  assert.equal(typeof JSON.parse(fs.readFileSync(path.join(destination,metadata),'utf8')).id,'string');
  assert.equal(fs.readdirSync(destination).length,3,'Extras Only also published media');
  await preview();
  await browser.$('#dl-extras summary').click();
  await browser.$('#dl-metadata').click();
  const names = await finish('saved');
  assert.equal(names.length,2);
  assert.ok(names[0].endsWith('.mp4') && names[1].endsWith('.info.json'));
  for(const name of names) assert.ok(fs.statSync(path.join(destination,name)).size>0);
  async function choose(id, value) {
    if (id === 'dl-content' || id === 'dl-profile') {
      const radio = browser.$('#' + id + '-' + value);
      await radio.click();
      return await radio.isSelected() ? value : null;
    }
    return browser.execute((id,value)=>{
    const select=document.getElementById(id);
    select.value=value; select.dispatchEvent(new Event('change',{bubbles:true}));
    return select.value;
    },id,value);
  }
  const modes = [
    ...Object.entries({source:'aac',m4a:'aac',mp3:'mp3',opus:'opus',flac:'flac',wav:'pcm_s16le'})
      .map(([format,codec])=>({content:'audio',selection:'audio',format,expected:[codec]})),
    {content:'video',selection:'video',expected:['h264']},
    {content:'av',selection:'separate',expected:['aac','h264']},
    {content:'av',selection:'automatic',expected:['aac','h264']}
  ];
  for (const {content,selection,format,expected} of modes) {
    await preview(provider.dash);
    assert.equal(await choose('dl-content',content),content);
    assert.equal(await choose('dl-selection',selection),selection);
    if(format) assert.equal(await choose('dl-audio',format),format);
    if(selection==='automatic') {
      assert.equal(await choose('dl-profile','maximum'),'maximum');
      assert.equal(await choose('dl-height','360'),'360');
    }
    const [name] = await finish('saved');
    const probe=spawnSync(ffprobe,['-v','error','-show_entries','stream=codec_name','-of','json',path.join(destination,name)],{encoding:'utf8',timeout:15000,windowsHide:true});
    assert.equal(probe.status,0,probe.stderr);
    assert.deepEqual(JSON.parse(probe.stdout).streams.map(stream=>stream.codec_name).sort(),expected);
  }
  async function finish(status) {
    // This scenario queues one job at a time, following the tail page.
    // The visible count stays at 20 when the next job starts a new page.
    const before = await browser.execute(() =>
      Array.from(document.querySelectorAll('#download-jobs > li'), row => row.dataset.jobId));
    await browser.$('#download-start').click();
    let id;
    await wait(async () => {
      id = await browser.execute(previous => {
        const added = [...document.querySelectorAll('#download-jobs > li')].find(row => !previous.includes(row.dataset.jobId));
        if (added) return added.dataset.jobId;
        const next = document.getElementById('download-queue-next');
        if (!next.disabled) next.click();
        return null;
      }, before);
      return Boolean(id);
    }, 'New download did not appear on the queue page');
    const selector = '#download-jobs li[data-job-id="' + id + '"]';
    const row = () => browser.$(selector);
    await wait(async () => ['saved', 'saveFailed', 'cancelled'].includes(await row().getAttribute('data-status')),
      'New download did not reach a terminal state');
    assert.equal(await row().getAttribute('data-status'), status, await row().getText());
    return browser.execute(selector => Array.from(document.querySelectorAll(selector + ' select option'), o => o.textContent), selector);
  }
  const advanced = require('./chapter-caption-fixture.cjs');
  const fixture = await advanced.start(ffmpeg);
  try {
    async function selectChapters(url) {
      await preview(url);
      await browser.$('#dl-times summary').click();
      await choose('dl-range','chapters');
      await browser.$('#dl-chapters input[value="2"]').click();
      await browser.$('#dl-chapters input[value="0"]').click();
    }
    await selectChapters(fixture.chapters);
    const files = await finish('saved');
    advanced.verifyChapters(files.map(name=>path.join(destination,name)),ffmpeg,ffprobe);
    const prior = fs.readdirSync(destination).sort();
    await selectChapters(fixture.changing);
    fixture.change();
    assert.match(await expectDownloadFailure(browser), /chapter.*preview/i);
    assert.deepEqual(fs.readdirSync(destination).sort(),prior);
    await preview(fixture.captions);
    await choose('dl-content','extras');
    await browser.$('#dl-subs').click();
    await choose('dl-submode','manual');
    await browser.$('#dl-langs').setValue('en,fr');
    const tracks=await finish('saved');
    advanced.verifyCaptions(tracks.map(name=>path.join(destination,name)));
    const beforeMissing=fs.readdirSync(destination).sort();
    await preview(fixture.captions);
    await choose('dl-content','extras');
    await browser.$('#dl-subs').click();
    await browser.$('#dl-langs').setValue('zz');
    await expectDownloadFailure(browser);
    assert.deepEqual(fs.readdirSync(destination).sort(),beforeMissing);
    await browser.$('#dl-metadata').click();
    const partial = await finish('saved');
    assert.equal(partial.length, 1);
    assert.ok(partial[0].endsWith('.info.json'));
    assert.ok(JSON.parse(fs.readFileSync(path.join(destination, partial[0]), 'utf8')).id);
    await wait(() => browser.execute(() => {
      const summary = document.querySelector('#desktop-history-list > li:first-child summary');
      return summary?.textContent.startsWith('Saved with missing extras') &&
        summary.nextElementSibling.textContent.includes('captions (zz)') &&
        document.querySelector('#download-jobs > li:last-child').textContent.includes('captions (zz)');
    }), 'Partial extras should retain JSON and explain the missing caption in the queue and History');
  } finally { await fixture.close(); }
  const profiles = require('./profile-fixture.cjs');
  const competition = await profiles.start(ffmpeg);
  try {
    for (const scenario of competition.cases) {
      await preview(scenario.url);
      const modernOnly = scenario.source === 'modern';
      assert.equal(await browser.$('#dl-profile-' + (modernOnly ? 'maximum' : 'compatible')).isSelected(), true);
      assert.equal(await browser.$('#dl-profile-compatible').isEnabled(), !modernOnly);
      assert.equal(await choose('dl-profile', scenario.profile), scenario.profile);
      if (scenario.cap) assert.equal(await choose('dl-height', String(scenario.cap)), String(scenario.cap));
      const names = await finish('saved');
      assert.equal(names.length, 1);
      profiles.verify(ffprobe, path.join(destination, names[0]), scenario);
      console.log('PASS native profile:', scenario.source, scenario.profile, scenario.cap || 'uncapped', scenario.video, scenario.audio);
    }
    await preview(competition.resolutions);
    const height = browser.$('#dl-height');
    async function checkHeights(best, heights) {
      const options = await browser.execute(() => Array.from(document.querySelector('#dl-height').options,
        o => [o.value, o.textContent]));
      assert.deepEqual(options, [['', best], ...heights.map(h => [String(h), 'Up to ' + h + 'p'])]);
    }
    const compatible = [8640,4320,2160,1440,540,480,360,240,144];
    const maximum = [8640,4320,2160,1440,1080,720,540,480,360,240,144];
    await checkHeights('Best compatible resolution', compatible);
    assert.equal(await height.getValue(), '');
    await choose('dl-profile', 'maximum');
    await checkHeights('Best available resolution', maximum);
    await choose('dl-height', '1080');
    await choose('dl-content', 'video');
    await checkHeights('Best available resolution', maximum.filter(h => h !== 1080));
    assert.equal(await height.getValue(), '', 'The combined-only 1080p cap must reset in Video Only');
    await choose('dl-height', '720');
    await choose('dl-profile', 'compatible');
    await checkHeights('Best compatible resolution', compatible);
    assert.equal(await height.getValue(), '', 'The VP9-only 720p cap must reset in Compatible MP4');
    for (const content of ['audio', 'extras']) {
      await preview(competition.resolutions);
      assert.equal(await choose('dl-height', '144'), '144');
      await choose('dl-content', content);
      assert.equal(await height.isDisplayed(), false);
      assert.equal(await height.isEnabled(), false);
      if (content === 'audio') await choose('dl-audio', 'source');
      else await browser.$('#dl-metadata').click();
      const before = new Set(fs.readdirSync(destination));
      const [savedName] = await finish('saved');
      assert.deepEqual(fs.readdirSync(destination).filter(name => !before.has(name)), [savedName]);
      const file = path.join(destination, savedName);
      if (content === 'audio') profiles.verifySourceAudio(ffprobe, file);
      else {
        assert.ok(savedName.endsWith('.info.json'));
        assert.equal(typeof JSON.parse(fs.readFileSync(file, 'utf8')).id, 'string');
        const count = (await browser.$$('#download-jobs li')).length;
        await wait(() => browser.execute(name =>
          document.querySelector('#desktop-history-list > li')?.textContent.includes(name), savedName),
          'Latest saved output was missing from History');
        await browser.$('#desktop-history-list > li:first-child').$('button=Use Again').click();
        await wait(() => browser.execute(() => document.getElementById('download-message').textContent.startsWith('Previous settings restored')),
          'Use Again did not refresh Preview');
        assert.equal(await browser.$('#dl-content-extras').isSelected(), true);
        assert.equal(await browser.$('#dl-metadata').isSelected(), true);
        assert.equal((await browser.$$('#download-jobs li')).length, count);
      }
    }
    console.log('PASS native resolution menus from 144p to 8640p, capped video to source audio and metadata-only saves');
    await require('./edit-source.cjs').verifyHandoff(browser, competition, preview, choose, ffprobe, destination, localExports);
  } finally { await competition.close(); }
}

module.exports = { downloadScenario, expectDownloadFailure, playlistScenario, playlistIntakeScenario, startProvider };
