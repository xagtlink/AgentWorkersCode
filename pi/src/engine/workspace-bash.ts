
import { createBashToolDefinition, createLocalBashOperations } from '@earendil-works/pi-coding-agent';
import { StringDecoder } from 'node:string_decoder';

export function workspaceBash(cwd: string, publish: (record: object)=>void) {
  const local = createLocalBashOperations();
  const definition = createBashToolDefinition(cwd);
  return {
    ...definition,
    description: definition.description+' Use the timeout parameter in seconds for slow work. The default is 120 seconds. Output and completed test summaries are kept for review.',
    async execute(...args: Parameters<typeof definition.execute>) {
      const [toolCallId, input, signal, onUpdate, context] = args;
      let log = '', lastSent = 0, changes = true, state = 'RUNNING', exitCode: number | null = null, timer: ReturnType<typeof setTimeout> | undefined;
      const decoder = new StringDecoder('utf8');
      const emit = () => {
        clearTimeout(timer); timer=undefined;
        if(!changes && state==='RUNNING')return;
        changes=false;lastSent=Date.now();
        publish({type:'workspace_command',toolCallId,state,exitCode,output:log});
      };
      emit();
      const tool = createBashToolDefinition(cwd,{
        operations: {
          async exec(command, directory, options) {
            try {
              const result = await local.exec(command,directory,{
                ...options,
                onData(data) {
                  log=(log+decoder.write(data)).slice(-16384);
                  changes=true;
                  if(Date.now()-lastSent>=750)emit();
                  else timer??=setTimeout(emit,750);
                  options.onData(data);
                },
              });
              exitCode=result.exitCode;
              state=exitCode===0?'SUCCEEDED':'FAILED';
              return result;
            } catch (error) {
              const detail=error instanceof Error ? error.message : String(error);
              state=detail.startsWith('timeout:')?'TIMED_OUT':signal?.aborted?'CANCELLED':'FAILED';
              log=(log+'\n'+detail).slice(-16384);
              throw error;
            } finally {
              log=(log+decoder.end()).slice(-16384);
              emit();
            }
          }
        }
      });
      return tool.execute(toolCallId,{...input,timeout:input.timeout??120},signal,onUpdate,context);
    },
  };
}
