const http2 = require('node:http2');
const { Duplex } = require('node:stream');

// Each device has one SSH process and one independent HTTP/2 stream per Hub
// request. On loss, existing requests fail. Only a new request can reconnect.
const disconnected = () => new Error('Device Hub connection unavailable');
module.exports = function createLink({ spawn, onStatus, timeout = 20000 }) {
  let current, closed = false;

  function connect() {
    const child = spawn();
    const pipe = Duplex.from({ readable: child.stdout, writable: child.stdin });
    const session = http2.connect('http://hub', {
      createConnection: () => pipe,
      settings: { initialWindowSize: 1024 * 1024 },
    });
    let ready, fail;
    const link = current = {
      session, stop, ready: new Promise((resolve, reject) => { ready = resolve; fail = reject; }),
    };
    const deadline = setTimeout(stop, timeout);
    function stop() {
      if (current !== link) return;
      current = null;
      clearTimeout(deadline);
      fail(disconnected());
      // The HTTP/2 session owns this pipe. Closing the child while a write
      // is pending can race a second GOAWAY on Node's JS stream adapter.
      // Disconnect the underlying transport once and let it close its session.
      pipe.destroy();
      if (child.exitCode === null && !child.killed) child.kill();
      onStatus?.(false);
    }
    child.stderr?.resume();
    child.once('error', stop);
    child.once('exit', stop);
    pipe.on('error', stop);
    session.on('error', stop);
    session.once('close', stop);
    session.once('goaway', stop);
    session.once('remoteSettings', () => {
      if (current !== link) return;
      clearTimeout(deadline);
      ready();
      onStatus?.(true);
    });
    return link;
  }

  async function open() {
    if (closed) throw disconnected();
    const link = current || connect();
    await link.ready;
    if (link !== current) throw disconnected();
    const channel = link.session.request({ ':method': 'CONNECT', ':authority': 'hub' });
    // A binary Duplex encodes HTTP/1 strings before the HTTP/2 stream
    // coalesces headers and body, including uploads sent without a length.
    const stream = Duplex.from({ readable: channel, writable: channel });
    // The HTTP/1 client asks its transport to configure the TCP socket.
    // Its actual transport is the SSH process, shared across streams.
    stream.setNoDelay = stream.setKeepAlive = () => stream;
    stream.on('error', () => {}); // Covers cancellation before the caller listens.
    return new Promise((resolve, reject) => {
      const deadline = setTimeout(failed, timeout);
      function failed() {
        clearTimeout(deadline);
        stream.destroy();
        reject(disconnected());
      }
      stream.once('close', failed);
      channel.once('response', headers => {
        if (headers[':status'] !== 200) return failed();
        stream.off('close', failed);
        clearTimeout(deadline);
        resolve(stream);
      });
    });
  }

  return { open, close() { closed = true; current?.stop(); } };
};
