import './island.js'
import {connect} from './voice.js'
const $=s=>document.querySelector(s)
const icons={
 wave:'M2 10v4m4-8v12m4-15v18m4-15v12m4-10v8m4-6v4',
 plus:'M12 4v16M4 12h16',
 settings:'M4 6h5m5 0h6M4 18h7m5 0h4M9 6a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0M11 18a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0',
 chat:'M4 17Q-2 4 12 3C25 3 25 21 12 21L8 20L3 21ZM8 11.8h.1m3.9 0h.1m3.9 0h.1',
 heart:'M12 21L3.5 12C-2 4 7 0 12 7C17 0 26 4 20.5 12Z',
 bulb:'M9 18h6M10 21h4M9 15C9 13 5 12 5 8a7 6.5 0 1 1 14 0c0 4-4 5-4 7Z',
 mic:'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 11a7 7 0 0 0 14 0M12 18v4M9 22h6',
 mute:'M3 3l18 18M9 5a3 3 0 0 1 6 0v6M5 11a7 7 0 0 0 12 6M12 18v4M9 22h6',
 shuffle:'M3 6h3c5 0 7 12 12 12h3m-3-3 3 3-3 3M3 18h3q2 0 4-3m4-6q2-3 4-3h3m-3-3 3 3-3 3',
 send:'M12 20V4M5 11l7-7 7 7',
 end:'M6 6h12v12H6Z',
 bookmark:'M6 3h12v18l-6-4-6 4Z'
}
const icon=name=>'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="'+icons[name]+'"/></svg>'
document.querySelectorAll('[data-icon]').forEach(el=>el.innerHTML=icon(el.dataset.icon))
$('#bars').innerHTML=[15,33,60,43,88,67,45,63,36,21,11].map((height,i)=>'<b style="height:'+height+'%;animation-delay:-'+(i*137)+'ms"></b>').join('')
const prefs={name:'',idle:90,mode:'casual',proactive:true,...JSON.parse(localStorage.getItem('companion.options')||'{}')}
const save=()=>localStorage.setItem('companion.options',JSON.stringify(prefs))
const hints={casual:'聊聊生活里的小事，或是心里放不下的事。',listen:'慢慢说，我会先听你讲，不急着给建议。',think:'从最困扰你的那一点说起，我们一起理一理。'}
const topics={
 casual:['最近有没有一件不起眼的小事，让你心情变好？','如果明天完全属于你，你想怎么过？','有没有一道菜，会让你立刻想起某个人？','最近听到的一首歌，让你想到了什么？','如果周末可以坐火车去一个地方，你想去哪儿？','你最近发现了什么想分享的新鲜事？'],
 listen:['如果愿意，可以从今天最想说的那句话开始。','最近有什么事总在心里打转吗？','此刻的心情，如果用天气来形容，会是什么样？','最近有没有哪个瞬间，你希望有人懂你？'],
 think:['最近有什么一直拿不定主意的事吗？','如果这周只解决一件事，你会选哪件？','眼下的事情里，你最想先弄清楚哪一点？','你希望接下来发生什么变化？']
}
let previous=''
function topic(){
 const list=topics[prefs.mode].filter(t=>t!==previous)
 previous=list[Math.floor(Math.random()*list.length)]
 return previous
}
let messages=[],voice,phase='off',generation=0,request,muted=false,parts={}
// opener: something the server suggests asking about. lastTrace: what the last text turn was built from.
let opener='',lastTrace=null,opening=0,armed=false
async function post(path,data,signal){
 const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),signal})
 if(!r.ok)throw Error()
 return r.json()
}
function el(tag,text,name){
 const node=document.createElement(tag)
 if(text)node.textContent=text
 if(name)node.className=name
 return node
}
let idleTimer,topicTimer,clock,animation,startedAt,noticeTimer,nudged=false,paused=false
const log=$('#log'),message=$('#message')
function notice(text){
 clearTimeout(noticeTimer)
 $('#notice').textContent=text
 noticeTimer=setTimeout(()=>$('#notice').textContent='',6500)
}
function add(role,content,fragment=false){
 const prior=parts[role]
 if(fragment&&prior&&Date.now()-prior.time<1800){
  prior.entry.content+=content
  prior.node.textContent=prior.entry.content
  prior.time=Date.now()
 }else{
  if(!content.trim())return
  messages.push({role,content})
  const div=document.createElement('div')
  div.className=role
  div.textContent=content
  log.append(div)
  if(fragment)parts[role]={node:div,entry:messages.at(-1),time:Date.now()}
 }
 if(!fragment)parts={}
 document.body.classList.add('started')
 log.hidden=false
 log.scrollTop=log.scrollHeight
}
function update(){
 $('#hello').textContent=opener||hints[prefs.mode]
 document.querySelectorAll('[data-mode]').forEach(el=>el.setAttribute('aria-pressed',el.dataset.mode===prefs.mode))
 $('#call').innerHTML=phase==='off'?icon('mic')+'开始语音聊天':icon('end')+(phase==='pending'?'取消连接':'结束对话')
 $('#call').classList.toggle('live',phase!=='off')
 $('#call').disabled=!!request
 $('#composer').hidden=phase!=='off'
 $('#mute').hidden=phase!=='live'
 $('#mute').innerHTML=icon(muted?'mute':'mic')
 $('#mute').title=muted?'取消静音':'静音麦克风'
 $('#mute').setAttribute('aria-label',$('#mute').title)
 message.readOnly=!!request
 $('#send').disabled=!!request||!message.value.trim()
 $('#topic').disabled=!!request||phase==='pending'
 $('#voiceState').hidden=phase==='off'&&!request
 if(request)$('#voiceState').textContent='正在回复…'
 if(phase==='pending')$('#voiceState').textContent='正在连接…'
 if(phase==='live')tick()
}
function tick(){
 const s=Math.floor((Date.now()-startedAt)/1000)
 $('#voiceState').textContent=(muted?'麦克风已静音':'语音已连接')+' · '+[Math.floor(s/60),s%60].map(v=>String(v).padStart(2,'0')).join(':')
}
function animate(){
 $('#bars').classList.add('speaking')
 clearTimeout(animation)
 animation=setTimeout(()=>$('#bars').classList.remove('speaking'),400)
}
function send(data){voice?.update(JSON.stringify(data))}
function schedule(){
 clearTimeout(topicTimer)
 if(phase!=='live'||muted||!prefs.proactive||prefs.mode==='listen'||nudged||paused)return
 topicTimer=setTimeout(()=>{
  if($('dialog[open]'))return
  nudged=true
  send({line:prefs.mode==='think'?'要不要一起看看，哪部分是你能掌控的？':'如果想换个话题，'+topic()})
 },18000)
}
function activity(){
 if(phase!=='live')return
 clearTimeout(idleTimer)
 idleTimer=setTimeout(()=>stop('一段时间没有互动，语音已断开。'),prefs.idle*1000)
 send({interaction:true,idle:prefs.idle})
}
function stop(reason){
 generation++
 clearTimeout(idleTimer);clearTimeout(topicTimer);clearInterval(clock)
 phase='off';muted=false;paused=false;nudged=false
 voice?.stop();voice=null
 parts={}
 update()
 if(reason)notice(reason)
}
// A page load or a new conversation: the server closes the previous one and may suggest an opener.
async function begin(){
 const current=++opening
 opener=''
 try{
  const r=await post('/api/open',prefs)
  if(current===opening&&!messages.length&&phase==='off'){opener=r.opener||'';update()}
 }catch{}
}
// Help information shown once per conversation when the server sees signs of crisis.
function safety(info){
 if(!info||log.querySelector('.safety'))return
 const card=el('aside','','safety')
 card.setAttribute('role','note')
 card.append(el('strong',info.title),...info.lines.map(line=>el('p',line)),el('p',info.note,'note'))
 log.append(card)
 document.body.classList.add('started')
 log.hidden=false
 log.scrollTop=log.scrollHeight
}
function event(type,delta,m){
 if(type==='session.started'){
  phase='live';startedAt=Date.now();clock=setInterval(tick,1000);update();activity()
  send({...prefs,line:opener||(prefs.name?prefs.name+'，':'')+'你好，我是听屿。'+(prefs.proactive?topic():hints[prefs.mode])})
  opener=''
  schedule()
 }else if(type==='session.idle')stop('无互动，语音已断开。')
 else if(type==='safety')safety(m.safety)
 else if(type==='session.filtered')stop('这段对话触发了平台的内容限制，语音已断开。')
 else if(type==='talk')animate()
 else if(type.includes('transcript')&&delta){
  const user=type.includes('input')
  add(user?'user':'assistant',delta,true)
  if(user&&/[\p{L}\p{N}]/u.test(delta)){
   activity();nudged=false
   paused=/等一下|安静|别说|暂停|不想聊|先等等|quiet|wait/i.test(parts.user?.entry.content||'')
  }
  if(delta.trim())schedule()
 }
}
$('#connect').onclick=async()=>{
 $('#consent').close()
 const current=++generation
 phase='pending';update()
 try{
  const v=await connect((type,d)=>{if(current===generation)event(type,d)},ready=>{
   if(current===generation)stop(ready?'语音已断开。':'连接失败，请检查麦克风权限、网络和 Azure 配置。')
  })
  if(current===generation)voice=v
  else v?.stop()
 }catch{if(current===generation)stop('浏览器无法开启语音，请使用本机或受信任的 HTTPS 页面。')}
}
$('#call').onclick=()=>phase==='off'?$('#consent').showModal():stop('语音已结束。')
$('#mute').onclick=()=>{muted=!muted;voice.mute(muted);schedule();update()}
$('#topic').onclick=()=>{
 const line=topic()
 if(phase==='live'){paused=false;nudged=false;send({line});schedule()}
 else add('assistant',line)
}
message.oninput=update
$('#composer').onsubmit=async ev=>{
 ev.preventDefault()
 const content=message.value.trim()
 if(request||!content||phase!=='off')return
 add('user',content);message.value='';opener=''
 const task=request=new AbortController()
 update()
 try{
  const r=await post('/api/chat',{...prefs,message:content},task.signal)
  if(task===request){
   add('assistant',r.answer);safety(r.safety);lastTrace=r.trace
   if(r.suggestBreak)notice('已经聊了一个小时了，要不要起来活动一下？')
  }
 }catch{
  if(task===request){
   messages.pop();log.lastChild.remove()
   if(!messages.length){log.hidden=true;document.body.classList.remove('started')}
   message.value=content;notice('暂时无法回复，请检查网络或 Azure 配置后重试。')
  }
 }finally{if(task===request){request=null;update();message.focus()}}
}
function apply(){
 save();update()
 if(phase==='live'){send(prefs);activity();schedule()}
}
document.querySelectorAll('[data-mode]').forEach(el=>el.onclick=()=>{prefs.mode=el.dataset.mode;apply();if(messages.length)notice(hints[prefs.mode])})
$('#prefs').onclick=()=>{
 $('#name').value=prefs.name;$('#idle').value=prefs.idle;$('#proactive').checked=prefs.proactive
 $('#settings').showModal()
}
$('#config').onsubmit=ev=>{
 ev.preventDefault()
 prefs.name=$('#name').value.trim().replace(/[^\p{L} ·-]/gu,'')
 prefs.idle=Number($('#idle').value);prefs.proactive=$('#proactive').checked
 $('#settings').close();apply()
}
$('#privacy').onclick=()=>$('#info').showModal()
$('.mark').ariaHidden='true'
document.querySelectorAll('.cancel').forEach(b=>b.onclick=()=>b.closest('dialog').close())
$('#reset').onclick=()=>{if(messages.length||phase!=='off'||message.value)$('#confirm').showModal();else message.focus()}
$('#clear').onclick=()=>{
 $('#confirm').close();request?.abort();request=null
 messages=[];log.replaceChildren();log.hidden=true;message.value=''
 document.body.classList.remove('started')
 stop();notice('已开始新对话。');begin()
}
document.addEventListener('pointerdown',activity)
document.addEventListener('keydown',activity)
window.onpagehide=()=>{stop();navigator.sendBeacon('/api/close',new Blob(['{}'],{type:'application/json'}))}
const kinds={fact:'事实',preference:'偏好',event:'事件',feeling:'心情'}
function when(time){
 const days=Math.floor((Date.now()-time)/864e5)
 return days<1?'今天':days<2?'昨天':days<14?days+'天前':Math.floor(days/7)+'周前'
}
function showMemory(m){
 const body=$('#memoryBody'),empty=!m.profile&&!m.memories.length&&!m.followups.length&&!m.episodes.length
 $('#memoryOn').checked=m.enabled
 $('#memoryHint').textContent=!m.enabled?'记忆已关闭。听屿不会用到下面的内容，也不会记下新的。':empty?'还没有记下什么。聊上几句之后，听屿整理出的要点会出现在这里。':'这些内容保存在这台电脑上，聊天时相关的部分会发给模型。'
 $('#wipe').hidden=empty
 body.replaceChildren()
 if(m.profile)body.append(el('h3','听屿眼中的你'),el('p',m.profile))
 const section=(title,items,label)=>{
  if(!items.length)return
  const list=el('ul')
  for(const item of items){
   const row=el('li'),remove=el('button','×')
   remove.title='删除'
   remove.setAttribute('aria-label','删除：'+label(item))
   remove.onclick=()=>memoryOp({op:'remove',id:item.id})
   row.append(el('span',label(item)),remove)
   list.append(row)
  }
  body.append(el('h3',title),list)
 }
 section('记下的要点',m.memories,i=>kinds[i.kind]+' · '+i.text+'（'+when(i.updatedAt)+'）')
 section('之后想问起的事',m.followups,i=>i.text)
 section('聊过的',m.episodes,i=>i.summary+'（'+when(i.endedAt)+'）')
}
async function memoryOp(data){
 try{showMemory(await post('/api/memory',data))}catch{$('#memoryHint').textContent='暂时无法读取记忆，请稍后再试。'}
}
function disarm(){armed=false;$('#wipe').textContent='全部清除'}
$('#memoryOpen').onclick=()=>{disarm();$('#memoryBody').replaceChildren();$('#memory').showModal();memoryOp({op:'list'})}
$('#memoryOn').onchange=ev=>memoryOp({op:'enable',enabled:ev.target.checked})
// Clearing everything takes two clicks.
$('#wipe').onclick=()=>{
 if(!armed){armed=true;$('#wipe').textContent='确认清除全部记忆';return}
 disarm();memoryOp({op:'wipe'})
}
$('#xrayOpen').onclick=()=>{
 const body=$('#xrayBody'),t=lastTrace
 body.replaceChildren()
 if(!t)body.append(el('p','发一条文字消息后，这里会显示那一轮的上下文。'))
 else{
  const o=t.observation,list=el('dl')
  for(const [name,value] of [
   ['聊天方式',{casual:'随便聊聊',listen:'听我说',think:'理清思路'}[t.mode]],
   ['观察到的状态',o?o.tone+' · 需要'+o.need+' · 风险 '+o.risk+(o.source==='model'?'':'（未取得模型判断）'):'无'],
   ['取回的记忆',t.memories.length?t.memories.map(m=>m.text+'（相关度 '+m.sim+'）').join('\n'):t.memoryEnabled?'没有相关的记忆':'记忆已关闭'],
   ['还带上了',[t.profile&&'画像',t.episode&&'上次聊天的概括',t.summary&&'这次对话较早部分的摘要'].filter(Boolean).join('、')||'无'],
   ['对话原文',t.recentTurns+' 条'],
   ['提示词长度',t.instructionChars+' 字'],
   ['耗时','观察与检索 '+t.ms.prepare+' 毫秒，回复 '+t.ms.reply+' 毫秒'],
   ...(t.blocked?[['平台过滤','这一轮的回复被平台的内容过滤拦截，显示的是预设文案']]:[])
  ])list.append(el('dt',name),el('dd',value))
  body.append(list)
 }
 $('#xray').showModal()
}
document.onvisibilitychange=()=>{if(document.hidden&&phase!=='off')stop('页面切至后台，语音已断开。')}
update()
begin()
