'use strict';
const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../../desktop');
require('../../scripts/desktop.cjs').prepare();

test('single-media options follow the reviewed formats, chapter selection and content mode', async ({ page }) => {
  const html = fs.readFileSync(path.join(root, 'dist/index.html'), 'utf8').replace(/<script[^>]*>[\s\S]*?<\/script>/g, '');
  await page.setContent(html);
  await page.addScriptTag({path:path.join(root,'download-options.js')});
  await page.evaluate(()=>{
    document.querySelector('#download-preview').hidden=false;
    window.optionsForm=LVOVDDownloadOptions(()=>{});
    optionsForm.reset({filename:'Fixture.mp4',profile:'compatible',choices:{
      available:true,av:true,video:true,audio:true,compatibleVideo:true,heights:[720,1080],compatibleHeights:[720],
      videoHeights:[720,1080],compatibleVideoHeights:[720],formats:[
        {id:'v',kind:'video',selectable:true,height:720},{id:'a',kind:'audio',selectable:true},{id:'c',kind:'combined',selectable:true}],
      chapters:[{index:0,title:'First'},{index:1,title:'Second'}],thumbnail:true,manualLanguages:['fr'],autoLanguages:['en'],sponsor:true
    }});
  });
  const field=k=>page.locator('#dl-'+k);
  const read=()=>page.evaluate(()=>optionsForm.read());
  await page.getByRole('radio', {name:'Maximum Quality'}).check();
  await field('height').selectOption('1080');
  expect((await read()).maxHeight).toBe(1080);
  await page.locator('#dl-formats summary').click();
  await field('selection').selectOption('separate');
  expect(await read()).toMatchObject({formatIds:['v','a'],maxHeight:null});
  await page.locator('#dl-times summary').click();
  await field('range').selectOption('chapters');
  await page.getByLabel('2. Second').check();
  await expect(page.locator('#download-filename')).toHaveText('Fixture - Chapter 2.mp4');
  expect(await page.evaluate(() => optionsForm.editorSource())).toEqual({
    content:'av', profile:'maximum', maxHeight:null, formatIds:['v','a']
  });
  await page.locator('#dl-sponsors summary').click();
  await field('sponsor').selectOption('remove');
  await page.getByLabel('Intro',{exact:true}).check();
  expect((await read()).sponsor).toEqual({mode:'remove',categories:['sponsor','intro']});
  await page.getByRole('radio', {name:'Audio Only'}).check();
  await field('audio').selectOption('flac');
  expect(await read()).toMatchObject({audioFormat:'flac',maxHeight:null});
  await page.getByRole('radio', {name:'Extras Only'}).check();
  await field('metadata').check();
  await field('subs').check();
  await field('submode').selectOption('manual');
  await field('langs').fill('fr');
  expect(await read()).toMatchObject({content:'extras',formatIds:[],maxHeight:null,range:{type:'full'},metadata:true,
    subtitles:{mode:'manual',languages:'fr'},sponsor:null});
});

test('Download keeps the latest preview and job revision across navigation', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const html = fs.readFileSync(path.join(root, 'dist/index.html'), 'utf8').replace(/<script[^>]*>[\s\S]*?<\/script>/g, '').replace(/<link[^>]*>/g, '');
  await page.setContent(html);
  await page.addStyleTag({path:path.join(root, 'dist/reference.css')});
  await page.addStyleTag({path:path.join(root, 'styles.css')});
  await page.evaluate(() => {
    const choices = { id: 'first', path: '/first' };
    const job = { jobId: 'job-one', title: 'Synthetic video', filename: 'video.mp4', destination: '/first' };
    const fixture = window.fixture = { requests: [], pending: {}, job };
    window.LVOVDWorkspaceTransport = {
      ready: Promise.resolve({ protocolVersion: 1, downloadGeneration: 0 }),
      setSaveDestination(id) { fixture.editorDestination = id; }
    };
    window.__TAURI__ = { core: { Channel: class {} } };
    window.LVOVDNative = { call: async (name, args) => {
      fixture.requests.push({ name, request: args?.request });
      if (name === 'runtime_health') return Object.fromEntries(['ffmpeg','ffprobe','ytdlp','providerRuntime'].map(key => [key,{ installed:true }]));
      if (name === 'download_destination') return choices;
      if (name === 'list_history') return { records: fixture.cleared ? [] : [
        ...(fixture.completed || []),
        ...(!fixture.deleted ? [{id:'previous', title:'Previously saved', savedAt:1700000000, filenames:['earlier.mp4','legacy.mp4'], accessibleFiles:[0],
          reuse:{url:'https://example.invalid/previous', options:{content:'audio', audioFormat:'flac', metadata:true,
            range:{type:'chapters',indexes:[0]},formatIds:['retired-format']}}}] : [])
      ], hasMore: false };
      if (name === 'delete_history') { fixture.deleted = args.id === 'previous'; return; }
      if (name === 'clear_history') { fixture.cleared = true; return; }
      if (name === 'choose_download_destination') return { id: 'second', path: '/second' };
      if (name === 'subscribe_downloads') {
        fixture.queueChannels ??= new Set();
        if (fixture.queueChannels.has(args.channel)) throw new Error('Tauri closes the previous subscription channel.');
        fixture.queueChannels.add(args.channel);
        const {generation, page} = args.request;
        fixture.connectionId = 'queue-' + generation;
        function envelope(revision, historyRevision, jobs) {
          return { connectionId: fixture.connectionId, snapshot: {
            revision, historyRevision, failures: fixture.failures || 0, page, pageSize: 20, total: jobs.length, jobs: jobs.slice(page * 20, (page + 1) * 20)
          } };
        }
        fixture.deliver = value => args.channel.onmessage(value);
        fixture.publish = (revision, historyRevision, jobs) => fixture.deliver(envelope(revision, historyRevision, jobs));
        fixture.snapshot = (revision, status, progress) => fixture.publish(revision, status === 'saved' ? 1 : 0, [{ ...job, status, progress,
          savedFiles: status === 'saved' ? [{name:'video.mp4', folder:'/first', video:true}, {name:'video.info.json', folder:'/first', video:false}] : []
        }]);
        return fixture.queue ? envelope(10, 1, fixture.queue) : envelope(0, 0, []);
      }
      if (name === 'preview_download') return new Promise(resolve => {
        fixture.pending[args.request.url] = title => resolve({
          previewId: title, canDownload: true, title, profile: 'compatible', filename: 'video.mp4',
          choices: { available: true, av: true, video: true, audio: true, compatibleVideo: true,
            heights: [360], compatibleHeights: [360], videoHeights: [360], compatibleVideoHeights: [360],
            formats: [], chapters: [], manualLanguages: [], autoLanguages: [] }
        });
      });
      if (name === 'start_download') return new Promise(resolve => {
        fixture.finishAdmission = () => { fixture.snapshot(1, 'queued'); resolve(); };
      });
      if (name === 'open_download' || name === 'retry_download_save') return;
      if (name === 'reveal_download' && args.request.history) throw new Error('The saved file was moved, replaced or removed.');
      if (name === 'acknowledge_downloads' || name === 'reveal_download') return;
      throw new Error('Unexpected command ' + name);
    }};
  });
  await page.addScriptTag({ path: path.join(root, 'app.js') });
  await page.addScriptTag({ path: path.join(root, '../public/progress-meter.js') });
  await page.addScriptTag({ path: path.join(root, 'download-options.js') });
  await page.addScriptTag({ path: path.join(root, 'downloads.js') });
  await expect(page.locator('.desktop-header nav button')).toHaveText(['Download & Edit', 'Settings']);
  const history = page.getByRole('region', {name:'Download History'});
  await expect(history.getByText('Previously saved')).toBeVisible();
  await history.locator('summary').click();
  await expect(history.getByText('earlier.mp4')).toBeVisible();
  await expect(history.getByText('Location not recorded')).toBeVisible();
  const savedFile = history.getByRole('group', {name:'earlier.mp4'});
  await savedFile.getByRole('button', {name:'Open File'}).click();
  await savedFile.getByRole('button', {name:'Show in Folder'}).click();
  await expect(history.getByText('The saved file was moved, replaced or removed.')).toBeVisible();
  await history.getByRole('button', {name:'Use Again'}).click();
  await expect(page.locator('#download-url')).toHaveValue('https://example.invalid/previous');
  await page.evaluate(() => fixture.pending['https://example.invalid/previous']('Fresh source'));
  await expect(page.locator('#download-title')).toHaveText('Fresh source');
  await expect(page.locator('#dl-content-audio')).toBeChecked();
  await expect(page.locator('#dl-audio')).toHaveValue('flac');
  await expect(page.locator('#dl-metadata')).toBeChecked();
  await expect(page.locator('#dl-selection')).toHaveValue('automatic');
  await expect(page.locator('#dl-range')).toHaveValue('full');
  await expect(page.locator('#download-message')).toContainText('manual source formats (choose again), chapters (choose again)');
  expect(await page.evaluate(() => fixture.requests.some(r => r.name === 'start_download'))).toBe(false);
  const first = 'https://example.invalid/first', second = 'https://example.invalid/second';
  const preview = page.locator('#download-preview-button');
  await page.locator('#download-url').fill(first); await preview.click();
  await page.locator('#download-url').fill(second); await preview.click();
  await page.evaluate(([a,b]) => { fixture.pending[b]('<img src=x>'); fixture.pending[a]('Stale title'); }, [first, second]);
  await expect(page.locator('#download-title')).toHaveText('<img src=x>');
  await expect(page.locator('#download-title img')).toHaveCount(0);
  await page.locator('#dl-content-video').check();
  await page.locator('#dl-height').selectOption('360');
  await page.locator('#download-start').click();
  await expect(page.locator('#download-start')).toBeDisabled();
  await page.evaluate(() => { document.querySelector('#download-start').click(); fixture.finishAdmission(); });
  await expect(page.locator('.download-job-status')).toHaveText('Queued');
  const meter = page.locator('#download-jobs [role="progressbar"]');
  await expect(meter).toBeHidden();
  await page.evaluate(() => fixture.snapshot(2, 'downloading', {percent: 0}));
  await expect(meter).toHaveAttribute('aria-valuenow', '0');
  await page.evaluate(() => fixture.snapshot(3, 'downloading', {percent: 37, speed: 1572864, eta: 3}));
  await expect(meter).toHaveAttribute('aria-valuenow', '37');
  await expect(page.locator('.download-job-status')).toHaveText('Downloading · 37% · 1.5 MiB/s · 0:03 remaining');
  await page.evaluate(() => fixture.snapshot(4, 'downloading', {percent: null, speed: 2097152}));
  await expect(meter).toBeVisible();
  await expect(meter).not.toHaveAttribute('aria-valuenow', /.+/);
  await expect(page.locator('.download-job-status')).toHaveText('Downloading · 2.0 MiB/s');
  await page.evaluate(() => fixture.snapshot(5, 'processing', {percent: 100}));
  await expect(meter).not.toHaveAttribute('aria-valuenow', /.+/);
  await expect(page.locator('.download-job-status')).toHaveText('Processing');
  await page.locator('#nav-settings').click();
  await expect(history).toBeHidden();
  await page.locator('#settings-choose-folder').click();
  await page.evaluate(() => {
    fixture.completed = [{id:'job-one', title:'Synthetic video', savedAt:1700000100, filenames:['video.mp4','video.info.json'], accessibleFiles:[0,1]}];
    fixture.snapshot(7, 'saved');
    fixture.snapshot(6, 'downloading', {percent: 19});
  });
  await page.locator('#nav-download').click();
  await expect(page.locator('#download-url')).toHaveValue(second);
  await expect(page.locator('#download-preview')).toBeVisible();
  await expect(page.locator('#dl-content-video')).toBeChecked();
  await expect(page.locator('#dl-height')).toHaveValue('360');
  await expect(page.locator('#download-folder')).toHaveText('/second');
  await expect(page.locator('#download-jobs')).toContainText('/first');
  await expect(page.locator('.download-job-status')).toHaveText('Saved');
  await expect(meter).toHaveAttribute('aria-valuenow', '100');
  await expect(page.locator('#editor-folder')).toHaveText('/second');
  expect(await page.evaluate(() => fixture.editorDestination)).toBe('second');
  await expect(history.locator('.history-record-heading strong')).toHaveText(['Synthetic video', 'Previously saved']);
  await expect(history.getByText('earlier.mp4')).toBeVisible();
  await page.locator('#download-jobs').getByRole('button', { name:'Show in Folder' }).click();
  const commands = await page.evaluate(() => fixture.requests.filter(r => ['open_download', 'start_download', 'reveal_download'].includes(r.name)));
  expect(commands).toHaveLength(4);
  expect(commands[0]).toEqual({ name:'open_download', request:{ jobId:'previous', index:0, history:true } });
  expect(commands[1]).toEqual({ name:'reveal_download', request:{ jobId:'previous', index:0, history:true } });
  expect(commands[2]).toMatchObject({ name:'start_download', request:{ previewId:'<img src=x>', destinationId:'first', options:{ content:'video', maxHeight:360 } } });
  expect(commands[3]).toEqual({ name:'reveal_download', request:{ jobId:'job-one', index:0 } });
  await history.getByRole('button', {name:'Delete history for Previously saved'}).click();
  await expect(history.getByText('Previously saved')).toHaveCount(0);
  page.once('dialog', dialog => dialog.accept());
  await history.getByRole('button', {name:'Clear All'}).click();
  await expect(history.getByText('No download history yet.')).toBeVisible();
  const editSaved = page.getByRole('button', {name:'Edit Saved Video'});
  const outputs = page.getByRole('combobox', {name:'Saved output'});
  await outputs.selectOption('1');
  await expect(editSaved).toBeHidden();
  await outputs.selectOption('0');
  await page.evaluate(() => {
    window.LVOVDLocalWorkspace = { openSavedVideo(jobId, index) { fixture.savedEdit = {jobId, index}; } };
  });
  await editSaved.click();
  await expect(page.locator('#desktop-local')).toBeFocused();
  expect(await page.evaluate(() => fixture.savedEdit)).toEqual({jobId:'job-one', index:0});
  await page.locator('#nav-download').click();
  const edit = page.getByRole('button', {name:'Edit Source Video'});
  await page.locator('#dl-content-audio').check();
  await expect(edit).toBeDisabled();
  await page.locator('#dl-content-extras').check();
  await expect(edit).toBeDisabled();
  await page.locator('#dl-content-video').check();
  await page.locator('#dl-height').selectOption('360');
  await page.locator('#dl-times summary').click();
  await page.locator('#dl-range').selectOption('custom');
  await page.locator('#dl-end').fill('');
  await expect(page.locator('#download-start')).toBeDisabled();
  await expect(edit).toBeEnabled();
  await expect(edit).toHaveCSS('background-color', 'rgb(129, 45, 53)');
  await page.evaluate(() => {
    fixture.edits = [];
    window.LVOVDLocalWorkspace = { openDownloadSource(previewId, options) {
      fixture.edits.push({previewId, options});
      return new Promise(resolve => { fixture.finishEdit = resolve; });
    } };
  });
  await edit.click();
  await expect(edit).toBeDisabled();
  await expect(page.locator('#desktop-local')).toBeFocused();
  await page.evaluate(() => { document.getElementById('download-edit-source').click(); fixture.finishEdit(); });
  expect(await page.evaluate(() => fixture.edits)).toEqual([{previewId:'<img src=x>',
    options:{content:'video', profile:'compatible', maxHeight:360, formatIds:[]}}]);

  const clear = page.getByRole('button', {name:'Clear download preview'});
  for (const width of [1280, 960]) {
    await page.setViewportSize({width, height: width === 1280 ? 720 : 640});
    await clear.scrollIntoViewIfNeeded();
    await expect(clear).toBeInViewport();
  }
  await clear.click();
  await expect(page.locator('#download-url')).toHaveValue('');
  await expect(page.locator('#download-url')).toBeFocused();
  await expect(page.locator('#download-preview')).toBeHidden();
  await expect(preview).toBeDisabled();
  await expect(page.locator('#download-message')).toBeEmpty();
  await expect(page.locator('#download-folder')).toHaveText('/second');
  await expect(page.locator('.download-job-status')).toHaveText('Saved');
  await expect(page.locator('#desktop-local')).toBeVisible();
  await expect(history.getByText('No download history yet.')).toBeVisible();

  await page.locator('#download-url').fill(first);
  await preview.click();
  await page.evaluate(url => fixture.pending[url]('New source'), first);
  await expect(page.locator('#download-title')).toHaveText('New source');
  await expect(page.locator('#dl-content-av')).toBeChecked();
  await expect(page.locator('#dl-height')).toHaveValue('');
  await expect(page.locator('#dl-times')).not.toHaveAttribute('open');

  await page.evaluate(() => {
    fixture.queue = Array.from({length:22}, (_, index) => ({
      jobId: 'batch-' + index, title: 'Item ' + (index + 1), filename: 'video.mp4',
      destination: '/first', status: 'queued', savedFiles: []
    }));
    fixture.queue[20].status = 'saved';
    fixture.queue[20].error = 'Missing from this download: captions (fr). Check Extras in Preview.';
    fixture.queue[20].savedFiles = [{name:'video.mp4', folder:'/first', video:true}, {name:'captions.srt', folder:'/first'}];
    fixture.queue[21].status = 'saveFailed';
    fixture.previousQueueConnection = fixture.connectionId;
    fixture.publish(10, 1, fixture.queue);
  });
  const jobs = page.locator('#download-jobs > li');
  const pages = page.getByRole('navigation', {name:'Download queue pages'});
  await expect(jobs).toHaveCount(20);
  await expect(pages).toContainText('Page 1 of 2');
  await pages.getByRole('button', {name:'Next'}).click();
  await expect(pages).toContainText('Page 2 of 2');
  await expect(jobs).toHaveCount(2);
  await expect(jobs.first()).toContainText('Saved with missing extras');
  await expect(jobs.first()).toContainText('captions (fr)');
  await expect(jobs.first().getByRole('button', {name:'Retry Save'})).toHaveCount(0);
  await page.evaluate(() => fixture.deliver({
    connectionId: fixture.previousQueueConnection,
    snapshot: { revision: 11, historyRevision: 1, page: 0, pageSize: 20, total: 22, jobs: fixture.queue.slice(0, 20) }
  }));
  await expect(pages).toContainText('Page 2 of 2');
  await jobs.first().getByRole('combobox', {name:'Saved output'}).selectOption('1');
  await jobs.first().getByRole('button', {name:'Open File'}).click();
  await jobs.first().getByRole('button', {name:'Show in Folder'}).click();
  await jobs.last().getByRole('button', {name:'Retry Save'}).click();
  expect(await page.evaluate(() => fixture.requests.filter(r =>
    ['open_download', 'reveal_download', 'retry_download_save'].includes(r.name)).slice(-3))).toEqual([
    { name:'open_download', request:{ jobId:'batch-20', index:1 } },
    { name:'reveal_download', request:{ jobId:'batch-20', index:1 } },
    { name:'retry_download_save', request:{ jobId:'batch-21', destinationId:'second' } }
  ]);
  await pages.getByRole('button', {name:'Previous'}).click();
  await expect(jobs).toHaveCount(20);
  await expect(pages).toContainText('Page 1 of 2');
  await page.evaluate(() => {
    fixture.cleared = false;
    fixture.completed = [{id:'batch-20', title:'Saved on another page', savedAt:1700000200, filenames:['video.mp4'], accessibleFiles:[0],
      outcomes:[{status:'saved',explanation:fixture.queue[20].error}]}];
    fixture.publish(12, 2, fixture.queue);
  });
  await expect(history.getByText('Saved on another page')).toBeVisible();
  await history.locator('summary').filter({hasText:'Saved with missing extras'}).click();
  await expect(history.getByText(/captions \(fr\)/)).toBeVisible();
  await expect(pages).toContainText('Page 1 of 2');

  await page.evaluate(() => {
    fixture.completed = [
      {id:'failed-item', title:'Failed source', savedAt:1700000300, filenames:[], accessibleFiles:[],
        outcomes:[{status:'failed', explanation:'The source denied access.'}],
        reuse:{url:'https://example.invalid/failed', options:{content:'audio', audioFormat:'flac', metadata:true}} },
      {id:'cancelled-item', title:'Cancelled source', savedAt:1700000300, filenames:[], accessibleFiles:[],
        outcomes:[{status:'cancelled', explanation:'Cancelled before the download started.'}],
        reuse:{url:'https://example.invalid/cancelled', options:{content:'video', profile:'compatible', maxHeight:360}} }
    ];
    fixture.failures = 1;
    fixture.publish(13, 3, fixture.queue);
  });
  await expect(page.getByRole('link', {name:'See Download History for details'})).toBeVisible();
  for (const [kind, detail] of [['Failed','The source denied access.'], ['Cancelled','Cancelled before the download started.']]) {
    const row = page.locator('#desktop-history-list > li').filter({hasText:kind + ' source'});
    await expect(row.locator('summary')).toContainText(kind);
    await row.locator('summary').click();
    await expect(row.getByText(detail)).toBeVisible();
    await expect(row.getByRole('button', {name:'Open File'})).toHaveCount(0);
    await row.getByRole('button', {name:'Use Again'}).click();
    const sourceUrl = 'https://example.invalid/' + kind.toLowerCase();
    await expect(page.locator('#download-url')).toHaveValue(sourceUrl);
    await page.evaluate(url => fixture.pending[url]('Fresh retry preview'), sourceUrl);
    await expect(page.locator('#download-title')).toHaveText('Fresh retry preview');
    if (kind === 'Failed') {
      await expect(page.locator('#dl-audio')).toHaveValue('flac');
      await expect(page.locator('#dl-metadata')).toBeChecked();
    } else {
      await expect(page.locator('#dl-content-video')).toBeChecked();
      await expect(page.locator('#dl-height')).toHaveValue('360');
    }
  }
  expect(await page.evaluate(() => fixture.requests.filter(request => request.name === 'start_download').length)).toBe(1);
});
