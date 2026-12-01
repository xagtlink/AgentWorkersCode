// Private child of the registered workspace bridge. Only the parent IPC pipe
// can supply input. Closing this helper releases the native console reader.
const [modulePath, cols, rows] = process.argv.slice(2);
const pty = require(modulePath).spawn('powershell.exe', ['-NoLogo'], {
  name: 'xterm-256color', cwd: process.cwd(), env: process.env,
  cols: Number(cols), rows: Number(rows), useConptyDll: true,
});
let closing = false;
let queuedBytes = 0;
let paused = false;
function close() {
  if (closing) return;
  closing = true;
  if (paused) pty.resume();
  pty.kill();
}
pty.onData(data => {
  if (!process.connected) return;
  const bytes = Buffer.byteLength(data);
  queuedBytes += bytes;
  process.send({ type: 'output', data }, error => {
    queuedBytes -= bytes;
    if (error) { close(); return; }
    if (paused && !closing && queuedBytes < 64 * 1024) {
      paused = false;
      pty.resume();
    }
  });
  if (!paused && !closing && queuedBytes >= 256 * 1024) {
    paused = true;
    pty.pause();
  }
});
pty.onExit(({ exitCode }) => {
  if (process.connected) process.send({ type: 'exit', code: exitCode }, () => process.exit(0));
  else process.exit(0);
});
process.on('message', message => {
  if (message.type === 'close') close();
  else if (!closing && message.type === 'input') {
    pty.write(message.data);
    process.send({ type: 'accepted' });
  }
  else if (!closing && message.type === 'resize') pty.resize(message.cols, message.rows);
});
process.on('disconnect', close);
process.send({ type: 'ready' });
