// Preload only in the isolated Windows stdio test process. Capture the
// shell wake instead of sending the fixture thread to the user's desktop.
import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const spawn = childProcess.spawn;
childProcess.spawn = (file, args, options) => {
  if (file === process.execPath && args.length === 1 && args[0] === 'app-server') return spawn(file, args, options);
  if (file === 'cmd') {
    appendFileSync('wake', JSON.stringify(args) + '\n');
    return { unref() {} };
  }
  appendFileSync('trace', 'unexpected-spawn\n');
  throw new Error('unexpected fixture executable');
};
syncBuiltinESMExports();
