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
  ['recipe PR consumes the cache', ready, [media], ['package']],
  ['requested staging ZIP', { ...manual, inputs: { windows_zip: 'true' } }, [], ['package']],
  ['manual run without options', { ...manual, inputs: { windows_zip: 'false' } }, [], []],
  ['other branch cannot seed', { ...manual, ref: 'refs/heads/topic', inputs: { seed_media: 'true' } }, [media], []],
  ['promotion always packages', { event: 'pull_request', base: 'master' }, [], ['package']],
]) {
  test(scenario, () => {
    const { seed, ...checks } = route({ ...event, files });
    assert.deepEqual(seed, []);
    assert.deepEqual(Object.keys(checks).filter(key => checks[key]), expected);
  });
}

test('only accepted media changes and trusted dispatches populate shared caches', () => {
  const all = ['windows-latest', 'macos-15', 'macos-15-intel'];
  const windows = { seed_windows: 'true' };
  const both = { ...windows, seed_media: 'true' };
  const refresh = inputs => route({ ...manual, files: [], inputs });
  assert.deepEqual(route({ ...push, files: [media] }).seed, all);
  assert.deepEqual(refresh({ seed_media: 'true' }).seed, all);
  assert.deepEqual(refresh(both).seed, all);
  assert.deepEqual(refresh(windows).seed, ['windows-latest']);
  assert.equal(refresh(windows).package, false);
  assert.deepEqual(refresh({ seed_windows: 'false' }).seed, []);
  assert.deepEqual(route({ ...manual, ref: 'refs/heads/topic', inputs: both, files: [] }).seed, []);
  assert.deepEqual(route({ ...ready, inputs: both, files: [media] }).seed, []);
});

test('a manually requested ZIP handles the Windows refresh exactly once', () => {
  for (const seed_media of ['true', 'false']) {
    const inputs = { seed_media, seed_windows: 'true', windows_zip: 'true' };
    const checks = route({ ...manual, files: [], inputs });
    assert.equal(checks.package, true);
    assert.deepEqual(checks.seed, seed_media === 'true' ? ['macos-15', 'macos-15-intel'] : []);
  }
});
