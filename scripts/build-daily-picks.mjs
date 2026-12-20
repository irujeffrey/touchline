import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';

const data = JSON.parse(await readFile('site/data.json', 'utf8'));
const day = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit'
}).format(new Date());

let existing = null;
try { existing = JSON.parse(await readFile('site/pick-of-day.json', 'utf8')); } catch {}
if (!existing) {
  try { existing = JSON.parse(await readFile(`site/pick-history/${day}.json`, 'utf8')); } catch {}
}
const preserveExisting = existing?.day === day && process.env.FORCE_DAILY_PICK !== 'true';
if (preserveExisting) console.log(`Pick of the Day for ${day} already exists; preserving the published daily selection.`);

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
function poisson(lambda) {
  const values = []; let total = 0;
  for (let k = 0; k <= 10; k++) {
    let factorial = 1; for (let i = 2; i <= k; i++) factorial *= i;
    const p = Math.exp(-lambda) * Math.pow(lambda, k) / factorial;
    values.push(p); total += p;
  }
  return values.map(p => p / total);
}
function outcome(prob) {
  return [{label:'Home win',prob:prob.home},{label:'Draw',prob:prob.draw},{label:'Away win',prob:prob.away}].sort((a,b)=>b.prob-a.prob);
}
function buildContext(match, matches) {
  const history = matches.filter(m => m.competition.code === match.competition.code && m.status === 'FINISHED' &&
    new Date(m.utcDate) < new Date(match.utcDate) &&
    Number.isFinite(m.score?.fullTime?.home) && Number.isFinite(m.score?.fullTime?.away))
    .sort((a,b)=>new Date(a.utcDate)-new Date(b.utcDate));
  if (history.length < 10) return null;
  const hAvg=history.reduce((s,m)=>s+m.score.fullTime.home,0)/history.length;
  const aAvg=history.reduce((s,m)=>s+m.score.fullTime.away,0)/history.length;
  const drawRate=history.filter(m=>m.score.fullTime.home===m.score.fullTime.away).length/history.length;
  const ratings=new Map(), played=new Map(), rating=id=>ratings.has(id)?ratings.get(id):1500;
  for(const m of history){
    const h=m.homeTeam.id,a=m.awayTeam.id,hr=rating(h),ar=rating(a);
    const expected=1/(1+Math.pow(10,(ar-hr-55)/400));
    const actual=m.score.fullTime.home>m.score.fullTime.away?1:m.score.fullTime.home===m.score.fullTime.away?.5:0;
    const margin=Math.abs(m.score.fullTime.home-m.score.fullTime.away);
    const k=20*(1+Math.min(.8,Math.log1p(margin)*.16)),change=k*(actual-expected);
    ratings.set(h,hr+change);ratings.set(a,ar-change);
    played.set(h,(played.get(h)||0)+1);played.set(a,(played.get(a)||0)+1);
  }
  return {history,hAvg,aAvg,drawRate,ratings,played};
}
function estimate(match, context) {
  if(!context)return null;
  const h=match.homeTeam.id,a=match.awayTeam.id;
  const homeHistory=context.history.filter(m=>m.homeTeam.id===h||m.awayTeam.id===h).slice(-8);
  const awayHistory=context.history.filter(m=>m.homeTeam.id===a||m.awayTeam.id===a).slice(-8);
  const average=(games,teamId,venue,side,prior)=>{
    let selected=games.filter(m=>venue==='any'||((m.homeTeam.id===teamId)===(venue==='home')));
    if(selected.length<3)selected=games;
    if(!selected.length)return prior;
    let weighted=0,weightTotal=0;
    selected.forEach((m,index)=>{
      const isHome=m.homeTeam.id===teamId;
      const scored=side==='for'?m.score.fullTime[isHome?'home':'away']:m.score.fullTime[isHome?'away':'home'];
      const weight=index+1;weighted+=scored*weight;weightTotal+=weight;
    });
    return (weighted+prior*3)/(weightTotal+3);
  };
  const homeAttack=average(homeHistory,h,'home','for',context.hAvg);
  const homeDefense=average(homeHistory,h,'home','against',context.aAvg);
  const awayAttack=average(awayHistory,a,'away','for',context.aAvg);
  const awayDefense=average(awayHistory,a,'away','against',context.hAvg);
  const lambdaHome=clamp(Math.sqrt(Math.max(.05,homeAttack*awayDefense)),.2,3.8);
  const lambdaAway=clamp(Math.sqrt(Math.max(.05,awayAttack*homeDefense)),.2,3.5);
  const ph=poisson(lambdaHome),pa=poisson(lambdaAway),poissonProb={home:0,draw:0,away:0};
  ph.forEach((x,i)=>pa.forEach((y,j)=>{if(i>j)poissonProb.home+=x*y;else if(i===j)poissonProb.draw+=x*y;else poissonProb.away+=x*y}));
  const hr=context.ratings.has(h)?context.ratings.get(h):1500,ar=context.ratings.has(a)?context.ratings.get(a):1500;
  const noDrawHome=1/(1+Math.pow(10,(ar-hr-55)/400));
  const eloDraw=clamp(context.drawRate*Math.exp(-Math.abs(hr-ar)/900),.12,.35);
  const eloProb={home:noDrawHome*(1-eloDraw),draw:eloDraw,away:(1-noDrawHome)*(1-eloDraw)};
  const blended={home:.65*poissonProb.home+.35*eloProb.home,draw:.65*poissonProb.draw+.35*eloProb.draw,away:.65*poissonProb.away+.35*eloProb.away};
  const best=outcome(blended)[0],second=outcome(blended)[1];
  const agrees=outcome(poissonProb)[0].label===outcome(eloProb)[0].label;
  const homeGames=context.played.get(h)||0,awayGames=context.played.get(a)||0;
  const margin=best.prob-second.prob,eligible=homeGames>=5&&awayGames>=5&&agrees&&best.prob>=.60&&margin>=.08;
  const team=best.label==='Home win'?match.homeTeam.name:best.label==='Away win'?match.awayTeam.name:'Draw';
  return {label:best.label,team,pct:Math.round(best.prob*100),margin:Math.round(margin*100),eligible,homeGames,awayGames};
}

const now = new Date();
const fixtures=(data.matches||[]).filter(m=>['SCHEDULED','TIMED'].includes(m.status)&&new Date(m.utcDate)>now&&
  new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Lagos',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(m.utcDate))===day);
const finished=(data.matches||[]).filter(m=>m.status==='FINISHED'&&Number.isFinite(m.score?.fullTime?.home)&&Number.isFinite(m.score?.fullTime?.away));
const contexts=new Map();
for(const fixture of fixtures) if(!contexts.has(fixture.competition.code)) contexts.set(fixture.competition.code,buildContext(fixture,finished));
const picks=fixtures.map(match=>({match,prediction:estimate(match,contexts.get(match.competition.code))}))
  .filter(x=>x.prediction?.eligible)
  .sort((a,b)=>b.prediction.pct-a.prediction.pct||b.prediction.margin-a.prediction.margin)
  .map(({match:m,prediction:p})=>({
    matchId:m.id,homeId:m.homeTeam.id,awayId:m.awayTeam.id,
    home:m.homeTeam.shortName||m.homeTeam.name,away:m.awayTeam.shortName||m.awayTeam.name,
    competition:m.competition.name,kickoff:m.utcDate,label:p.label,team:p.team,pct:p.pct
  }));
const calculated={day,generatedAt:new Date().toISOString(),dataUpdatedAt:data.updatedAt,fixturesChecked:fixtures.length,picks,bestPick:picks[0]||null};
const output=preserveExisting?existing:calculated;
await writeFile('site/pick-of-day.json',JSON.stringify(output,null,2)+'\n');

const historyDir='site/pick-history';
await mkdir(historyDir,{recursive:true});
const archivePath=`${historyDir}/${day}.json`;
try { await readFile(archivePath,'utf8'); }
catch { await writeFile(archivePath,JSON.stringify(output,null,2)+'\n'); }

function shiftDay(value,offset){
  const date=new Date(value+'T12:00:00Z');date.setUTCDate(date.getUTCDate()+offset);
  return date.toISOString().slice(0,10);
}
function grade(pick){
  const match=(data.matches||[]).find(m=>pick.matchId!=null?String(m.id)===String(pick.matchId):((m.homeTeam.shortName||m.homeTeam.name)===pick.home&&(m.awayTeam.shortName||m.awayTeam.name)===pick.away&&m.utcDate===pick.kickoff));
  if(!match||match.status!=='FINISHED'||!Number.isFinite(match.score?.fullTime?.home)||!Number.isFinite(match.score?.fullTime?.away))
    return {status:'PENDING',score:match&&Number.isFinite(match.score?.fullTime?.home)?`${match.score.fullTime.home}–${match.score.fullTime.away}`:null};
  const h=match.score.fullTime.home,a=match.score.fullTime.away;
  const outcome=h>a?'Home win':h===a?'Draw':'Away win';
  return {status:outcome===pick.label?'WON':'LOST',score:`${h}–${a}`};
}
const history=[];
for(let offset=7;offset>=0;offset--){
  const historyDay=shiftDay(day,-offset);
  let archived;
  try{archived=JSON.parse(await readFile(`${historyDir}/${historyDay}.json`,'utf8'));}
  catch{continue;}
  history.push({
    day:historyDay,generatedAt:archived.generatedAt,fixturesChecked:archived.fixturesChecked||0,
    picks:(archived.picks||[]).map(p=>({...p,...grade(p)})),
    bestPick:(archived.bestPick||archived.picks?.[0])?{...(archived.bestPick||archived.picks[0]),...grade(archived.bestPick||archived.picks[0])}:null
  });
}
await writeFile('site/pick-history.json',JSON.stringify({updatedAt:new Date().toISOString(),days:history},null,2)+'\n');
console.log(`Generated shared Pick history for ${history.length} archived days; current Pick of the Day: ${output.picks?.length||0} picks.`);
