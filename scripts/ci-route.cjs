'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const staging = 'staging/v3-desktop';
const mediaRecipe = [
  'distribution/media-tools/', 'scripts/desktop-media-tools.ps1', '.github/actions/media-tools/',
];
const packageInputs = [
  ...mediaRecipe, 'distribution/', '.cargo/', 'src-tauri/icons/', 'src-tauri/tauri.conf.json',
  'src-tauri/build.rs', 'src-tauri/src/main.rs', 'src-tauri/src/evergreen.rs',
  'crates/lvovd-core/src/tools.rs', '.github/actions/windows-zip/',
  '.github/workflows/request-zip.yml', 'scripts/package-windows.ps1', 'scripts/test-windows-portable.ps1',
  'scripts/desktop-inventory.cjs', 'scripts/desktop-provider-tools.ps1', 'scripts/desktop.cjs',
];
const matchesInput = (file, inputs) => inputs.some(input => input.endsWith('/') ? file.startsWith(input) : file === input);

function route({ event, ref, base, draft, inputs = {}, files }) {
  const ready = event === 'pull_request' && base === staging && !draft;
  const promotion = event === 'pull_request' && base === 'master';
  const trusted = ref === 'refs/heads/' + staging;
  const manual = trusted && event === 'workflow_dispatch';
  const stagingZip = manual && inputs.windows_zip === 'true';
  const allMedia = (trusted && event === 'push' && files.some(file => matchesInput(file, mediaRecipe))) ||
    (manual && inputs.seed_media === 'true');
  // A trusted ZIP already populates the Windows cache. Never build it twice.
  const seed = [];
  if (!stagingZip && (allMedia || (manual && inputs.seed_windows === 'true'))) seed.push('windows-latest');
  if (allMedia) seed.push('macos-15', 'macos-15-intel');
  const packageChanged = files.some(file => matchesInput(file, packageInputs) ||
    /^(scripts\/windows-(portable|provider)-|desktop\/test\/packaged-)/.test(file));

  return {
    ui: ready && files.some(file => /^(desktop\/(?!test\/)|public\/|scripts\/desktop\.cjs$|test\/browser\/desktop-|playwright\.config\.js$)/.test(file)),
    rust: ready && files.some(file => /^(crates\/|src-tauri\/|Cargo\.(toml|lock)$|rust-toolchain\.toml$)/.test(file)),
    js: ready && files.some(file => /^(public\/|[^/]+\.(js|cjs)$|test\/[^/]+\.test\.js$|package(-lock)?\.json$)/.test(file)),
    package: promotion || (ready && packageChanged) || stagingZip,
    seed,
  };
}

function main() {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const pr = event.pull_request;
  const base = pr?.base.sha || event.before || '';
  const head = pr?.head.sha || process.env.GITHUB_SHA;
  const comparable = /^[a-f\d]{40}$/.test(base) && !/^0+$/.test(base);
  const files = comparable
    ? execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', base + (pr ? '...' : '..') + head],
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).split('\0').filter(Boolean)
    : [];
  const checks = route({
    event: process.env.GITHUB_EVENT_NAME, ref: process.env.GITHUB_REF,
    base: pr?.base.ref, draft: pr?.draft, inputs: event.inputs, files,
  });
  const outputs = { ...checks, seed: JSON.stringify(checks.seed), base: comparable ? base : '' };
  fs.appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(''));
  const selected = Object.keys(checks).filter(key => key !== 'seed' && checks[key]);
  if (checks.seed.length) selected.push('seed (' + checks.seed.join(', ') + ')');
  const summary = 'Additional checks: ' + (selected.join(', ') || 'none') + '\n';
  console.log(summary.trimEnd());
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}

if (require.main === module) main();
module.exports = { route };
