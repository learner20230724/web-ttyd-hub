// Use only synthetic history and a non-launching session manager.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { once, EventEmitter } = require('node:events');
const { chromium } = require('playwright');
const express = require('express');
const routes = require('../server/routes/sessions');
const setupWebSocket = require('../server/ws');

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'hub-tree-'));
  const output = path.resolve(__dirname,'../output/playwright');
  fs.mkdirSync(output,{recursive:true});
  process.env.CODEX_HOME=tmp;
  process.env.HUB_CWD=tmp;
  process.env.HUB_CODEX_YOLO='1';
  const paths=['north','south','research','unfiled'].map(k=>path.join(tmp,k));
  for(const p of [...paths,path.join(tmp,'sessions')]) fs.mkdirSync(p);
  const id=n=>'01900000-0000-7000-8000-'+String(n).padStart(12,'0');
  const keys=['周末观星路线','春季星图校对','核对展馆开放时间','城市夜观手册','整理夜景照片','补充冬季观测点'];
  for(let n=1;n<=59;n++){
    const cwd=paths[n===1?2:n===2?0:n===3?1:n===4?3:0];
    const meta={type:'session_meta',payload:{id:id(n),cwd,source:'cli',timestamp:new Date(Date.UTC(2026,11,28,11,-n*67)).toISOString()}};
    const entry={type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'把合适的观测时间标在星图上。'}]}};
    fs.writeFileSync(path.join(tmp,'sessions','rollout-'+id(n)+'.jsonl'),[meta,entry].map(x=>JSON.stringify(x)).join('\n')+'\n');
    const stamp = new Date(meta.payload.timestamp);
    fs.utimesSync(path.join(tmp,'sessions','rollout-'+id(n)+'.jsonl'), stamp, stamp);
    fs.appendFileSync(path.join(tmp,'session_index.jsonl'), JSON.stringify({id:id(n),thread_name:keys[n-1]||'星图 · 第 '+n+' 次观测',updated_at:meta.payload.timestamp})+'\n');
  }
  const details={ 'local-projects':{
    atlas:{name:'城市星图',rootPaths:paths.slice(0,2)}, archive:{name:'自然笔记',rootPaths:[paths[2]]},
    other:{name:'整理博物馆漫游手册和暑期阅读清单的插画与校样',rootPaths:[paths[1]]}
  }, 'thread-project-assignments':{ [id(3)]:{projectKind:'local', projectId:'atlas'} },
  'pinned-thread-ids':[id(1)], 'sidebar-custom-sections-v3':{ example:{
    sectionOrder:['pinned','custom:books','custom:plans'],
    sections:[
      {id:'plans',name:'周末计划',itemKeys:['codex:project:archive','codex:thread:local:'+id(4)]},
      {id:'books',name:'创作与研究',itemKeys:['codex:project:atlas','codex:project:other']}
    ] } } };
  const save=()=>fs.writeFileSync(path.join(tmp,'.codex-global-state.json'),JSON.stringify(details));
  save();
  const manager = new EventEmitter();
  const sessions=[2,4].map(n=>({name:'example-'+n,displayName:keys[n-1],shell:'codex',cwd:paths[n===2?0:3],
    codexThreadId:id(n),status:'stopped',createdAt:new Date().toISOString()}));
  const launches=[];
  Object.assign(manager,{list:()=>sessions,getShells:()=>[{id:'codex',name:'Codex'},{id:'shell',name:'Shell'}],
    async create(name,shell,cwd,resumeThreadId){
      await require('../server/services/codex-launch').launchOptions(shell,cwd,resumeThreadId);
      launches.push({cwd,resumeThreadId});
      const s={name:'new-'+launches.length,shell,cwd,resumeThreadId,status:'stopped',createdAt:new Date().toISOString()};
      sessions.push(s);return s;
    }});
  const app=express(); app.use(express.json()); app.use('/api/sessions',routes(manager));
  app.use(express.static(process.env.TEST_WEB_ROOT || path.join(__dirname,'../server/public')));
  const server=app.listen(0,'127.0.0.1');setupWebSocket(server,manager);
  await once(server,'listening');
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH});
  try {
    for (const width of [390,320,1200,800]) {
      const mobile=width<900, height=width===800?360:width===320?660:844;
      const page=await browser.newPage({viewport:{width,height},hasTouch:mobile,isMobile:mobile});
      page.setDefaultTimeout(5500);
      const errors=[]; page.on('pageerror',e=>errors.push(e.message));
      const click=el=>mobile?el.tap():el.click();
      const d=page.locator('.modal-content'), sidebar=page.locator('.sidebar');
      const shot=tag=>page.screenshot({path:path.join(output,'directory-'+width+'-'+tag+'.png'),animations:'disabled'});
      try {
        await page.goto('http://127.0.0.1:'+server.address().port);
        await sidebar.locator('[data-session-id="example-2"]').waitFor({state:'attached'});
        if (await page.getByRole('button',{name:'会话列表',exact:true,expanded:false}).isVisible()) await click(page.getByRole('button',{name:'会话列表',exact:true}));
        await sidebar.locator('.directory-heading').filter({hasText:'城市星图'}).waitFor();
        await click(sidebar.locator('.directory-heading').filter({hasText:'城市星图'}));
        await sidebar.locator('[data-session-id="example-2"]').waitFor({state:'hidden'});
        await click(sidebar.locator('.directory-heading').filter({hasText:'城市星图'}));
        await sidebar.locator('[data-session-id="example-2"]').waitFor();
        await click(sidebar.locator('.new-session-btn'));
        const group=name=>d.locator('.section-head').filter({hasText:name});
        const project=d.locator('button.project').filter({hasText:'城市星图'});
        const select=n=>d.locator('label.history-row').filter({has:page.locator('input[value="'+id(n)+'"]')});
        await group('创作与研究').waitFor();
        assert.deepEqual(await d.locator('.section-head span').allTextContents(),['置顶','创作与研究','周末计划','其他历史目录']);
        await click(d.getByText('跳过引导'));
        if(await group('创作与研究').getAttribute('aria-expanded')==='false') await click(group('创作与研究'));
        if(await project.getAttribute('aria-expanded')==='false') await click(project);
        await select(2).waitFor();
        assert.equal(await d.locator('label.history-row').count(),51);
        assert.doesNotMatch(await d.innerText(),/沙箱|操作审批|hub-tree-|[A-Z]:\\|\/tmp\//);
        assert.equal(await d.locator('.project-path,.warning').count(),0);
        assert.ok(await d.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await shot('project');
        await click(d.getByText(/加载更多/));
        await select(59).waitFor();
        await click(d.getByRole('button',{name:'搜索会话'}));
        await d.locator('#history-search').fill('开放时间');
        await select(3).waitFor();
        await click(select(3));
        await d.getByText('把合适的观测时间标在星图上。').waitFor();
        assert.equal(launches.length,0);
        if (height>610) {
          const row=await select(3).boundingBox(), panel=await d.locator('.history-preview').boundingBox();
          assert.ok(row.y+row.height <= panel.y+1, 'Selected row remains visible above preview');
        }
        await shot('preview');
        if(width===1200){
          await click(d.getByRole('button',{name:'恢复 / 打开会话'}));
          await d.waitFor({state:'hidden'});
          assert.deepEqual(launches.pop(),{cwd:paths[1],resumeThreadId:id(3)});
          sessions.pop();
        } else {
          await d.getByRole('searchbox',{name:'搜索分区或项目'}).fill('自然');
          await click(d.locator('button.project').filter({hasText:'自然笔记'}));
          await d.getByText('这个项目还没有历史会话').waitFor();
          assert.equal(await d.locator('.history-preview').count(),0);
          await click(d.locator('.direct').filter({hasText:keys[3]}));
          await d.locator('.history-preview article').waitFor();
          await click(group('置顶'));
          await click(d.locator('.direct').filter({hasText:keys[0]}));
          await d.locator('.history-preview article').waitFor();
          assert.equal(await d.locator('.history-preview strong').first().innerText(),keys[0]);
          details['sidebar-custom-sections-v3'].example.sections[0].name='田野记录'; save();
          await click(d.getByRole('button',{name:'刷新项目列表'}));
          await group('田野记录').waitFor();
          details['sidebar-custom-sections-v3'].example.sections[0].name='周末计划';save();
          await click(d.getByRole('button',{name:'关闭',exact:true}));
          assert.equal(launches.length,0);
        }
        assert.deepEqual(errors,[]);
        console.log('PASS',width,'x',height, 'tree, sidebar, preview, filtering, pagination and routing');
      } catch(e) { await shot('failed'); console.error(errors);throw e; }
      finally {await page.close()}
    }
  } finally { await browser.close();server.closeAllConnections();server.close();fs.rmSync(tmp,{recursive:true,force:true}); }
}
main().catch(e=>{ console.error(e);process.exitCode=1 });
