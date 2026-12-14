import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createChampionship } from "./racewall/championship.mjs";
import { createRaceControl } from "./racewall/control.mjs";
const [upstream,dir]=process.argv.slice(2).map(s=>path.resolve(s));
const { chromium }=createRequire(path.join(upstream,"package.json"))("playwright-core");
const tmp=mkdtempSync(path.join(tmpdir(),"race-results-ui-"));
const file=path.join(tmp,"state.json");
const now=()=>Date.now();
const league=createChampionship({file,now,saveFile:(p,d)=>writeFileSync(p,JSON.stringify(d))});
const at=now(),id="f".repeat(16);
const subjects=["a".repeat(43),"b".repeat(43),"c".repeat(43)];
const names=["霁月","南风"],numbers=["003","03"];
const rows=names.map((name,i)=>({peer:"test"+i,name,position:i+1,laps:5,timeS:501.61+i*6,bestLapMs:91569+i*4500,penaltyS:i*5,carNumber:numbers[i]}));
const parties=names.map((name,i)=>({id:rows[i].peer,samples:[-400,-220,0,160,300].map(n=>({sampleAt:at+n,trackS:480+n*.07,speedKmh:193-i*30,position:[n*.05,0,i*2+n*.025]}))}));
league.record({mode:"multiplayer",vehicle:"lc26",raceId:id,at,log:[{driver:rows[1].peer,at,s:491,reason:"赛道限制第 5 次 · 持续越界 6 秒"}],
  cases:[{id:"case1",at,drivers:parties,kind:"collision",flag:"yellow",zone:"MS03",detail:{closingMs:3},
    trace:{version:1,beforeAt:at-400,afterAt:at,drivers:parties}}],results:{id,final:true,rows}},
  {name:"雪邦周末 · 正赛",trackId:"sepang",sessionType:"race"},new Map(rows.map((d,i)=>[d.peer,{passIdentity:{subject:subjects[i]}}])));
const pass={lookup:req=>req.headers["test-role"]==="steward"?{name:"裁判",csrf:"ui-test"}:null,authorized:async session=>!!session,
  authenticatedDriver:async req=>{const subject=subjects[Number(req.headers["test-role"])];return subject?{subject}:null;}};
let registry;
const server=createServer(async(req,res)=>{
  const url=new URL(req.url,"http://127.0.0.1");
  if(await registry.manage(req,res,url,{web:true}))return;
  const pathName=url.pathname.replace(/^\/race-control\//,"/control/").replace(/\/$/,"/index.html");
  if(!/^\/(control|results)\/[\w.-]+$/.test(pathName)){res.writeHead(404).end();return;}
  try{res.writeHead(200,{"content-type":pathName.endsWith(".mjs")?"text/javascript":pathName.endsWith(".css")?"text/css":"text/html; charset=utf-8"}).end(readFileSync(path.join(dir,"web",pathName)));}
  catch{res.end();}
});
await new Promise(ok=>server.listen(0,"127.0.0.1",ok));
const origin="http://127.0.0.1:"+server.address().port;
registry=createRaceControl({file,publicOrigin:origin,pass,now});
const browser=await chromium.launch({channel:"chrome",headless:true,args:["--no-proxy-server"]});
const errors=[];
const open=async(role,route,width=1100)=>{
  const page=await browser.newPage({viewport:{width,height:860},extraHTTPHeaders:{"test-role":role}});
  page.on("pageerror",e=>errors.push(e.message));page.on("dialog",d=>d.accept());
  page.setDefaultTimeout(8000);
  await page.goto(origin+route);
  return page;
};
const fits=async page=>assert(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1));
const photo=async(page,loc,name)=>{await fits(page); await page.locator(loc).screenshot({path:path.join(dir,"results-"+name+".png")});};
try {
  const auth=(route,role,options={})=>fetch(origin+route,{...options,headers:{"test-role":role,origin,"content-type":"application/json",...options.headers}});
  const mine="/api/race/my-results",ctl="/api/racecontrol?league=";
  assert.equal((await auth(mine,"guest")).status,401);
  assert.equal((await auth(ctl,"0")).status,401);
  assert.equal((await auth(ctl,"steward",{method:"POST",body:"{}"})).status,403);
  assert.equal((await auth(mine,"0",{method:"POST",headers:{origin:"https://wrong.invalid"},body:"{}"})).status,403);
  assert.equal((await auth(mine,"2",{method:"POST",body:JSON.stringify({race:id,text:"错误账户"})})).status,403);
  const driver=await open("1","/results/",390);
  await driver.fill("#reason","第 3 圈在 491 米处停车，请核对黄旗。");
  await driver.click("#appeal button");
  await driver.waitForSelector("#reply:not(:empty)");
  assert.match(await driver.innerText("#reply"),/已提交/);
  await photo(driver,"main","driver");
  const outsider=await auth(mine,"0").then(r=>r.text());
  assert(!outsider.includes("黄旗") && !outsider.includes("赛道限制第 5 次"));
  const admin=await open("steward","/race-control/");
  await admin.click("#league > summary");
  await admin.waitForSelector("#league-inbox button");
  await admin.click("#league > details:first-of-type > summary");
  await admin.fill("#league-name","雪邦揭幕战");
  await admin.fill("#league-date","2027-01-10T16:00");
  await admin.click("#league-save");
  await admin.waitForSelector("#league-calendar button");
  await admin.fill("#league-classification input:first-of-type >> nth=0","白浪车队");
  await admin.locator("#league-classification input").nth(1).fill("白浪车队");
  await admin.selectOption("#league-select-round",{index:1});
  await admin.click("#league-score button");
  await admin.waitForSelector("#league-unscore button");
  assert.match(await admin.innerText("#league-teams"),/43/);
  await admin.click("#league-inbox button");
  await admin.waitForSelector("#league-reviews[open] #league-review-list li");
  assert.equal(await admin.inputValue("#league-review-driver"),"1");
  await admin.selectOption("#league-decision","amended");
  await admin.fill("#league-adjustment","-2");
  await admin.fill("#league-response","核实遥测，调整分站积分。");
  await admin.click("#league-review button");
  await admin.waitForFunction(()=>document.getElementById("league-teams")?.innerText.includes("41"));
  await admin.getByText("事故回放与裁判记录",{exact:true}).click();
  const slider=admin.locator("#league-evidence input[type=range]");
  await slider.press("Home");
  const sample=await admin.innerText("#league-evidence output");
  await slider.press("ArrowRight");
  assert.notEqual(await admin.innerText("#league-evidence output"),sample);
  await admin.locator("#league-evidence button").click();
  await admin.waitForFunction(()=>document.querySelector("#league-evidence button")?.textContent==="回放");
  await photo(admin,"#league","stewards");
  await admin.setViewportSize({width:390,height:830});
  await fits(admin);
  await driver.click("#reload");
  await driver.waitForSelector("#reviews li:nth-child(2)");
  assert.match(await driver.innerText("#reviews"),/调整分站积分/);
  assert.match(await driver.innerText("#stats"),/16/);
  assert(!await driver.locator("#appeal").isVisible());
  await fits(driver);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,driver:"03",appeal:"private",pointsBefore:43,pointsAfter:41,viewport:[390,1100],evidence:"scrub and play"}));
} catch(e){
  console.log(errors);
  for(const ctx of browser.contexts())for(const page of ctx.pages())console.log((await page.innerText("body")).slice(-550));
  throw e;
} finally {
  await browser.close();server.closeAllConnections();server.close();rmSync(tmp,{recursive:true,force:true});
}
