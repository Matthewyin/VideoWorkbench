// 只在原生 Home 或项目主控侧聊本人上下文预检。此入口不发送、不关闭、不接受会话参数。
import fs from "node:fs";
import path from "node:path";
import {createRooms} from "../server/rooms.mjs";
import {openWorkbenchDb} from "../server/db.mjs";
import {scanAllProjects} from "../server/scanner.mjs";
import {createUsageReader} from "../server/usage.mjs";

const dataDir=process.env.WORKBENCH_DATA_DIR || path.resolve(import.meta.dirname,"../.data");
let db;
try {
  const input=JSON.parse(fs.readFileSync(0,"utf8"));
  if(!fs.existsSync(path.join(dataDir,"workbench.db")) || !["plan","home-final"].includes(input.action) ||
      Object.keys(input).some(k=>!["slug","action","task","stamp"].includes(k))) throw Error();
  db=openWorkbenchDb(dataDir);
  const list=scanAllProjects({db:{...db,saveProjectSnapshot(){}}}).detailsBySlug;
  const p=list.get(input.slug);
  if(!p || p.readOnlyLegacy || p.cachedOffline)throw Error();
  const rooms=createRooms({db,projects:()=>[...list.values()],usage:createUsageReader(),
    orcaBin:"/Applications/Orca.app/Contents/Resources/bin/orca"});
  const result=input.action==="plan"?await rooms.plan(p,input.task):await rooms.confirmHome(p,input.stamp);
  console.log(JSON.stringify(result));
}catch(e){
  console.error(e.dispatchStatus?e.message:"无法确认本机库或项目归属，禁止投递");
  process.exitCode=1;
}finally{db?.close();}
