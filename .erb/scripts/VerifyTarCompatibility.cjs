/* Run with Node, separately from the renderer's Jest/jsdom tests. */
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { once } = require('node:events');

const root = path.resolve(__dirname, '../..');
const rootRequire = createRequire(path.join(root, 'package.json'));
const tar = rootRequire('tar');
const hash = data => createHash('sha256').update(data).digest('hex');

async function main() {
  assert.equal(rootRequire('tar/package.json').version, '8.0.0');
  const srcRequire = createRequire(path.join(root, 'src/package.json'));
  assert.equal(srcRequire('tar/package.json').version, '8.0.0');
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'soundboard-tar-'));
  let server;
  try {
    const fixture = path.join(work, 'fixture');
    const headers = path.join(fixture, 'node-v24.22.3/include/node');
    await fs.mkdir(headers, { recursive: true });
    await fs.writeFile(path.join(headers, 'node.h'), '/* fixture header */\n');
    await fs.writeFile(path.join(headers, 'common.gypi'), '{}\n');
    await fs.writeFile(path.join(headers, 'ignore.txt'), 'not a header\n');
    const archive = path.join(work, 'headers.tar.gz');
    // Same create({ file, cwd, portable, prefix }, files) API used by app-builder-lib.
    await tar.create({ file: archive, cwd: fixture, gzip: true, portable: true }, ['node-v24.22.3']);
    const bytes = await fs.readFile(archive);
    const lib = Buffer.from('fixture node.lib');
    let corrupt = false;
    server = http.createServer((req, res) => {
      if (req.url.endsWith('-headers.tar.gz')) res.end(bytes);
      else if (req.url.endsWith('/node.lib')) res.end(lib);
      else if (req.url.endsWith('/SHASUMS256.txt')) {
        res.end(`${corrupt ? '0'.repeat(64) : hash(bytes)}  node-v24.22.3-headers.tar.gz\n${hash(lib)}  win-x64/node.lib\n`);
      } else { res.statusCode = 404; res.end(); }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const dist = `http://127.0.0.1:${server.address().port}`;
    const rebuildRequire = createRequire(rootRequire.resolve('@electron/rebuild'));
    const consumers = [
      ['root node-gyp', rootRequire],
      ['electron-rebuild node-gyp', rebuildRequire],
      ['runtime node-gyp', srcRequire],
    ];
    for (const [label, resolver] of consumers) {
      const pkgPath = resolver.resolve('node-gyp/package.json');
      const pkg = resolver('node-gyp/package.json');
      const install = require(path.join(path.dirname(pkgPath), 'lib/install.js'));
      const gyp = {
        opts: { target: '24.22.3', 'dist-url': dist, arch: 'x64' },
        devDir: path.join(work, label), package: pkg,
      };
      await install(gyp, []);
      const installed = path.join(gyp.devDir, '24.22.3/include/node');
      assert.equal(await fs.readFile(path.join(installed, 'node.h'), 'utf8'), '/* fixture header */\n');
      await assert.rejects(fs.access(path.join(installed, 'ignore.txt')), { code: 'ENOENT' });
      assert.equal((await fs.readFile(path.join(gyp.devDir, '24.22.3/installVersion'), 'utf8')).trim(), String(pkg.installVersion));
      corrupt = true;
      // The stream adapter must retain node-gyp's download checksum verification.
      const badGyp = { ...gyp, devDir: path.join(work, `${label}-bad`), commands: { remove: async () => {} } };
      await assert.rejects(install(badGyp, []), /checksum.*not match/);
      corrupt = false;
      console.log(`PASS ${label} ${pkg.version}: streamed extraction, header filter, checksum rejection`);
    }
    const output = path.join(work, 'unpack');
    await fs.mkdir(output);
    await tar.extract({ file: archive, cwd: output, strip: 1 });
    assert.equal(await fs.readFile(path.join(output, 'include/node/common.gypi'), 'utf8'), '{}\n');
    console.log('PASS file-based extraction used by electron-builder');
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    // work is an mkdtemp directory created exclusively by this check.
    await fs.rm(work, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
