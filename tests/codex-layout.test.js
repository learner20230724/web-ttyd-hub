const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { organize, readDesktop } = require('../server/services/codex-layout');

const id = n => '01900000-0000-7000-8000-' + String(n).padStart(12, '0');
const thread = n => 'codex:thread:local:' + id(n);
const [a,b,c,d] = ['one','two','three','four'].map(name => resolve('example', name));
const paths = [a,b,c,d].map(path => ({ name:'Same', path }));
const projects = { a:{ name:'Atlas', rootPaths:[a,b] }, b:{ name:'Pages', rootPaths:[b,c] },
  gone:{ name:'Offline', rootPaths:[resolve('unmounted')] } };
const state = { 'local-projects':projects, 'thread-project-assignments':{
  [id(1)]:{ projectKind:'local', projectId:'b' }, [id(2)]:{ projectKind:'local', projectId:'a' }
}, 'projectless-thread-ids':[id(6)] };
const layout = {
  order:['pinned','custom:right','custom:left'], groups:{ left:{name:'Notes'}, right:{name:'Tools'} },
  itemLists:{ left:['codex:project:a',thread(3)], right:[thread(4),'codex:project:b','codex:project:b','chatgpt:project:skip'] },
  pinOrder:[id(3),id(98)]
};
const rows = [a,b,b,c,c,a,d,b].map((cwd,n) => ({ cwd, id:id(n+1), title:'session ' + n,
  rolloutPath:'private-entry', updatedAt:new Date().toISOString() }));
test('a thread has only one owner even with mixed pins, manual moves and shared roots', () => {
  const sessions = rows.slice(0,4).map((r,i) => ({ name:'s'+i, cwd:r.cwd, shell:'codex', codexThreadId:r.id }));
  const { sections, buckets } = organize({state,layout}, paths, rows, sessions);
  const names = sections.map(s => s.name);
  assert.deepEqual(names,['置顶','Tools','Notes','未分组项目','其他历史目录']);
  const [pins,tools,notes,loose,other] = sections;
  assert.equal(pins.items.length,1);
  assert.equal(pins.items[0].id,id(3));
  assert.deepEqual(tools.items[0].sessions,['s3']);
  assert.equal(tools.items[0].id,id(4));
  assert.deepEqual(tools.items[1].sessions,['s0']);
  assert.deepEqual(buckets.get(tools.items[1].id).map(r=>r.id),[id(1),id(5)]);
  assert.deepEqual(buckets.get(notes.items[0].id).map(r=>r.id),[id(2)]);
  assert.deepEqual(notes.items[0].roots,[a,b]);
  assert.deepEqual(loose.items[0].roots,[]);
  assert.equal(new Set(other.items.map(i=>i.name)).size,3);
  const ids = [...sections.flatMap(s=>s.items).filter(i=>!i.roots),...[...buckets.values()].flat()].map(row=>row.id);
  assert.deepEqual(ids.sort(),rows.map(r=>r.id));
  assert.doesNotMatch(JSON.stringify(sections), /private-entry|chatgpt:project|01900000-0000-7000-8000-000000000098/);
});

test('live desktop database takes precedence over stale JSON, isolated scope and refresh', t => {
  const home=mkdtempSync(join(tmpdir(),'hub-layout-'));
  const file=join(home,'.codex-global-state.sqlite');
  const db=new DatabaseSync(file);
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true})});
  writeFileSync(join(home,'.codex-global-state.json'),JSON.stringify({'local-projects':{old:projects.a}}));
  db.exec('CREATE TABLE settings(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key))');
  const put=db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?,?)');
  for(const [key,v] of Object.entries(state)) put.run('global',key,JSON.stringify(v));
  const group = name => JSON.stringify({ account:{sections:[{id:'g',name,itemKeys:['codex:project:a']}] } });
  const key='sidebar-custom-sections-v3';
  put.run('first',key,group('Tasks'));
  const names=()=>organize(readDesktop(home),paths,rows).sections.map(s=>s.name);
  assert.equal(names()[0],'Tasks');
  put.run('first',key,group('Today'));
  assert.equal(names()[0],'Today');
  put.run('second',key,group('Another account'));
  assert.deepEqual(names(),['项目','其他历史目录']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM settings').get().n,5);
});

function macHome(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'hub-mac-layout-')));
  const home = join(temp, '.codex'), shared = join(temp, '.local/share/codex-project-layout');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform'), old = process.env.CODEX_HOME;
  t.after(() => {
    Object.defineProperty(process, 'platform', platform);
    if (old === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = old;
    rmSync(temp, {recursive:true, force:true});
  });
  t.mock.method(require('node:os'), 'homedir', () => temp);
  Object.defineProperty(process, 'platform', {value:'darwin'});
  process.env.CODEX_HOME = home;
  mkdirSync(join(home, 'sessions'), {recursive:true});
  mkdirSync(shared, {recursive:true});
  const save = doc => writeFileSync(join(shared, 'layout.json'), typeof doc === 'string' ? doc : JSON.stringify(doc));
  return { home, save };
}

test('Mac reads shared sections across accounts while preserving local projects, pins and resume roots', async t => {
  const { home, save } = macHome(t);
  const { getCatalog, historyPage } = require('../server/services/codex-projects');
  const { history } = require('../server/services/codex-history');
  const { launchOptions } = require('../server/services/codex-launch');
  const [first, second, empty, own] = ['day','night','blank','local'].map(dir => join(home,dir));
  for (const dir of [first,second,empty,own]) mkdirSync(dir);
  const db = new DatabaseSync(join(home,'.codex-global-state.sqlite'));
  db.exec('CREATE TABLE settings(scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key))');
  const put = db.prepare('INSERT INTO settings VALUES (?,?,?)');
  put.run('global','local-projects',JSON.stringify({
    own:{name:'Journal',rootPaths:[own]}, atlas:{name:'Sky',rootPaths:[first,second]}, draft:{name:'Draft',rootPaths:[empty]}
  }));
  put.run('global','project-order',JSON.stringify(['own','atlas','draft']));
  put.run('global','pinned-thread-ids',JSON.stringify([id(1)]));
  for (const key of ['one','two']) put.run(key,'sidebar-custom-sections-v3',JSON.stringify({
    account:{sections:[{id:key,name:'Private',itemKeys:['codex:project:own']}]}
  }));
  db.close();
  for (const [i,cwd] of [[1,own],[2,second]]) {
    const meta = {type:'session_meta', payload:{id:id(i),cwd,source:'cli'}};
    const entry = {type:'response_item', payload:{type:'message', role:'user',content:[{type:'input_text',text:'Observation'}]}};
    writeFileSync(join(home,'sessions','rollout-'+id(i)+'.jsonl'),[meta,entry].map(x=>JSON.stringify(x)).join('\n')+'\n');
  }
  const doc = { schemaVersion:1, source:'Windows', localProjects:{atlas:{name:'Foreign',rootPaths:['C:/foreign']}},
    layout:{ order:['pinned','custom:d','custom:a'], groups:{a:{name:'Sky maps'},d:{name:'Writing'}},
      itemLists:{a:['codex:project:atlas',thread(2),'codex:project:own'],d:['codex:project:draft']},
      projectOrder:['codex:project:atlas','codex:project:draft'], pinOrder:[id(2)], mixed:[thread(2)] } };
  save(doc);
  const { sections } = await getCatalog();
  assert.deepEqual(sections.slice(0,4).map(g=>g.name),['置顶','Writing','Sky maps','项目']);
  assert.equal(sections[0].items[0].id,id(1));
  assert.equal(sections[1].items[0].sessionCount,0);
  assert.equal((await launchOptions('codex', empty)).cwd,empty);
  const atlas = sections[2].items[0];
  assert.equal(atlas.name,'Sky');
  assert.deepEqual(atlas.roots,[first,second]);
  assert.deepEqual(sections[3].items.map(i=>i.name),['Journal']);
  assert.doesNotMatch(JSON.stringify(sections), /Private|Foreign|foreign/);
  const page = await historyPage({project:atlas.id},[]);
  assert.equal(page.total,1);
  const pick = page.sessions[0];
  assert.equal(pick.cwd,second);
  assert.equal((await history().preview(pick.cwd,pick.id)).messages[0].text,'Observation');
  assert.deepEqual(await launchOptions('codex',pick.cwd,pick.id),{cwd:second,resumeThreadId:id(2)});
  doc.layout.groups.a.name='Revised';
  save(doc);
  assert.equal((await getCatalog()).sections[2].name,'Revised');
});

test('Mac rejects outdated or malformed snapshots, isolates homes and leaves conflicts ungrouped', t => {
  const { home, save } = macHome(t);
  const native = { ...state, 'sidebar-custom-sections-v3':{ one:{
    sections:[{id:'solo',name:'Native',itemKeys:['codex:project:a']}]
  } } };
  const doc = {schemaVersion:1, source:'Windows', layout:{
    groups:{left:{name:'Maps'},right:{name:'Books'}}, order:['custom:left','custom:right'],
    itemLists:{left:['codex:project:a','codex:project:b'],right:['codex:project:b']},
    projectOrder:['codex:project:a','codex:project:b']
  }};
  const isolated = join(home,'another');
  mkdirSync(isolated);
  for (const dir of [home,isolated]) writeFileSync(join(dir,'.codex-global-state.json'),JSON.stringify(native));
  const sections = (dir=home) => organize(readDesktop(dir),paths,rows).sections;
  for (const bad of ['{', {...doc,schemaVersion:2}, {...doc,source:'other'},
    {...doc,layout:{...doc.layout,projectOrder:['codex:project:missing']}},
    {...doc,layout:{...doc.layout,itemLists:{left:null}}}]) {
    save(bad);
    assert.equal(sections()[0].name,'Native');
  }
  save(doc);
  assert.equal(sections(isolated)[0].name,'Native');
  const [maps,local] = sections();
  assert.equal(maps.name,'Maps');
  assert.deepEqual(maps.items.map(p=>p.name),['Atlas']);
  assert.deepEqual(local.items.map(p=>p.name),['Pages','Offline']);
  Object.defineProperty(process, 'platform', {value:'linux'});
  assert.equal(sections()[0].name,'Native');
});
