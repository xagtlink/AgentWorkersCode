import {chromium,type Browser,type Page,type CDPSession,type ElementHandle} from 'playwright';
import {randomUUID} from 'node:crypto';
import {aioTransport} from './aio-sandbox.js';

export class TaskBrowser {
  private browser?:Browser;
  private page?:Page;
  private cdp?:CDPSession;
  private refs:ElementHandle<HTMLElement|SVGElement>[]=[];
  private observation='';
  private origin='';
  private version=0;
  readonly width=960;
  readonly height=600;

  async open(address:string,hostPort:number,frame:(jpeg:string)=>void,container?:string) {
    const url=new URL(address);
    if (!['http:','https:'].includes(url.protocol) || !['localhost','127.0.0.1','[::1]'].includes(url.hostname)
      || !url.port || (!container && Number(url.port)===hostPort) || url.username || url.password) throw Error('LOCAL_DEV_URL_REQUIRED');
    this.origin=url.origin;
    this.browser=container ? await chromium.connectOverCDP(await aioTransport(container),{timeout:12000}) : await chromium.launch({chromiumSandbox:true});
    const context=await this.browser.newContext({viewport:{width:this.width,height:this.height},acceptDownloads:false,serviceWorkers:'block'});
    await context.route('**/*',route=>new URL(route.request().url()).origin===url.origin ? route.continue():route.abort());
    await context.routeWebSocket('**/*',socket=>{
      const target=new URL(socket.url());
      if(target.host===url.host && target.protocol===(url.protocol==='https:'?'wss:':'ws:')) socket.connectToServer();
      else socket.close();
    });
    const page=this.page=await context.newPage();
    context.on('page',other=>{if(other!==page)void other.close().catch(()=>{});});
    page.on('framenavigated',f=>{
      if(f!==page.mainFrame())return;
      this.version++;this.observation='';
      if(new URL(f.url()).origin!==this.origin)void page.close().catch(()=>{});
    });
    await page.goto(url.href,{waitUntil:'domcontentloaded',timeout:10000});
    const cdp=this.cdp=await context.newCDPSession(page);
    cdp.on('Page.screencastFrame',ev=>{
      void cdp.send('Page.screencastFrameAck',{sessionId:ev.sessionId}).catch(()=>{});
      if(!page.isClosed() && new URL(page.url()).origin===this.origin)frame(ev.data);
    });
    return {title:await page.title(),url:page.url()};
  }
  async stream(on:boolean) {
    if (!this.cdp) throw Error('SURFACE_CLOSED');
    if(on) await this.cdp.send('Page.startScreencast',{format:'jpeg',quality:68,maxWidth:this.width,maxHeight:this.height});
    else await this.cdp.send('Page.stopScreencast');
  }
  async observe() {
    const page=this.page!,version=this.version;
    if(page.isClosed() || new URL(page.url()).origin!==this.origin)throw Error('SURFACE_TARGET_CHANGED');
    this.observation='';
    await Promise.all(this.refs.map(h=>h.dispose().catch(()=>{})));
    this.refs=await page.locator('button:visible,a[href]:visible,[role=button]:visible,input:not([type=password]):not([type=file]):visible,textarea:visible,select:visible').all().then(async locators=>{
      const handles=await Promise.all(locators.slice(0,100).map(l=>l.elementHandle({timeout:1000}).catch(()=>null)));
      return handles.filter(h=>h!==null);
    });
    const elements=await Promise.all(this.refs.map(async(h,i)=>({id:String(i),...(await h.evaluate(e=>({
      role:e.getAttribute('role')||e.tagName.toLowerCase(),
      label:(e.getAttribute('aria-label')||e.getAttribute('placeholder')||e.textContent||'').trim().slice(0,120)
    })))})));
    const text=(await page.locator('body').innerText({timeout:2000})).slice(0,5000);
    if(this.version!==version)throw Error('OBSERVATION_EXPIRED');
    this.observation=randomUUID();
    return {observation:this.observation,url:page.url(),title:await page.title(),text,elements};
  }
  async act(input:Record<string,any>) {
    const page=this.page!;
    if(input.action==='observe')return this.observe();
    if(!input.observation || input.observation!==this.observation) throw Error('OBSERVATION_EXPIRED');
    this.observation='';
    if(input.action==='point') {
      const {x,y}=input;
      if(!Number.isInteger(x)||!Number.isInteger(y)||x<0||x>=this.width||y<0||y>=this.height)throw Error('INVALID_POINT');
      await page.mouse.click(x,y);
    } else {
      const h=this.refs[Number(input.element)];
      if(typeof input.element!=='string'||!/^\d+$/.test(input.element)||!h)throw Error('ELEMENT_NOT_FOUND');
      if(input.action==='click') await h.click({timeout:2500});
      else if(input.action==='fill' && typeof input.text==='string' && input.text.length<=2048){
        if(await h.evaluate(e=>e.matches('input[type=password],input[type=file]'))) throw Error('PROTECTED_FIELD');
        await h.fill(input.text,{timeout:2500});
      } else throw Error('UNSUPPORTED_SURFACE_ACTION');
    }
    return this.observe();
  }
  async close(){await this.browser?.close();}
}
