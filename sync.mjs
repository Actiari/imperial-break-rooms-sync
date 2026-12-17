import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
const origin='https://imperialbreakrooms.pages.dev';
const repository='Actiari/imperial-break-rooms-sync';
export const gameGuildId='DZhvDqIOQSeL_9n8Bo3o3g';
export const guildSyncPaused=false;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export async function requestJson(url,init={},options={}){
  const {attempts=3,fetcher=fetch,wait=sleep,timeoutMs=15000}=options;
  for(let attempt=0;attempt<attempts;attempt++){
    let response;
    try{response=await fetcher(url,{...init,signal:AbortSignal.timeout(timeoutMs)});}catch{
      if(attempt+1===attempts)throw new Error('Upstream connection failed');
      await wait(1000*2**attempt);continue;
    }
    if(response.ok)return response.json();
    const transient=response.status===408||response.status===429||response.status>=500;
    const header=response.headers.get('Retry-After'),retry=header&&/^\d+$/.test(header)?Number(header)*1000:header?Date.parse(header)-Date.now():0;
    const delay=Math.max(1000*2**attempt,Number.isFinite(retry)?retry:0);
    if(!transient||attempt+1===attempts||delay>60000)throw new Error('Upstream request failed: HTTP '+response.status);
    await wait(delay);
  }
  throw new Error('Upstream connection failed');
}
const leagues=['CARBONITE','BRONZIUM','CHROMIUM','AURODIUM','KYBER'];
// Raid units the tracker asked for, as [stars, gear, relic, zeta bits]. Units the player has not unlocked are left out.
// The game stores relic tiers two higher than shown (1 is locked, 2 is relic 0) and skill tiers as an index into the skill's upgrade list.
export function raidUnits(roster,wanted){
  if(!Array.isArray(roster)||!wanted||typeof wanted!=='object')return null;
  const units={};
  for(const u of roster){
    const id=String(u?.definitionId??'').split(':')[0];if(!Object.hasOwn(wanted,id))continue;
    const tiers=new Map((u.skill??[]).map(s=>[s.id,Number(s.tier)]));
    units[id]=[Number(u.currentRarity)||0,Number(u.currentTier)||0,Math.max(0,(Number(u.relic?.currentTier)||0)-2),wanted[id].reduce((bits,[skill,tier],i)=>tiers.get(skill)>=tier?bits|1<<i:bits,0)];
  }
  return units;
}
export function rosterSnapshot(raw,profiles,now=Date.now(),glUnits=new Set(),wantedRaid=null){
  const guild=raw.guild??raw,profile=guild.profile;
  if(profile?.id!==gameGuildId||!Array.isArray(guild.member)||guild.member.length!==Number(profile.memberCount)||guild.member.length<1||guild.member.length>50)throw new Error('Incomplete guild profile');
  const members=guild.member.map(m=>{
    const p=profiles.get(m.playerId)??m;
    if(p.playerId!==m.playerId||!/^\d{9}$/.test(String(p.allyCode)))throw new Error('Player identity unavailable');
    const joined=Number(m.guildJoinTime),active=Number(m.lastActivityTime);
    const owned=Array.isArray(p.rosterUnit)?[...new Set(p.rosterUnit.map(u=>String(u?.definitionId??'').split(':')[0]).filter(id=>glUnits.has(id)))]:null;
    const raid=raidUnits(p.rosterUnit,wantedRaid);
    return {...(owned?{gls:owned}:{}),...(raid?{raid}:{}),playerId:m.playerId,name:m.playerName,allyCode:String(p.allyCode),gp:Number(m.galacticPower),joined:joined>0?new Date(joined*1000).toISOString().slice(0,10):null,lastActive:active>0?new Date(active).toISOString():null,portrait:/^PLAYERPORTRAIT_[A-Z0-9_]{1,80}$/.test(String(m.playerPortrait??''))?m.playerPortrait:null,league:leagues.includes(m.leagueId)?m.leagueId:null};
  });
  return {guildId:profile.id,memberCount:members.length,fetchedAt:now,members,source:{ticketResetAt:(()=>{const value=Number(guild.nextChallengesRefresh??guild.nextChallengeRefresh);return Number.isFinite(value)&&value>0?(value<1e12?value*1000:value):null;})(),recentRaidResult:guild.recentRaidResult??[],recentTerritoryWarResult:guild.recentTerritoryWarResult??[],guildEventTracker:profile.guildEventTracker??[],memberActivity:guild.member.map(m=>({playerId:m.playerId,memberContribution:m.memberContribution??[],seasonStatus:m.seasonStatus??[]}))}};
}
async function idToken(){
  const target=new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);target.searchParams.set('audience',origin);
  const data=await requestJson(target,{headers:{Authorization:'Bearer '+process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}});if(typeof data.value!=='string')throw new Error('Runner identity unavailable');return data.value;
}
async function tracker(path,body){
  const token=await idToken();return requestJson(origin+'/api/sync/'+path,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)},{attempts:path==='claim'?1:3,timeoutMs:30000});
}
const artName=/^(vanity|charui)_[a-z0-9_]{1,80}$/;
const png=bytes=>bytes.length>8&&bytes.length<=300000&&bytes[0]===0x89&&bytes[1]===0x50&&bytes[2]===0x4e&&bytes[3]===0x47;
// Portrait and frame images the site is missing, extracted from the game's own asset files with the swgoh-utils
// asset extractor. Failures here never fail the guild sync; the site asks again on a later run.
export async function extractArt(names,{assetVersion,fetchAsset,send}){
  let saved=0,missing=0;
  for(const icon of names.filter(n=>artName.test(n)).slice(0,60)){
    let bytes=null;
    try{bytes=await fetchAsset(icon,assetVersion);}catch{}
    if(bytes&&png(bytes)){await send({icon,png:Buffer.from(bytes).toString('base64')});saved++;}
    else{await send({icon,failed:true});missing++;}
  }
  return {saved,missing};
}
// Galactic Legend unit IDs: the tracker's list plus any the swgoh-utils game-data unit list tags as Galactic Legends.
const unitId=/^[A-Z0-9_]{2,40}$/;
export async function galacticLegends(fromTracker,fetcher=fetch){
  const ids=new Set((Array.isArray(fromTracker)?fromTracker:[]).filter(id=>typeof id==='string'&&unitId.test(id))),icons={};
  try{
    const r=await fetcher('https://raw.githubusercontent.com/swgoh-utils/gamedata/main/units.json.br',{signal:AbortSignal.timeout(30000)});
    if(r.ok){const {brotliDecompressSync}=await import('node:zlib');const units=JSON.parse(brotliDecompressSync(Buffer.from(await r.arrayBuffer())).toString()).data??[];for(const u of units)if(Array.isArray(u?.categoryId)&&u.categoryId.includes('galactic_legend')&&unitId.test(String(u.baseId))){ids.add(u.baseId);const i=/^tex\.(charui_[a-z0-9_]{1,80})$/.exec(String(u.thumbnailName??''))?.[1];if(i&&(u.forceAlignment===2||u.forceAlignment===3))icons[u.baseId]={i,s:u.forceAlignment};}}
  }catch{}
  return Object.assign(ids,{icons});
}
async function comlink(endpoint,payload){
  return requestJson('http://127.0.0.1:3500/'+endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({payload,enums:false})},{timeoutMs:45000});
}
export async function main(){
  if(guildSyncPaused){console.log('Guild connection paused pending the new guild. Saved tracker data is retained.');return;}
  if(process.env.GITHUB_REPOSITORY!==repository||process.env.GITHUB_REF!=='refs/heads/main'||process.env.SYNC_VISIBILITY!=='public')throw new Error('Public repository required');
  const work=await tracker('claim',{});if(!work){console.log('No guild update due.');return;}
  let started=false;
  try{
    if(work.guildId!==gameGuildId)throw new Error('Tracker guild configuration does not match the new guild');
    const start=spawnSync('docker',['run','-d','--name','swgoh-comlink','--env','APP_NAME=ibr-guild-tracker','-p','127.0.0.1:3500:3000','ghcr.io/swgoh-utils/swgoh-comlink:latest'],{stdio:'pipe',timeout:180000});if(start.status!==0)throw new Error('Comlink startup failed');started=true;
    let ready=false;for(let i=0;i<36;i++){try{const r=await fetch('http://127.0.0.1:3500/enums',{signal:AbortSignal.timeout(3000)});if(r.ok){ready=true;break;}}catch{}await sleep(3000);}if(!ready)throw new Error('Comlink startup timed out');
    const raw=await comlink('guild',{guildId:work.guildId,includeRecentGuildActivityInfo:true}),guild=raw.guild??raw;
    if(guild.profile?.id!==work.guildId||!Array.isArray(guild.member)||guild.member.length>50)throw new Error('Unexpected guild response');
    const profiles=new Map();let cursor=0;
    await Promise.all(Array.from({length:3},async()=>{while(cursor<guild.member.length){const m=guild.member[cursor++];const rawPlayer=await comlink('player',{playerId:m.playerId}),p=rawPlayer.player??rawPlayer;profiles.set(m.playerId,p);await sleep(150);}}));
    const legends=await galacticLegends(work.gls),snapshot={...rosterSnapshot(raw,profiles,Date.now(),legends,work.raidUnits),glIcons:legends.icons};await tracker('complete',{lease:work.lease,snapshot});console.log('Guild update completed. Members: '+snapshot.memberCount);
    if(Array.isArray(work.art)&&work.art.length){
      let extractor=false;
      try{
        const meta=await comlink('metadata',{}),assetVersion=Number(meta.assetVersion);
        if(!Number.isInteger(assetVersion)||assetVersion<=0)throw new Error('Asset version unavailable');
        const run=spawnSync('docker',['run','-d','--name','swgoh-ae2','-p','127.0.0.1:3200:8080','ghcr.io/swgoh-utils/swgoh-ae2:latest'],{stdio:'pipe',timeout:240000});if(run.status!==0)throw new Error('Asset extractor startup failed');extractor=true;
        let up=false;for(let i=0;i<40;i++){try{const r=await fetch('http://127.0.0.1:3200/swagger/index.html',{signal:AbortSignal.timeout(3000)});if(r.status<500){up=true;break;}}catch{}await sleep(3000);}if(!up)throw new Error('Asset extractor startup timed out');
        const fetchAsset=async(icon,version)=>{const r=await fetch('http://127.0.0.1:3200/Asset/single?assetName='+encodeURIComponent(icon)+'&version='+version,{signal:AbortSignal.timeout(60000)});return r.ok?new Uint8Array(await r.arrayBuffer()):null;};
        const result=await extractArt(work.art,{assetVersion,fetchAsset,send:body=>tracker('art',body)});
        console.log('Portrait art: '+result.saved+' saved, '+result.missing+' not found');
      }catch(error){console.log('Portrait art skipped: '+error.message);}
      finally{if(extractor)spawnSync('docker',['rm','-f','swgoh-ae2'],{stdio:'ignore',timeout:15000});}
    }
  }catch(error){try{await tracker('complete',{lease:work.lease,failed:true});}catch{}throw error;
  }finally{if(started)spawnSync('docker',['rm','-f','swgoh-comlink'],{stdio:'ignore',timeout:15000});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error(error.message);process.exitCode=1;});

