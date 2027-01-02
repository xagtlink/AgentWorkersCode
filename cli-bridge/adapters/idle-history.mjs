// Private, optional pool transport. The reader has no listener, task token,
// member credentials or command interface. Only the parent selects bindings.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

const channel = 'parked-history/1';
const allowed = ['HOME','USERPROFILE','USER','LOGNAME','TMPDIR','LANG','LC_ALL','PATH','CODEX_HOME','CLAUDE_CONFIG_DIR'];
// Match the serving worker's Claude catalog (including roaming metadata)
// and locate the system PowerShell without inheriting provider credentials.
if (process.platform === 'win32') allowed.push('APPDATA','LOCALAPPDATA','SystemRoot');

export function idleListings({attachHistory, onChild, idleMs, maxStarting}) {
  const groups = new Map();
  function start(key, script, engine, cwd, env) {
    const child = spawn(process.execPath, [script,'history-reader','--engine',engine,'--managed-ipc','1','--history-cache','1'],
      {cwd, env, windowsHide:true, stdio:['ignore','ignore','ignore','ipc']});
    const jobs = new Map();
    let ready = false, timer;
    function stop() {
      if (groups.get(key) !== group) return;
      groups.delete(key);
      clearTimeout(timer);
      for (const job of jobs.values()) {
        clearTimeout(job.timeout);
        job.resolve();
      }
      jobs.clear();
      child.kill();
    }
    function send(job) {
      child.send(job.message, error => { if (error) stop(); });
    }
    const group = {stop, read(binding, search, sessionId) {
      if (jobs.size >= 32) return;
      clearTimeout(timer);
      return new Promise(resolve => {
        const id = randomUUID();
        // Cold Windows lists may be waiting for the same bounded CIM probe
        // as the foreground worker. Don't kill its producer at four seconds.
        const deadline = process.platform === 'win32' && !sessionId ? 9500 : 4000;
        const job = {resolve, message:{channel, id, binding, search, sessionId}, timeout:setTimeout(stop, deadline)};
        jobs.set(id, job);
        if (ready) send(job);
      });
    }};
    groups.set(key, group);
    child.once('exit', stop);
    child.once('error', stop);
    child.once('disconnect', stop);
    child.on('message', msg => {
      if (msg?.channel !== channel) return;
      if (msg.ready && !ready) {
        ready = true;
        for (const job of jobs.values()) send(job);
        return;
      }
      const job = jobs.get(msg.id);
      if (!job) return;
      jobs.delete(msg.id);
      clearTimeout(job.timeout);
      job.resolve(msg.result);
      if (!jobs.size) timer = setTimeout(stop, Math.min(15000, idleMs)).unref();
    });
    attachHistory(child);
    onChild(child);
    return group;
  }
  return {
    read({script, version, engine, cwd, env, fingerprint}, binding, search, sessionId) {
      const safe = Object.fromEntries(allowed.filter(k => env[k] !== undefined).map(k => [k, env[k]]));
      // Windows launches each execution worker in its own project. Use the
      // common state parent for the read-only child, never the first project.
      // Projects remain pinned and checked independently on every request.
      if (process.platform === 'win32') cwd = dirname(binding.state);
      const key = JSON.stringify([script, version, engine, cwd, dirname(binding.state), fingerprint, safe]);
      let group = groups.get(key);
      if (!group) {
        if (sessionId || groups.size >= Math.min(4, maxStarting)) return;
        group = start(key, script, engine, cwd, safe);
      }
      return group.read(binding, search, sessionId);
    },
    close() { for (const group of groups.values()) group.stop(); },
  };
}
