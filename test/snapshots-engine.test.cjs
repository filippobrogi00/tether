// The sync engine keeps the earlier copy of every file it overwrites or deletes,
// and rollback puts files back. Uses a fake connection backed by a local folder,
// so no SSH server is needed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../out-test/core.js');

const log = { info() {}, warn: (m) => console.log('   warn:', m), error() {} };

/** Just enough of Connection, with the "server" being a folder on this machine. */
function fakeConnection() {
  const sec = (ms) => Math.floor(ms / 1000);
  const st = (p) => {
    try {
      const s = fs.statSync(p);
      return { size: s.size, mtime: sec(s.mtimeMs), mode: s.mode & 0o7777, isDir: s.isDirectory(), isFile: s.isFile() };
    } catch {
      return undefined;
    }
  };
  return {
    caps: { find: false, hashCmd: null },
    closed: false,
    host: { user: 'u', hostName: 'fake', port: 22 },
    resolvePath: (p) => p,
    exec: async () => ({ code: 1, stdout: Buffer.alloc(0), stderr: '' }),
    noteDir() {},
    stat: async (p) => st(p),
    readdir: async (p) => fs.readdirSync(p).map((name) => ({ name, ...st(path.join(p, name)) })),
    mkdirp: async (d) => void fs.mkdirSync(d, { recursive: true }),
    put: async (from, to) => void fs.copyFileSync(from, to),
    get: async (from, to) => void fs.copyFileSync(from, to),
    chmod: async (p, m) => void fs.chmodSync(p, m),
    rename: async (a, b) => void fs.renameSync(a, b),
    unlink: async (p) => void fs.rmSync(p, { force: true }),
    rmdirIfEmpty: async (d) => {
      try {
        fs.rmdirSync(d);
        return true;
      } catch {
        return false;
      }
    },
  };
}

function setup() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-snap-engine-'));
  const LOCAL = path.join(work, 'local');
  const REMOTE = path.join(work, 'remote');
  fs.mkdirSync(LOCAL);
  fs.mkdirSync(REMOTE);
  const snapshots = new core.SnapshotStore(path.join(work, 'snap.git'), { intervalMs: 0, keep: 50, log });
  const engine = new core.SyncEngine(fakeConnection(), {
    localRoot: LOCAL,
    remoteRoot: REMOTE,
    manifestFile: path.join(work, 'manifest.json'),
    loadIgnore: () => core.IgnoreRules.load(LOCAL, [], false),
    maxFileSize: 0,
    concurrency: 2,
    conflictPolicy: 'ask',
    confirmDeletesOver: Number.MAX_SAFE_INTEGER,
    compressTransfers: false,
    log,
    sshTarget: 'box',
    snapshots,
  });
  const w = (root, rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  const r = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  // Remote mtimes have 1 s resolution: make "edited later" visible.
  const tick = () => new Promise((res) => setTimeout(res, 1100));
  return { LOCAL, REMOTE, snapshots, engine, w, r, tick };
}

test('deleting locally deletes on the server without asking and the server copy is kept', async () => {
  const { LOCAL, REMOTE, snapshots, engine, w, r, tick } = setup();
  await engine.init();
  w(LOCAL, 'keep.txt', 'k');
  w(LOCAL, 'doomed.txt', 'precious');
  await engine.reconcile();
  assert.equal(r(REMOTE, 'doomed.txt'), 'precious');
  await tick();

  fs.rmSync(path.join(LOCAL, 'doomed.txt'));
  const res = await engine.reconcile();
  assert.equal(res.deletedRemote, 1);
  assert.equal(res.deletesDeclined, undefined);
  assert.equal(fs.existsSync(path.join(REMOTE, 'doomed.txt')), false);

  const [snap] = await snapshots.list('box');
  assert.ok(snap, 'a snapshot of the server exists');
  assert.deepEqual(await snapshots.files(snap.branch), ['doomed.txt']);
  assert.equal((await snapshots.read(snap.branch, 'doomed.txt')).data.toString(), 'precious');
});

test('overwriting on both sides backs up each side and rollbackRemote restores the server', async () => {
  const { LOCAL, REMOTE, snapshots, engine, w, r, tick } = setup();
  await engine.init();
  w(LOCAL, 'a.txt', 'v1');
  await engine.reconcile();
  await tick();

  w(LOCAL, 'a.txt', 'v2 local edit'); // upload overwrites the server's v1
  w(LOCAL, 'new.txt', 'created later');
  await engine.reconcile();
  assert.equal(r(REMOTE, 'a.txt'), 'v2 local edit');

  const [snap] = await snapshots.list('box');
  assert.equal((await snapshots.read(snap.branch, 'a.txt')).data.toString(), 'v1');

  const plan = await snapshots.plan('box', snap.branch);
  assert.deepEqual([...plan.restore.keys()], ['a.txt']);
  assert.deepEqual(plan.remove, ['new.txt']);
  const res = await engine.rollbackRemote(snapshots, plan);
  assert.deepEqual([res.restored, res.removed, res.errors], [1, 1, []]);
  assert.equal(r(REMOTE, 'a.txt'), 'v1');
  assert.equal(fs.existsSync(path.join(REMOTE, 'new.txt')), false);
  // The rollback itself was backed up.
  assert.ok((await snapshots.list('box')).length >= 1);
});

test('a download that replaces a local file backs up the local copy under Local', async () => {
  const { LOCAL, REMOTE, snapshots, engine, w, tick } = setup();
  await engine.init();
  w(LOCAL, 'cfg.txt', 'local v1');
  await engine.reconcile();
  await tick();

  w(REMOTE, 'cfg.txt', 'remote edit!'); // different size so the change is seen
  await engine.reconcile();
  assert.equal(fs.readFileSync(path.join(LOCAL, 'cfg.txt'), 'utf8'), 'remote edit!');
  const [snap] = await snapshots.list(core.LOCAL_LOCATION);
  assert.equal((await snapshots.read(snap.branch, 'cfg.txt')).data.toString(), 'local v1');
});

test('the first sync does not list every new file', async () => {
  const { LOCAL, snapshots, engine, w } = setup();
  await engine.init();
  for (let i = 0; i < 5; i++) w(LOCAL, `f${i}.txt`, 'x');
  await engine.reconcile();
  assert.equal((await snapshots.list()).length, 0);
});

test('measure totals the files on each side and sees a difference before it syncs', async () => {
  const { LOCAL, engine, w } = setup();
  await engine.init();
  w(LOCAL, 'a.txt', '12345');
  w(LOCAL, 'dir/b.txt', '1234567890');
  await engine.reconcile();
  const same = await engine.measure();
  assert.deepEqual([same.local, same.remote], [{ files: 2, bytes: 15 }, { files: 2, bytes: 15 }]);

  w(LOCAL, 'c.txt', '123'); // not synced yet
  const apart = await engine.measure();
  assert.deepEqual([apart.local, apart.remote], [{ files: 3, bytes: 18 }, { files: 2, bytes: 15 }]);
  assert.equal(apart.skippedLarge, 0);
});
