const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SnapshotStore, LOCAL_LOCATION } = require('../out-test/core.js');

const quiet = { info() {}, warn() {}, error() {} };
const MIN = 60_000;

function setup(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-snap-test-'));
  const store = new SnapshotStore(path.join(dir, 'repo.git'), { intervalMs: 10 * MIN, keep: 50, log: quiet, ...opts });
  const src = (name, text) => {
    const f = path.join(dir, `src-${name.replace(/\W/g, '_')}-${Math.random().toString(36).slice(2)}`);
    fs.writeFileSync(f, text);
    return f;
  };
  return { dir, store, src };
}

test('a snapshot holds the earlier copy and is named like location-timestamp', async () => {
  const { store, src } = setup();
  await store.record('Pynq', new Map([['a/b.txt', src('b', 'old b')]]), ['new.txt'], Date.UTC(2026, 11, 9, 10, 0, 0));
  const list = await store.list('Pynq');
  assert.equal(list.length, 1);
  assert.match(list[0].branch, /^tether\/Pynq-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d$/);
  assert.equal(list[0].location, 'Pynq');
  assert.deepEqual(await store.files(list[0].branch), ['a/b.txt']);
  assert.equal((await store.read(list[0].branch, 'a/b.txt')).data.toString(), 'old b');
  assert.equal(await store.read(list[0].branch, 'missing.txt'), undefined);
});

test('syncs inside the interval share a snapshot and the earliest copy wins', async () => {
  const { store, src } = setup();
  const t = Date.UTC(2026, 11, 9, 10, 0, 0);
  await store.record(LOCAL_LOCATION, new Map([['f.txt', src('f1', 'v1')]]), [], t);
  await store.record(LOCAL_LOCATION, new Map([['f.txt', src('f2', 'v2')], ['g.txt', src('g', 'g1')]]), [], t + 2 * MIN);
  const list = await store.list(LOCAL_LOCATION);
  assert.equal(list.length, 1);
  assert.equal((await store.read(list[0].branch, 'f.txt')).data.toString(), 'v1');
  assert.equal((await store.read(list[0].branch, 'g.txt')).data.toString(), 'g1');
});

test('a sync after the interval opens a new snapshot; locations stay apart', async () => {
  const { store, src } = setup();
  const t = Date.UTC(2026, 11, 9, 10, 0, 0);
  await store.record('A', new Map([['f', src('f', '1')]]), [], t);
  await store.record('A', new Map([['f', src('f', '2')]]), [], t + 11 * MIN);
  await store.record('B', new Map([['f', src('f', '3')]]), [], t);
  assert.equal((await store.list('A')).length, 2);
  assert.equal((await store.list('B')).length, 1);
  assert.deepEqual((await store.locations()).sort(), ['A', 'B']);
});

test('plan replays snapshots from the chosen one: earliest event per path wins', async () => {
  const { store, src } = setup();
  const t = Date.UTC(2026, 11, 9, 10, 0, 0);
  // t0: f.txt overwritten (was v0), n.txt created
  await store.record('A', new Map([['f.txt', src('f', 'v0')]]), ['n.txt'], t);
  // t1: f.txt overwritten again (was v1), n.txt overwritten (was created at t0), d.txt deleted (was d)
  await store.record('A', new Map([['f.txt', src('f', 'v1')], ['n.txt', src('n', 'n1')], ['d.txt', src('d', 'd')]]), [], t + 20 * MIN);
  const [newest, oldest] = await store.list('A');
  const fromOldest = await store.plan('A', oldest.branch);
  assert.equal([...fromOldest.restore.keys()].sort().join(), 'd.txt,f.txt');
  assert.equal(fromOldest.restore.get('f.txt'), oldest.branch); // v0, not v1
  assert.deepEqual(fromOldest.remove, ['n.txt']); // did not exist at t0
  const fromNewest = await store.plan('A', newest.branch);
  assert.equal([...fromNewest.restore.keys()].sort().join(), 'd.txt,f.txt,n.txt');
  assert.deepEqual(fromNewest.remove, []);
});

test('diff lists added, deleted and modified paths between two snapshots', async () => {
  const { store, src } = setup();
  const t = Date.UTC(2026, 11, 9, 10, 0, 0);
  await store.record('A', new Map([['same', src('s', '1')], ['mod', src('m', '1')], ['gone', src('g', '1')]]), [], t);
  await store.record('B', new Map([['same', src('s', '1')], ['mod', src('m', '2')], ['new', src('n', '1')]]), [], t + MIN);
  const [a] = await store.list('A');
  const [b] = await store.list('B');
  const got = (await store.diff(a.branch, b.branch)).map((d) => `${d.status}:${d.path}`).sort();
  assert.deepEqual(got, ['added:new', 'deleted:gone', 'modified:mod']);
});

test('only the newest `keep` snapshots of a location are kept', async () => {
  const { store, src } = setup({ keep: 2 });
  const t = Date.UTC(2026, 11, 9, 10, 0, 0);
  for (let i = 0; i < 4; i++) await store.record('A', new Map([['f', src('f', String(i))]]), [], t + i * 20 * MIN);
  await store.record('B', new Map([['f', src('f', 'b')]]), [], t);
  assert.equal((await store.list('A')).length, 2);
  assert.equal((await store.list('B')).length, 1);
});

test('nothing is recorded for an empty change set', async () => {
  const { store } = setup();
  await store.record('A', new Map(), [], Date.UTC(2026, 11, 9, 10, 0, 0));
  assert.equal((await store.list()).length, 0);
});

test('paths with spaces and non-ASCII characters round-trip', async () => {
  const { store, src } = setup();
  await store.record('A', new Map([['dir with space/é ü.txt', src('u', 'ünï')]]), [], Date.UTC(2026, 11, 9, 10, 0, 0));
  const [s] = await store.list('A');
  assert.deepEqual(await store.files(s.branch), ['dir with space/é ü.txt']);
  assert.equal((await store.read(s.branch, 'dir with space/é ü.txt')).data.toString(), 'ünï');
});
