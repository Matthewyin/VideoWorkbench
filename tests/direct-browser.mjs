import assert from "node:assert/strict";
import fs from "node:fs";
import { isolatedFilm } from "./managed-fixture.mjs";

const out=process.env.WORKBENCH_QA_DIR;
assert.ok(out && process.env.HOME===out+"/home" && process.env.TMPDIR===out+"/tmp/" && process.env.WORKBENCH_TEST_LOCK_DIR===out+"/locks");
const {chromium}=await import(process.env.WORKBENCH_PLAYWRIGHT);
const browser=await chromium.launch({channel:"chrome",headless:true,args:["--disable-background-networking"]});
const errors=[];
async function launch(f,scenario,expected){
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  await page.route("**/*",r=>r.request().url().startsWith(f.base+"/")?r.continue():r.abort());
  page.on("pageerror",err=>errors.push(err.message));
  try{
    await page.goto(f.base);
    await page.locator("#navSlate").click();
    await page.locator('#newHost option[value="codex"]').waitFor({state:"attached"});
    await page.locator('[data-launch-mode="direct"]').click();
    await page.locator("#newSkill").selectOption("scenic-history-video");
    await page.locator("#newBrief").fill("隔离景点立项");
    await page.locator("summary").filter({hasText:"高级立项参数"}).click();
    await page.locator("#optSlug").fill("desktop");
    const [res]=await Promise.all([page.waitForResponse(r=>r.url().endsWith("/api/projects/launch")&&r.request().method()==="POST"),
      page.locator("#launchFilmBtn").click()]);
    const payload=res.request().postDataJSON();
    assert.equal(payload.mode,"direct");
    assert.equal(payload.skill,"scenic-history-video");
    const body=await res.json(),calls=f.calls();
    console.log(scenario,res.status(),"启动",calls.length,"含提示",calls.some(c=>c.args.includes("--prompt")),"任务",f.jobs().map(j=>j.status));
    assert.equal(res.status(),expected,JSON.stringify(body));
    if(expected===409){
      await page.locator("#slateFeedback").filter({hasText:"工作区"}).waitFor();
      await page.locator("#slateFeedback").scrollIntoViewIfNeeded();
      assert.equal(calls.length,0);
      assert.ok(!f.app.db.getSession("desktop"));
      assert.ok(!fs.existsSync(f.tmp+"/travel/projects/desktop"));
      assert.ok(!f.jobs().some(j=>j.status==="unknown"));
    }else{
      assert.equal(calls.length,1);
      const {args}=calls[0];
      assert.equal(args[args.indexOf("--worktree")+1],scenario==="mapped"?"mirror":"original");
      assert.equal(f.app.db.getSession("desktop").sessionId,body.sessionId);
      await page.locator("#wbUsage").waitFor({state:"attached"});
    }
    await page.screenshot({path:out+"/"+scenario+".png"});
    return body;
  }finally{await page.close();}
}

try{
  for(const mapped of [false,true]){
    const f=await isolatedFilm({managed:false,legacy:true,gate:false,fault:"structured"});
    try{
      const root=f.tmp+"/travel",path=f.tmp+"/foreign/travel";
      fs.mkdirSync(path,{recursive:true});
      const original={worktreeId:"original",hostId:"local",isArchived:false,path:root};
      const mirror={...original,path,worktreeId:"mirror"};
      if(!mapped){
        f.trees([mirror]);
        await launch(f,"foreign",409);
        f.trees([{...original,isArchived:true}]);
        await launch(f,"archived",409);
        f.trees([original]);
      }else{
        process.env.WORKBENCH_DEFAULT_ROOTS=JSON.stringify([{path:root,kind:"travel",external:true,worktreeId:"mirror"}]);
        f.trees([mirror]);
        await f.start();
      }
      const r=await launch(f,mapped?"mapped":"parent",200);
      await f.start();
      assert.equal((await f.req("../desktop/session/message",{text:"核对原片"})).code,200);
      assert.deepEqual(f.calls().map(c=>c.args[1]),["launch","send"]);
      assert.equal(f.calls()[1].args[2],r.sessionId);
      console.log("重启后仅向原目标续发一次");
    }finally{await f.close();}
  }
  assert.deepEqual(errors,[]);
}finally{await browser.close();}
