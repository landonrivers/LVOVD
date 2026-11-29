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
        fixture.snapshot = (revision, status, progress) => args.channel.onmessage({ connectionId: 'new', snapshot: { revision, jobs: [{ ...job, status, progress,
          savedFiles: status === 'saved' ? [{name:'video.mp4', folder:'/first', video:true}, {name:'video.info.json', folder:'/first', video:false}] : []
        }] } });
        return { connectionId: 'new', snapshot: { revision: 0, jobs: [] } };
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
        fixture.finishAdmission = () => resolve({ revision: 1, jobs: [{ ...job, status: 'queued' }] });
      });
      if (name === 'open_download' && args.request.history) return;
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
  await expect(history.getByText('No completed downloads yet.')).toBeVisible();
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
});
