// Tests an isolated Chrome profile and local post fixtures. No user clipboard reads.
const {spawn}=require('node:child_process');
const fs=require('node:fs/promises'),http=require('node:http'),path=require('node:path'),os=require('node:os');
const root=path.resolve(__dirname,'..'),nativeMode=process.argv.includes('--native');
const directoryArg=process.argv.indexOf('--extension-dir');
const extensionDir=directoryArg<0?root:path.resolve(process.argv[directoryArg+1]);
const allowed=new Set(['/tests/browser-fixture.html','/core.js','/extractor.js','/clipboard.js','/media.js','/action-menu.js','/content.js','/content.css','/merge-worker.js','/image-merge.js','/profile.js']);
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');if(!allowed.has(url.pathname)){res.writeHead(404);res.end();return;}
  res.setHeader('Content-Type',url.pathname.endsWith('.html')?'text/html; charset=utf-8':url.pathname.endsWith('.css')?'text/css':'application/javascript; charset=utf-8');
  res.end(await fs.readFile(path.join(url.pathname.startsWith('/tests/')?root:extensionDir,url.pathname)));
});
let browser,socket;const startedAt=new Date().toISOString();
(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const port=server.address().port;
  const profile=await fs.mkdtemp(path.join(os.tmpdir(),'xcopy-browser-test-'));let stderr='';
  browser=spawn('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--disable-background-networking','--remote-debugging-port=0',`--user-data-dir=${profile}`,'--host-resolver-rules=MAP pbs.twimg.com ~NOTFOUND','about:blank'],{windowsHide:true});
  browser.stderr.on('data',chunk=>{stderr+=chunk.toString();});
  const waitUntil=async(predicate,ms=15000)=>{const start=Date.now();while(Date.now()-start<ms){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,150));}throw new Error('Browser check timed out: '+stderr.slice(-400));};
  await waitUntil(()=>/DevTools listening on (ws:\/\/\S+)/.test(stderr));
  const wsUrl=stderr.match(/DevTools listening on (ws:\/\/\S+)/)[1];const debugOrigin=wsUrl.replace(/^ws:/,'http:').replace(/\/devtools\/.*$/,'');
  const targets=await(await fetch(`${debugOrigin}/json/list`)).json();socket=new WebSocket(targets.find(target=>target.type==='page').webSocketDebuggerUrl);
  await new Promise(resolve=>socket.addEventListener('open',resolve,{once:true}));let nextId=0;const pending=new Map();
  socket.addEventListener('message',event=>{const message=JSON.parse(event.data),job=pending.get(message.id);if(job){pending.delete(message.id);message.error?job.reject(new Error(JSON.stringify(message.error))):job.resolve(message.result);}});
  const cdp=(method,params={})=>new Promise((resolve,reject)=>{const id=++nextId;pending.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}));});
  await cdp('Browser.grantPermissions',{origin:`http://127.0.0.1:${port}`,permissions:['clipboardSanitizedWrite','clipboardReadWrite']});
  await cdp('Page.navigate',{url:`http://127.0.0.1:${port}/tests/browser-fixture.html${nativeMode?'?native=1':''}`});
  await cdp('Emulation.setFocusEmulationEnabled',{enabled:true});
  const evaluate=async expression=>(await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true})).result.value;
  await waitUntil(async()=>await evaluate('Boolean(document.querySelector(".x-copy-post-button"))'));
  await evaluate('runFixture()');
  await waitUntil(async()=>await evaluate('Boolean(document.body.dataset.copyResult||document.querySelector(".x-copy-toast-error"))'));
  const result=await evaluate('({status:document.body.dataset.copyResult||"error",writes:testWrites.map(value=>Object.keys(value)),downloadCalls,likeClicks,likedPosts:document.querySelectorAll("article [data-testid=unlike]").length,buttonLayout,errors:testErrors,toast:document.querySelector(".x-copy-toast-error")?.textContent})');
  console.log(JSON.stringify({startedAt,nativeMode,...result},null,2));if(result.status!=='pass')process.exitCode=1;
  if(result.status==='pass'){
    const directory=path.join(root,'test-results','browser');await fs.mkdir(directory,{recursive:true});
    const screenshot=await cdp('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});
    await fs.writeFile(path.join(directory,'text-only-layout.png'),Buffer.from(screenshot.data,'base64'));
    if (!nativeMode) {
      const before = await evaluate(`(() => {
        document.querySelector('.x-copy-toast')?.remove();
        window.XCopyMediaIndex = new Map([['2',Array.from({length:12},(_,i)=>({
          type:'photo',url:'https://pbs.twimg.com/media/Test'+i+'?format=png&name=orig'
        }))]]);
        window.XCopyMediaIndex.set('3', [
          {type:'animated_gif',url:'https://video.twimg.com/tweet_video/ABC.mp4',width:800,height:450,durationMs:3400,fps:30},
          {type:'photo',url:'https://pbs.twimg.com/media/DEF.jpg'}
        ]);
        return testWrites.length;
      })()`);
      for (const [name, selector, expected] of [
        ['copy','#photo .x-copy-post-button',7], ['gif','#video .x-copy-gif-button',3], ['mosaic','#video .x-copy-post-button',3]
      ]) {
        const position = await evaluate(`(() => {
          const button = document.querySelector('${selector}');
          button.scrollIntoView({block:'center'});
          const box = button.getBoundingClientRect();
          return { x:box.left+box.width/2, y:box.top+box.height/2 };
        })()`);
        await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
        const mouse = type => cdp('Input.dispatchMouseEvent',{type,...position,button:'left',clickCount:1});
        await mouse('mousePressed');
        await waitUntil(()=>evaluate('!!document.querySelector(".x-copy-menu")'),2500);
        await mouse('mouseReleased');
        const layout = await evaluate(`(() => {
          const menu = document.querySelector('.x-copy-menu');
          const r = menu.getBoundingClientRect();
          const buttons = [...menu.querySelectorAll('button')];
          return {labels:buttons.map(b=>b.querySelector('.x-copy-label').firstChild.nodeValue),
            fits:r.left>=0 && r.top>=0 && r.right<=document.documentElement.clientWidth && r.bottom<=innerHeight &&
              menu.scrollHeight<=menu.clientHeight &&
              buttons.every(b=>b.scrollWidth<=b.clientWidth), writes:testWrites.length};
        })()`);
        console.log(name,layout);
        if(!layout?.fits || layout.labels.length!==expected || layout.writes!==before) throw new Error('Hold menu mismatch: '+name);
        const shot = await cdp('Page.captureScreenshot',{format:'png'});
        await fs.writeFile(path.join(directory,name+'-menu.png'),Buffer.from(shot.data,'base64'));
        await cdp('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
        await cdp('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
        if (await evaluate('!!document.querySelector(".x-copy-menu")')) throw new Error('Escape did not close menu');
      }
      const pixels = await evaluate('checkManualLayouts()');
      if (pixels !== true) throw new Error('Worker layout check failed: '+pixels);
      console.log('PNG worker pixels and transparent padding verified');
      const point=await evaluate(`(async()=>{
        history.pushState({},'', '/artist/media');
        document.body.innerHTML='<main><h3>Artist · @artist</h3><p>媒体</p><div id="tiles" style="display:grid;grid-template-columns:repeat(3,1fr);gap:4px"></div></main>';
        for(const name of ['image-merge','profile']){
          await new Promise(resolve=>{const s=document.createElement('script');s.onload=resolve;s.src='/'+name+'.js';document.body.append(s);});
        }
        const canvas=document.createElement('canvas');canvas.width=120;canvas.height=120;
        const ctx=canvas.getContext('2d');
        window.sampleImages={};
        window.savedPhotos=[];
        XCopyMediaIndex.clear();
        const tiles=document.getElementById('tiles');
        for(let i=0;i<20;i++){
          const a=document.createElement('a'), img=new Image();
          const postId=String(i<2?100:100+i);
          const gif=i===2;
          a.href='/artist/status/'+postId+(gif?'/video/1':'/photo/'+(i===1?2:1));
          img.src=gif?'https://pbs.twimg.com/tweet_video_thumb/G.jpg':'https://pbs.twimg.com/media/Test'+i+'?format=jpg&name=small';
          img.style.display='none';
          if(i<2) {
            for(let y=0;y<120;y++){ctx.fillStyle='rgb('+2*y+',100,'+(255-2*y)+')';ctx.fillRect(0,y,120,1);}
            ctx.fillStyle=i?'blue':'gold';ctx.fillRect(20,20,60,60);
          } else {ctx.fillStyle='hsl('+i*19+' 45% 40%)';ctx.fillRect(0,0,120,120);}
          a.style.cssText='height:90px;background:url('+canvas.toDataURL()+');color:white';
          a.textContent=gif?'GIF':String(i+1);
          a.append(img);tiles.append(a);
          if (!gif) {
            const url='https://pbs.twimg.com/media/Test'+i+'?format=png&name=orig';
            sampleImages[url]={url,dataUrl:canvas.toDataURL(),size:200,width:120,height:120};
            XCopyMediaIndex.set(postId,[...(XCopyMediaIndex.get(postId)||[]),{type:'photo',url,width:120,height:120}]);
          }
        }
        chrome.runtime.sendMessage=async request=>{
          let data=[];
          if(request.type==='prepareImages')data=request.urls.map(url=>sampleImages[url]);
          if(request.type==='saveProfileOriginal'){
            if(sampleImages[request.url]?.dataUrl!==request.dataUrl)throw Error('Original bytes changed');
            savedPhotos.push(request.url);
            data={fileUrl:'file:///C:/Downloads/X/'+request.postId+'_'+(request.index+1)+'.png'};
          }
          if(request.type==='downloadMedia'||request.type==='getJobs')data=[{id:'motion',status:'complete'}];
          if(request.type==='getGifClipboardFiles')data=[{id:'motion',fileUrl:'file:///C:/Downloads/X/102.gif'}];
          return {ok:true,data};
        };
        document.querySelector('.x-copy-select-toggle').click();
        [...tiles.children].forEach((a,i)=>{if(i!==1)a.click()});
        const rect=document.querySelector('.x-copy-copy-selected').getBoundingClientRect();
        return {x:rect.x+rect.width/2,y:rect.y+rect.height/2};
      })()`);
      const mouse=type=>cdp('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
      await mouse('mousePressed');
      await waitUntil(()=>evaluate('!!document.querySelector(".x-copy-menu")'),2500);
      await mouse('mouseReleased');
      const layout=await evaluate(`(()=>{
        const menu=document.querySelector('.x-copy-menu');
        menu.querySelector('[role=menuitemcheckbox]').click();
        return {count:document.querySelector('.x-copy-toolbar-count').textContent,
          fits:menu.scrollWidth<=menu.clientWidth&&[...menu.querySelectorAll('button')].every(b=>b.scrollWidth<=b.clientWidth),
          writes:testWrites.length, errors:testErrors};
      })()`);
      console.log('Profile menu',layout);
      if(!layout?.fits || layout.writes!==before || !layout.count.includes('20 张图') || layout.errors.length)throw Error('Profile menu failed');
      const shot=await cdp('Page.captureScreenshot',{format:'png'});
      await fs.writeFile(path.join(directory,'profile-menu.png'),Buffer.from(shot.data,'base64'));
      await evaluate('document.querySelector(".x-copy-run").click()');
      await waitUntil(()=>evaluate('testWrites.length>'+before+'||!!document.querySelector(".x-copy-toast-error")'),3000);
      const result=await evaluate(`(async()=>{
        const record=testWrites.at(-1);
        const images=[...new DOMParser().parseFromString(record['text/html'],'text/html').images];
        if (!images.length)return {error:document.querySelector('.x-copy-toast')?.textContent};
        const bitmap=await createImageBitmap(await (await fetch(images[0].src)).blob());
        return {types:Object.keys(record),images:images.length,first:bitmap.width,second:images[1].src.slice(0,60),original:images[2].src===sampleImages['https://pbs.twimg.com/media/Test3?format=png&name=orig'].dataUrl};
      })()`);
      console.log('Profile clipboard',result);
      if(result?.types?.join()!=='text/html'||result.images!==19||result.first!==240||!result.second.endsWith('102.gif')||!result.original)throw Error('Profile clipboard failed');
      await evaluate(`(()=>{
        document.querySelector('.x-copy-copy-selected').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));
        [...document.querySelectorAll('.x-copy-menu button')].find(b=>b.textContent.includes('下载并复制图片')).click();
      })()`);
      await waitUntil(()=>evaluate('testWrites.length>'+ (before+1) +'||!!document.querySelector(".x-copy-toast-error")'),3000);
      const saved=await evaluate(`(()=>{
        const record=testWrites.at(-1);
        const images=[...new DOMParser().parseFromString(record['text/html'],'text/html').images];
        return {saved:savedPhotos.length, items:images.length, gif:images[2].src.endsWith('102.gif'),
          unchanged:images.filter((_,i)=>i!==2).every((img,i)=>sampleImages[savedPhotos[i]]?.dataUrl===img.src),
          writes:testWrites.length,types:Object.keys(record)};
      })()`);
      console.log('Profile downloads and copy',saved);
      if(!saved?.unchanged||saved.saved!==19||saved.items!==20||!saved.gif||saved.writes!==before+2||saved.types.join()!=='text/html')throw Error('Download and copy failed');
      const issues=[];
      for (const width of [1280, 761, 461, 375, 320, 280]) {
        await cdp('Emulation.setDeviceMetricsOverride',{width,height:600,deviceScaleFactor:1,mobile:false});
        const checks=await evaluate(`(async()=>{
          const toolbar=document.querySelector('.x-copy-toolbar');
          const toggle=toolbar.querySelector('.x-copy-select-toggle');
          const copy=toolbar.querySelector('.x-copy-copy-selected');
          const count=toolbar.querySelector('.x-copy-toolbar-count');
          const toast=document.querySelector('.x-copy-toast');
          const frame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
          const issues=[];
          const measure=state=>{
            const t=toolbar.getBoundingClientRect(), b=toggle.getBoundingClientRect();
            const view=document.documentElement.clientWidth;
            const delta=(t.left+t.right-view)/2;
            if(Math.abs(delta)>.55)issues.push([state,'toolbar',delta]);
            if(copy.hidden) {
              const offset=(b.left+b.right-t.left-t.right)/2;
              if(Math.abs(offset)>.55 || copy.getClientRects().length || count.getClientRects().length)issues.push([state,'button',offset]);
            }
            if(t.left<0||t.right>view||toolbar.scrollWidth>toolbar.clientWidth ||
                [...toolbar.children].some(n=>!n.hidden&&(n.scrollWidth>n.clientWidth+1||n.getBoundingClientRect().right>t.right)))issues.push([state,'overflow']);
            if(toast){
              const r=toast.getBoundingClientRect();
              if(r.left<0 || r.right>view || r.bottom>t.top&&r.top<t.bottom&&r.right>t.left&&r.left<t.right)issues.push([state,'toast']);
            }
          };
          await frame();
          if(!copy.hidden)toggle.click();
          measure('idle');
          toggle.style.letterSpacing='6px';
          await frame();measure('late-font');
          toggle.style.letterSpacing='';
          toggle.click();
          count.textContent='已选 20 张图 / 20 帖（19 GIF · 上限 20）';
          copy.disabled=false;
          for(const state of ['复制','正在复制…','复制已准备内容']){
            copy.textContent=state;
            window.dispatchEvent(new Event('resize'));
            await frame();measure(state);
          }
          return issues;
        })()`);
        if (!checks)throw Error('Toolbar fixture did not run');
        if (checks.length) issues.push({width,checks});
        if (width===320) {
          const shot=await cdp('Page.captureScreenshot',{format:'png'});
          await fs.writeFile(path.join(directory,'profile-narrow.png'),Buffer.from(shot.data,'base64'));
        }
      }
      for(const [width,height] of [[761,428],[320,600],[280,360],[1280,800]]) {
        await cdp('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
        const check=await evaluate(`(async()=>{
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
          const toolbar=document.querySelector('.x-copy-toolbar'),copy=toolbar.querySelector('.x-copy-copy-selected');
          if(!document.querySelector('.x-copy-tile-box')) {
            [...document.getElementById('tiles').children].forEach((a,i)=>{if(i!==1)a.click()});
          }
          copy.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));
          const menu=document.querySelector('.x-copy-profile-menu');
          const m=menu.getBoundingClientRect(),t=toolbar.getBoundingClientRect();
          const valid=m.left>=0 && m.right<=document.documentElement.clientWidth && m.top>=0 &&
            m.bottom<=t.top-6 && Math.abs(m.left+m.right-t.left-t.right)<1.1 &&
            menu.scrollWidth<=menu.clientWidth && menu.querySelectorAll('button').length===6;
          document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
          return valid;
        })()`);
        if(!check)issues.push({width,height,menu:'position or overflow'});
      }
      await cdp('Emulation.setPageScaleFactor',{pageScaleFactor:3});
      const zoom=await evaluate(`(async()=>{
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
        const toolbar=document.querySelector('.x-copy-toolbar');
        const t=toolbar.getBoundingClientRect(),v=window.visualViewport;
        return Math.abs((t.left+t.right-v.width)/2-v.offsetLeft)<.55 && t.bottom<=v.offsetTop+v.height &&
          toolbar.scrollWidth<=toolbar.clientWidth;
      })()`);
      if(!zoom)issues.push({zoom:'toolbar outside visual viewport'});
      if(issues.length)throw Error('Toolbar layout: '+JSON.stringify(issues));
      console.log('Toolbar, toggle, long labels, toast and menu verified at six widths');
    }
  }
  await cdp('Browser.close');
})().catch(error=>{console.error(error.message);process.exitCode=1;}).finally(()=>{socket?.close();browser?.kill();server.close();});
setTimeout(()=>{browser?.kill();console.error('Overall browser test timeout');process.exit(1);},30000).unref();
