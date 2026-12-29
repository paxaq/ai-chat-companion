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
 bookmark:'M6 3h12v18l-6-4-6 4Z',
 face:'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M9 10h.01M15 10h.01M8.5 14.5q3.5 3 7 0',
 book:'M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5ZM4 20.5A2.5 2.5 0 0 0 6.5 21H20M8.5 8h7',
 menu:'M4 7h16M4 12h16M4 17h16'
}
const icon=name=>'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="'+icons[name]+'"/></svg>'
document.querySelectorAll('[data-icon]').forEach(el=>el.innerHTML=icon(el.dataset.icon))
$('#bars').innerHTML=[15,33,60,43,88,67,45,63,36,21,11].map((height,i)=>'<b style="height:'+height+'%;animation-delay:-'+(i*137)+'ms"></b>').join('')
const prefs={name:'',idle:90,mode:'casual',proactive:true,search:true,...JSON.parse(localStorage.getItem('companion.options')||'{}')}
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
let opener='',lastTrace=null,opening=0,armed=false,companion='听屿',human=false
// The companion's name appears in the dialogs' fixed text; it is whoever the server says it is.
const named=[]
for(const root of document.querySelectorAll('dialog')){
 const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT)
 for(let node;node=walker.nextNode();)if(node.data.includes('听屿'))named.push([node,node.data])
}
// human: the companion talks as a person (a character file on the server), not as an assistant.
function brand(){
 document.body.classList.toggle('human',human)
 document.title=human?companion:companion+' · AI 聊天伴侣'
 $('#brand').textContent=companion
 $('h1').textContent=human?companion:'今天，想聊点什么？'
 $('#message').placeholder=human?'发消息':'说点什么'
 $('footer').textContent=human?companion+' 的 AI 分身 · 说的话不代表本人':companion+'是 AI，回复可能有误'
 for(const [node,original] of named)node.data=original.replaceAll('听屿',companion)
}
const wait=ms=>new Promise(done=>setTimeout(done,ms))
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
  if(role==='assistant'&&!fragment)rich(div,content)
  else div.textContent=content
  log.append(div)
  if(fragment)parts[role]={node:div,entry:messages.at(-1),time:Date.now()}
 }
 if(!fragment)parts={}
 document.body.classList.add('started')
 log.hidden=false
 log.scrollTop=log.scrollHeight
}
// Replies that used web search cite sources as Markdown links; show them as real links.
function rich(node,text){
 text=text.replace(/\*\*/g,'')
 let last=0
 for(const m of text.matchAll(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g)){
  node.append(text.slice(last,m.index))
  const link=el('a',m[1])
  link.href=m[2];link.target='_blank';link.rel='noopener noreferrer'
  node.append(link)
  last=m.index+m[0].length
 }
 node.append(text.slice(last))
}
function update(){
 $('#hello').textContent=opener||(human?'':hints[prefs.mode])
 document.querySelectorAll('[data-mode]').forEach(el=>el.setAttribute('aria-pressed',el.dataset.mode===prefs.mode))
 const calling=phase==='off'?'开始语音聊天':phase==='pending'?'取消连接':'结束对话'
 $('#call').innerHTML=icon(phase==='off'?'mic':'end')+'<span>'+calling+'</span>'
 $('#call').title=calling
 $('#call').setAttribute('aria-label',calling)
 $('#call').classList.toggle('live',phase!=='off')
 document.body.classList.toggle('voice',phase!=='off')
 $('#call').disabled=!!request
 $('#composer').hidden=phase!=='off'
 $('#mute').hidden=phase!=='live'
 $('#mute').innerHTML=icon(muted?'mute':'mic')
 $('#mute').title=muted?'取消静音':'静音麦克风'
 $('#mute').setAttribute('aria-label',$('#mute').title)
 $('#send').disabled=!!request||!message.value.trim()
 $('#topic').disabled=!!request||phase==='pending'
 $('#voiceState').hidden=phase==='off'&&!request
 if(request)$('#voiceState').textContent=human?companion+' 正在输入…':'正在回复…'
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
 if(human||phase!=='live'||muted||!prefs.proactive||prefs.mode==='listen'||nudged||paused)return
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
  companion=r.name||companion;human=!!r.human;brand()
  if(current===opening&&!messages.length&&phase==='off'){
   // A person who thinks of you sends a message; an assistant offers a line to start from.
   if(human&&r.opener)add('assistant',r.opener)
   else opener=r.opener||''
   update()
  }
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
  send({...prefs,line:human?opener||'喂？':opener||(prefs.name?prefs.name+'，':'')+'你好，我是'+companion+'。'+(prefs.proactive?topic():hints[prefs.mode])})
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
$('#topicLink').onclick=$('#topic').onclick=()=>{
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
   lastTrace=r.trace
   // A person's reply comes as a few messages, each after the time it takes to type.
   for(const part of r.messages||[{text:r.answer,delay:0}]){
    if(part.delay)await wait(part.delay)
    if(task!==request)return
    add('assistant',part.text)
   }
   safety(r.safety)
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
 $('#name').value=prefs.name;$('#modeSelect').value=prefs.mode;$('#idle').value=prefs.idle;$('#proactive').checked=prefs.proactive;$('#search').checked=prefs.search
 $('#settings').showModal()
}
$('#config').onsubmit=ev=>{
 ev.preventDefault()
 prefs.name=$('#name').value.trim().replace(/[^\p{L} ·-]/gu,'')
 prefs.mode=$('#modeSelect').value;prefs.idle=Number($('#idle').value);prefs.proactive=$('#proactive').checked;prefs.search=$('#search').checked
 $('#settings').close();apply()
}
$('#privacy').onclick=()=>$('#info').showModal()
// Every menu entry opens a dialog; the menu closes first.
$('#menu').addEventListener('click',()=>$('#menu').hidePopover())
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
 $('#memoryHint').textContent=!m.enabled?'记忆已关闭。'+companion+'不会用到下面的内容，也不会记下新的。':empty?'还没有记下什么。聊上几句之后，'+companion+'整理出的要点会出现在这里。':'这些内容保存在运行'+companion+'的电脑上，聊天时相关的部分会发给模型。'
 $('#wipe').hidden=empty
 body.replaceChildren()
 if(m.profile)body.append(el('h3',companion+'眼中的你'),el('p',m.profile))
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
// Persona: name, manner, extra notes and voice. Stored on the server, so every device and the voice call share it.
function showPersona(r){
 const p=r.persona
 $('#personaName').value=p.name
 $('#personaCustom').value=p.custom
 $('#personaVoice').replaceChildren(...r.voices.map(v=>{const o=el('option',v[0].toUpperCase()+v.slice(1));o.value=v;return o}))
 $('#personaVoice').value=p.voice
 const legend=$('#personaStyles legend')
 $('#personaStyles').replaceChildren(legend,...r.styles.map(s=>{
  const label=el('label'),radio=el('input'),words=el('span')
  radio.type='radio';radio.name='style';radio.value=s.id;radio.checked=s.id===p.style
  words.append(el('b',s.label),el('small',s.text))
  label.append(radio,words)
  return label
 }))
}
// Reading a book together: which book, and how far the reader has got (so that nothing later is given away).
// Books are imported on the server's machine with `npm run import-book`.
let shelf=[]
function bookChoice(){
 const id=$('#bookList input:checked')?.value||''
 const book=shelf.find(b=>b.id===id)
 $('#bookProgress').hidden=!book
 if(!book)return null
 document.querySelectorAll('#book .unit').forEach(n=>n.textContent=book.unit)
 $('#bookUpTo').max=book.chapters
 $('#bookUpTo').disabled=$('#bookAll').checked
 return book
}
function showBooks(r){
 shelf=r.books
 const option=(id,title,note)=>{
  const label=el('label'),radio=el('input'),words=el('span')
  radio.type='radio';radio.name='book';radio.value=id;radio.checked=id===(r.reading?.id||'')
  radio.onchange=()=>{const b=bookChoice();if(b){$('#bookAll').checked=true;$('#bookUpTo').value=b.chapters;bookChoice()}}
  words.append(el('b',title),el('small',note))
  label.append(radio,words)
  return label
 }
 $('#bookList').replaceChildren($('#bookList legend'),option('','不共读','照常聊天'),...shelf.map(b=>option(b.id,'《'+b.title+'》','共 '+b.chapters+' '+b.unit+'，约 '+Math.round(b.chars/10000)+' 万字')))
 $('#bookHint').textContent=shelf.length?'聊到书里的内容时，它会去翻原文并说明出处。只设到读过的地方，它就不会剧透后面的情节。':'还没有导入书。在运行听屿的电脑上，进入项目目录运行 npm run import-book -- 文本文件 书名。'
 const total=shelf.find(b=>b.id===r.reading?.id)?.chapters
 $('#bookAll').checked=!r.reading||r.reading.upTo>=total
 $('#bookUpTo').value=r.reading?.upTo||''
 bookChoice()
}
$('#bookAll').onchange=bookChoice
$('#bookOpen').onclick=async()=>{
 try{showBooks(await post('/api/book',{op:'list'}));$('#book').showModal()}catch{notice('暂时无法读取书架。')}
}
$('#bookForm').onsubmit=async ev=>{
 ev.preventDefault()
 const book=bookChoice()
 const upTo=book&&!$('#bookAll').checked?Math.min(Math.max(Math.trunc($('#bookUpTo').value)||book.chapters,1),book.chapters):undefined
 try{
  const r=await post('/api/book',{op:'read',book:book?.id||'',upTo})
  $('#book').close()
  notice(r.reading?'开始共读《'+r.reading.title+'》'+(r.reading.upTo<r.reading.total?'，读到第 '+r.reading.upTo+' '+r.reading.unit+'。':'。'):'已停止共读。')
 }catch{notice('保存失败，请稍后再试。')}
}
$('#personaOpen').onclick=async()=>{
 try{showPersona(await post('/api/persona',{op:'get'}));$('#persona').showModal()}catch{notice('暂时无法读取人设。')}
}
$('#personaReset').onclick=()=>{
 $('#personaName').value='听屿';$('#personaCustom').value='';$('#personaVoice').value='marin'
 $('#personaStyles input[value=warm]').checked=true
}
$('#personaForm').onsubmit=async ev=>{
 ev.preventDefault()
 const persona={name:$('#personaName').value,style:$('#personaStyles input:checked')?.value,custom:$('#personaCustom').value,voice:$('#personaVoice').value}
 try{
  const r=await post('/api/persona',{op:'set',persona})
  companion=r.persona.name;brand()
  $('#persona').close();notice('人设已更新。')
 }catch{notice('保存失败，请稍后再试。')}
}
$('#xrayOpen').onclick=()=>{
 const body=$('#xrayBody'),t=lastTrace
 body.replaceChildren()
 if(!t)body.append(el('p','发一条文字消息后，这里会显示那一轮的上下文。'))
 else{
  const o=t.observation,list=el('dl')
  for(const [name,value] of [
   ['人设',t.persona],
   ...(t.book?[['共读','《'+t.book.title+'》'+(t.book.upTo<t.book.total?'，读到第 '+t.book.upTo+' '+t.book.unit:'，全书')],['原文片段',t.withoutPassages?'被平台内容过滤拦下，这一轮没有带原文':t.book.passages.length?(t.book.located?'':'（模型定位失败，仅按索引检索）\n')+t.book.passages.map(p=>p.heading+'：'+p.text+'…').join('\n'):'这一轮没有用到']]:[]),
   ...(t.human?[]:[['聊天方式',{casual:'随便聊聊',listen:'听我说',think:'理清思路'}[t.mode]]]),
   ...(t.mood?[['此刻的状态','心情 '+t.mood.valence+' · 精力 '+t.mood.energy+' · 对你 '+t.mood.warmth+'（-1 到 1）\n今天：'+t.mood.note+'\n这句话让它觉得：'+t.mood.feel],['这一轮的长度',t.mood.plan?t.mood.plan.count+' 条，每条不超过 '+t.mood.plan.chars+' 字':'不限（安全提示优先）']]:[]),
   ['联网查询',t.limited?'超出了模型部署的每分钟额度，这一轮没有联网':t.searched?'这一轮搜索了网络':t.search?'可用，这一轮没有用到':'未启用'],
   ['观察到的状态',o?o.tone+' · 需要'+o.need+' · 风险 '+o.risk+(o.source==='model'?'':'（未取得模型判断）'):'无'],
   ['取回的记忆',t.memories.length?t.memories.map(m=>m.text+'（相关度 '+m.sim+'）').join('\n'):t.memoryEnabled?'没有相关的记忆':'记忆已关闭'],
   ['还带上了',[t.profile&&'画像',t.episode&&'上次聊天的概括',t.summary&&'这次对话较早部分的摘要'].filter(Boolean).join('、')||'无'],
   ['对话原文',t.recentTurns+' 条'],
   ['提示词长度',t.instructionChars+' 字'+(t.tokens?.input?'，共 '+t.tokens.input+' token，其中 '+t.tokens.cached+' 来自缓存':'')],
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
