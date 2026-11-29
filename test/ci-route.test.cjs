'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { route } = require('../scripts/ci-route.cjs');

const staging = 'staging/v3-desktop';
const ready = { event: 'pull_request', base: staging };
const push = { event: 'push', ref: 'refs/heads/' + staging };
const manual = { ...push, event: 'workflow_dispatch' };
const media = 'distribution/media-tools/vcpkg.json';

for (const [scenario, event, files, expected] of [
  ['documentation', ready, ['README.md'], []],
  ['desktop interface', ready, ['desktop/index.html'], ['ui']],
  ['shared editor', ready, ['public/local-workspace.js'], ['ui', 'js']],
  ['Rust core', ready, ['crates/lvovd-core/src/downloads.rs'], ['rust']],
  ['draft packaging change', { ...ready, draft: true }, ['src-tauri/src/evergreen.rs'], []],
  ['packaging or packaged smoke fixture', ready, ['scripts/windows-provider-fixture.cjs'], ['package']],
  ['Windows prerequisite bootstrap', ready, ['src-tauri/src/evergreen.rs'], ['rust', 'package']],
  ['mixed UI and packaging', ready, ['desktop/app.js', 'distribution/provider-tools.json'], ['ui', 'package']],
  ['ordinary staging push', push, ['desktop/index.html', 'distribution/provider-tools.json'], []],
  ['media recipe reaches staging', push, [media], ['seed']],
  ['recipe PR consumes the cache', ready, [media], ['package']],
  ['requested staging ZIP', { ...manual, inputs: { windows_zip: 'true' } }, [], ['package']],
  ['requested staging cache refresh', { ...manual, inputs: { seed_media: 'true' } }, [], ['seed']],
  ['manual run without options', { ...manual, inputs: { windows_zip: 'false' } }, [], []],
  ['other branch cannot seed', { ...manual, ref: 'refs/heads/topic', inputs: { seed_media: 'true' } }, [media], []],
  ['promotion always packages', { event: 'pull_request', base: 'master' }, [], ['package']],
]) {
  test(scenario, () => {
    const checks = route({ ...event, files });
    assert.deepEqual(Object.keys(checks).filter(key => checks[key]), expected);
  });
}
