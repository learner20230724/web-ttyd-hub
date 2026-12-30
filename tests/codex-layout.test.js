const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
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
