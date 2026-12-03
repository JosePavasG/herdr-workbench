const fs = require('fs');
const vm = require('vm');
const assert = require('node:assert/strict');
const nodePath = require('node:path');
const repo = nodePath.resolve(__dirname, '..');
const path = nodePath.join(repo, 'mods/workbench-spaces');
let connections = [];
const element = () => {
 const calls=[];
 const proxy=new Proxy({calls},{get(target,key){if(key==='calls')return calls;return (...args)=>{if(key==='when'){if(args[0])args[1](proxy);}else calls.push({key,args});return proxy;};}});
 return proxy;
};
const cx = {View:class{},div:element,h_flex:element,v_flex:element,svg:file=>{const e=element();e.calls.push({key:'asset',args:[file]});return e;},image:file=>{const e=element();e.calls.push({key:'asset',args:[file]});return e;},machines:()=>connections};
vm.createContext(cx);
const code=fs.readFileSync(path+'/main.js','utf8').replace(/^import .*;\n/gm,'').replace('export default class Spaces','class Spaces').replace(/^export /gm,'');
vm.runInContext(code+'\nglobalThis.Spaces=Spaces;',cx);
const view=new cx.Spaces();view.mascots={};
const callsOf=e=>e.calls.flatMap(c=>[c,...(c.key==='child'?callsOf(c.args[0]):[])]);
connections=[{name:'remote-host',layout:'ready'}];
for(const [machine,logo] of [[null,'apple'],['remote-host','windows']]){
 for(const status of ['working','blocked','done','idle',null]){
  const w={id:logo+'-'+status,status,machine};
  const el=view.avatar(w,'Example',{chrome:'#1d303d',foreground:'#e6edf1',ansi1:'#e08b80',ansi3:'#e8c878',ansi5:'#d1a4c3',blocked:'#e08b80',done:'#9ebc99'});
  const calls=callsOf(el);
  const loops=calls.filter(c=>c.key==='loop');
  assert.equal(loops.length,status==='working'||status==='blocked'?1:0);
  const sprites=calls.filter(c=>c.key==='asset').map(c=>c.args[0]);
  for(const file of sprites)assert.ok(fs.existsSync(nodePath.join(repo, file)),file);
  assert.equal(sprites.some(f=>f.endsWith('/alert.svg')),status==='blocked');
  assert.equal(sprites.some(f=>f.endsWith('/check.svg')),status==='done');
  assert.ok(sprites.some(f=>f.includes('/'+logo+'-')),logo);
 }
}
for(const status of ['working','blocked','done','idle',null]){
 connections=[{name:'offline-host',layout:'unavailable'}];
 assert.equal(view.mascotState({machine:'offline-host',status}),'offline');
 connections=[{name:'online-host',layout:'ready'}];
 assert.equal(view.mascotState({machine:'online-host',status}),status??'neutral');
}
console.log('Passed: 10 logo/state combinations, badge and motion mapping, assets, and offline precedence.');
