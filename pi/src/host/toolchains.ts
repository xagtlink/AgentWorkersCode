
import { execFile } from 'node:child_process';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, delimiter, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
const { satisfies, validRange } = createRequire(import.meta.url)('semver') as {
  satisfies(version:string,range:string):boolean;
  validRange(range:string):string|null;
};

const run = promisify(execFile);
type Engine = 'java' | 'node';
type Requirement = { engine: Engine; version: string; source: string };
export type Toolchain = Requirement & { status: 'SELECTED' | 'MISSING' | 'UNSUPPORTED'; actual?: string };

async function declaration(root: string, file: string) {
  const path = join(root, file);
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 256 * 1024) return '';
    const located = relative(root, await realpath(path));
    if (isAbsolute(located) || located.split(sep).includes('..')) return '';
    return await readFile(path, 'utf8');
  } catch { return ''; }
}

export async function requirements(root: string): Promise<Requirement[]> {
  const files = ['.java-version', '.nvmrc', '.node-version', '.tool-versions', 'pom.xml', 'package.json', 'ci/Jenkinsfile.backend', 'ci/Jenkinsfile.frontend'];
  const [jdk,nvm,node,versions,pom,pkg,backend,frontend] = await Promise.all(files.map(file => declaration(root,file)));
  const pinned = (s:string) => s.trim().match(/^(?:v|temurin-|openjdk-)?(\d+(?:\.\d+){0,2})$/)?.[1];
  const entry = (name:string) => versions.match(new RegExp('^'+name+'\\s+(\\S+)','m'))?.[1] || '';
  let engines: unknown;
  try { engines = JSON.parse(pkg)?.engines?.node; } catch { /* A package manifest is optional. */ }
  const javaCi = backend.match(/\bjdk\s+['"](?:jdk[-_ ]?)?(\d+)['"]/i)?.[1];
  const nodeCi = frontend.match(/^\s*node --version\s*\|\s*findstr\s+\/R\s+"v(\d+)\\+\."/mi)?.[1];
  const javaPom = pom.match(/<(?:maven\.compiler\.release|java\.version|maven\.compiler\.source)>\s*(\d+(?:\.\d+)?)\s*<\//)?.[1];
  const first = (engine:Engine, values:[string|undefined,string][]) => {
    const declared = values.find(([version])=>version);
    return declared ? [{ engine, version: declared[0]!, source: declared[1] }] : [];
  };
  return [
    ...first('java', [[pinned(jdk),files[0]], [pinned(entry('java')),files[3]], [javaCi,files[6]], [javaPom === '1.8' ? '8' : javaPom,files[4]]]),
    ...first('node', [[pinned(nvm),files[1]], [pinned(node),files[2]], [pinned(entry('nodejs')),files[3]], [nodeCi,files[7]], [typeof engines==='string'?engines.slice(0,100):undefined,files[5]]]),
  ];
}

async function candidates(engine: Engine, env: NodeJS.ProcessEnv, workspace: string) {
  const exe = engine + (process.platform==='win32'?'.exe':'');
  const search = Object.entries(env).find(([key])=>key.toUpperCase()==='PATH')?.[1]?.split(delimiter) ?? [];
  const configured = engine==='java' ? [env.JAVA_HOME && join(env.JAVA_HOME,'bin')] : [env.NODE_HOME];
  if (process.platform==='win32') {
    const software = join(env.SystemDrive || 'C:', '/software');
    const roots = [...new Set([software, join('D:/','software'),
      ...['Java','Eclipse Adoptium','Microsoft'].map(name=>join(env.ProgramFiles || 'C:/Program Files',name))])];
    for (const root of roots) {
      const names = await readdir(root).catch(()=>[]);
      for (const name of names) {
        if (engine==='java' && /^(?:jdk|temurin|openjdk)[-\d]/i.test(name)) configured.push(join(root,name,'bin'));
        if (engine==='node' && /^node-v?\d/i.test(name)) configured.push(join(root,name));
      }
    }
  }
  const candidates = await Promise.all([...new Set([...configured,...search])].filter((dir): dir is string=>!!dir&&isAbsolute(dir)).slice(0,80)
    .map(dir=>realpath(join(dir,exe)).catch(()=>null)));
  return [...new Set(candidates)].filter((path):path is string=>{
    if (!path) return false;
    const located=relative(workspace,path);
    return isAbsolute(located) || located.split(sep).includes('..');
  });
}

export async function selectToolchains(root: string, env: NodeJS.ProcessEnv) {
  const pathKey = Object.keys(env).find(key=>key.toUpperCase()==='PATH') ?? 'PATH';
  const prepend: string[] = [];
  const selections: Toolchain[] = [];
  for (const req of await requirements(root)) {
    if (!validRange(req.version)) { selections.push({...req,status:'UNSUPPORTED'}); continue; }
    const options = await candidates(req.engine,env,root);
    const probes = await Promise.all(options.map(async path=>{
      try {
        const result = await run(path,[req.engine==='java'?'-version':'--version'],{env,timeout:3500,windowsHide:true,maxBuffer:4096});
        const line = result.stdout+' '+result.stderr;
        const version = req.engine==='java' ? line.match(/version "(?:1\.)?(\d+(?:\.\d+){0,2})/)?.[1] : line.match(/\bv(\d+\.\d+\.\d+)/)?.[1];
        const value = version?.split('.') ?? [];
        const normalized = [...value,...Array(3).fill('0')].slice(0,3).join('.');
        return version && satisfies(normalized,req.version) ? {path,version} : undefined;
      } catch { return undefined; }
    }));
    const selected = probes.find(value=>value!==undefined);
    if (!selected) { selections.push({...req,status:'MISSING'}); continue; }
    const bin=dirname(selected.path);
    prepend.push(bin);
    if (req.engine==='java') env.JAVA_HOME=dirname(bin);
    else env.NODE_HOME=bin;
    selections.push({...req,status:'SELECTED',actual:selected.version});
  }
  if (prepend.length) env[pathKey]=[...prepend,env[pathKey]].filter(Boolean).join(delimiter);
  return selections;
}
