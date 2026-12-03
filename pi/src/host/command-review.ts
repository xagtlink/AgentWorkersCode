
import type { Row, Store } from './store.js';

export function recordCommand(store:Store, task:Row, event:Row) {
  if (typeof event.toolCallId!=='string' || typeof event.output!=='string') return;
  const tool = task.effects?.[event.toolCallId];
  if (tool?.toolName!=='bash') return;
  const key=[task.taskId,task.currentCommandId,event.toolCallId] as const;
  const previous=store.db.prepare('SELECT data FROM command_reviews WHERE task=? AND turn=? AND call=?').get(...key);
  const entry = previous ? JSON.parse(String(previous.data)) : {
    id:event.toolCallId,command:tool.command || 'bash', state:'RUNNING', output:'', tests:{},
  };
  const output=event.output.slice(-16384).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'');
  // Maven can finish suites before an install, integration test, or external step hangs.
  const suites = /\bTests run:\s*(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+),\s*Skipped:\s*(\d+)[^\r\n]*(?:--|-) in ([\w.$-]+)/g;
  for(const match of output.matchAll(suites)) {
    const [,run,fail,error,skip,name]=match;
    const total=Number(run)-Number(skip);
    if(total>0 && (Object.hasOwn(entry.tests,name) || Object.keys(entry.tests).length<40))
      entry.tests[name]={status:Number(fail)||Number(error)?'FAILED':'PASSED',output:match[0]};
  }
  const jestSummary=output.match(/^\s*Test Suites:.*\r?\n\s*Tests:.*$/m)?.[0];
  if(jestSummary && /(?:\d+ passed|\d+ failed)/.test(jestSummary))
    entry.tests.Jest={status:/\b[1-9]\d* failed\b/.test(jestSummary)?'FAILED':'PASSED',output:jestSummary.trim()};
  const nodeSummary=output.match(/^\s*[ℹ#]\s*tests\s+(\d+)[\s\S]{0,240}?[ℹ#]\s*pass\s+(\d+)[\s\S]{0,70}?[ℹ#]\s*fail\s+(\d+)/m);
  if(nodeSummary && (Number(nodeSummary[2])||Number(nodeSummary[3])))
    entry.tests['Node.js']={status:Number(nodeSummary[3])?'FAILED':'PASSED',output:nodeSummary[0].trim()};
  Object.assign(entry,{state:event.state,exitCode:event.exitCode,output});
  store.db.prepare('INSERT INTO command_reviews(task,turn,call,data) VALUES(?,?,?,?) ON CONFLICT(task,turn,call) DO UPDATE SET data=excluded.data')
    .run(...key,JSON.stringify(entry));
}

export function commandsForTurn(store:Store,task:Row) {
  return store.db.prepare('SELECT data FROM command_reviews WHERE task=? AND turn=? ORDER BY rowid DESC LIMIT 24')
    .all(task.taskId,task.currentCommandId).reverse().map(row=>{
      const {tests,...cmd}=JSON.parse(String(row.data));
      if(cmd.state==='RUNNING'&&['FAILED','CANCELLED','UNKNOWN','BUDGET_EXCEEDED'].includes(task.state))
        cmd.state=task.reasonCode==='TASK_DEADLINE_EXCEEDED'?'TIMED_OUT':'INTERRUPTED';
      return cmd;
    });
}

export function observedTests(store:Store,task:Row) {
  const tests=new Map<string,{id:string;command:string;status:string;output:string}>();
  for(const row of store.db.prepare('SELECT data FROM command_reviews WHERE task=? AND turn=? ORDER BY rowid DESC LIMIT 24').all(task.taskId,task.currentCommandId).reverse()){
    const cmd=JSON.parse(String(row.data));
    const results=Object.values(cmd.tests) as {status:string;output:string}[];
    if(!results.length)continue;
    tests.set(cmd.id,{id:cmd.id,command:cmd.command,status:results.some(t=>t.status==='FAILED')?'FAILED':'PASSED',
      output:results.map(t=>t.output).join('\n').slice(-8192)});
  }
  return tests;
}
