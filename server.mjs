import https from 'node:https'
import http from 'node:http'
import {randomBytes} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import WS,{WebSocketServer} from 'ws'
import {createLLM} from './core/llm.mjs'
import {createStore} from './core/store.mjs'
import {createSimilarity} from './core/similarity.mjs'
import {createMemory} from './core/memory.mjs'
import {createCompanion} from './core/companion.mjs'
import {preferenceLine,cleanName,modeOf} from './core/context.mjs'
import {personaOptions} from './core/persona.mjs'
import {createLibrary} from './core/book.mjs'
import {loadCharacter} from './core/character.mjs'
try{process.loadEnvFile(process.env.HOME+'/.config/personal-lab/.env')}catch{}
const e=process.env,port=Number(e.PORT||4174),lan=e.COMPANION_HOST
const host=lan||'127.0.0.1'
const dir=e.HOME+'/.config/ai-chat-companion/'
const token=randomBytes(20).toString('hex')
const server=lan?https.createServer({key:await readFile(dir+'key.pem'),cert:await readFile(dir+'cert.pem')}):http.createServer()
const llm=createLLM({baseUrl:e.AZURE_OPENAI_BASE_URL||'',key:e.AZURE_OPENAI_API_KEY||'',model:e.AZURE_OPENAI_LUNA_DEPLOYMENT,embeddingModel:e.AZURE_OPENAI_EMBEDDING_DEPLOYMENT})
const library=createLibrary({dir:e.COMPANION_BOOKS||dir+'books',embed:llm.embed})
const character=await loadCharacter(e.COMPANION_CHARACTER||dir+'character.json')
async function make(file){
 const store=await createStore(file)
 return createCompanion({store,llm,library,character,memory:createMemory({store,llm,similarity:createSimilarity({embed:llm.embed})})})
}
// Without a character there is one user and one companion. With one, anyone may talk to that person, so each
// visitor (a cookie) gets a conversation and a memory of their own, in a file of their own.
const single=character?null:await make(e.COMPANION_DATA||dir+'memory.json')
const peopleDir=e.COMPANION_PEOPLE||(e.COMPANION_DATA?e.COMPANION_DATA+'.people/':dir+'people/')
const people=new Map()
const visitor=req=>req.headers.cookie?.match(/(?:^|; )visitor=([0-9a-f]{24})(?:;|$)/)?.[1]
// Resolves to the caller's companion, or to null for a visitor who has not loaded the page yet.
function companionFor(req){
 if(single)return single
 const id=visitor(req)
 if(!id)return null
 let entry=people.get(id)
 if(!entry){
  people.set(id,entry={companion:make(peopleDir+id+'.json'),used:0})
  // Kept in memory for the 200 most recent visitors; an older one is closed, which writes its memory.
  if(people.size>200){
   const [oldest,old]=[...people].sort((a,b)=>a[1].used-b[1].used)[0]
   people.delete(oldest)
   old.companion.then(c=>c.close(),()=>{})
  }
 }
 entry.used=Date.now()
 return entry.companion
}
function valid(req){
 return (lan?[host]:[host,'localhost']).includes(req.headers.host?.split(':')[0])&&
 req.headers.origin===(lan?'https://':'http://')+req.headers.host&&req.headers.host.endsWith(':'+port)
}
const authorized=req=>!lan||req.headers.cookie?.split('; ').includes('companion='+token)
const prefs=data=>({name:cleanName(data?.name),mode:modeOf(data),search:data?.search!==false})
// Every API call is a same-origin JSON POST. A thrown number is the HTTP status to answer with.
const api={
 '/api/open':(data,signal,companion)=>companion.open(prefs(data)),
 '/api/close':(data,signal,companion)=>{companion.close();return {}},
 '/api/chat':(data,signal,companion)=>{
  const message=typeof data?.message==='string'?data.message.trim().slice(0,1500):''
  if(!message)throw 400
  return companion.reply(message,prefs(data),{signal})
 },
 '/api/persona':async(data,signal,companion)=>{
  if(data?.op==='set')await companion.setPersona(data.persona)
  else if(data?.op!=='get')throw 400
  return {persona:companion.persona(),...personaOptions}
 },
 '/api/book':async(data,signal,companion)=>{
  if(data?.op==='read')await companion.setReading({book:data.book,upTo:data.upTo})
  else if(data?.op!=='list')throw 400
  return companion.books()
 },
 '/api/memory':async(data,signal,companion)=>{
  if(data?.op==='remove'&&typeof data.id==='string')await companion.remove(data.id)
  else if(data?.op==='wipe')await companion.wipe()
  else if(data?.op==='enable')await companion.setEnabled(data.enabled===true)
  else if(data?.op!=='list')throw 400
  return companion.list()
 }
}
async function call(req,res){
 if(!valid(req)||!req.headers['content-type']?.startsWith('application/json'))return res.writeHead(403).end()
 const abort=new AbortController()
 res.on('close',()=>abort.abort())
 try{
  let raw=''
  req.setEncoding('utf8')
  for await(const chunk of req){raw+=chunk;if(raw.length>8000)throw 413}
  const companion=await companionFor(req)
  if(!companion)throw 403
  const result=await api[req.url](raw?JSON.parse(raw):{},abort.signal,companion)
  res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(result))
 }catch(err){
  if(!res.headersSent)res.writeHead(typeof err==='number'?err:err instanceof SyntaxError?400:502).end()
 }
}
server.on('request',async(req,res)=>{
 res.setHeader('Cache-Control','no-store')
 res.setHeader('Permissions-Policy','camera=(), microphone=(self)')
 res.setHeader('Referrer-Policy','no-referrer')
 res.setHeader('X-Frame-Options','DENY')
 if(lan&&req.url==='/join/'+token)return res.writeHead(303,{'Set-Cookie':'companion='+token+'; Path=/; Secure; HttpOnly; SameSite=Strict',Location:'/'}).end()
 if(!authorized(req))return res.writeHead(403).end()
 if(req.method==='POST'&&Object.hasOwn(api,req.url))return call(req,res)
 const p=req.url.split('?')[0]
 if(!['/','/app.js','/style.css','/voice.js'].includes(p))return res.writeHead(404).end()
 // A first page load makes the browser a visitor.
 if(p==='/'&&character&&!visitor(req))res.setHeader('Set-Cookie','visitor='+randomBytes(12).toString('hex')+'; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict'+(lan?'; Secure':''))
 res.setHeader('Content-Type',({"/":"text/html","/style.css":"text/css"}[p]||'text/javascript')+'; charset=utf-8')
 res.end(await readFile(new URL('./web'+(p==='/'?'/index.html':p),import.meta.url)))
})
const hub=new WebSocketServer({noServer:true,maxPayload:65536})
// One call at a time, whoever is calling: the live deployment has room for one.
server.on('upgrade',async(req,socket,head)=>{
 if(req.url!='/voice'||!valid(req)||!authorized(req)||hub.clients.size)return socket.destroy()
 const companion=await Promise.resolve(companionFor(req)).catch(()=>null)
 if(!companion||hub.clients.size)return socket.destroy()
 hub.handleUpgrade(req,socket,head,client=>hub.emit('connection',client,companion))
})
hub.on('connection',(client,companion)=>{
 if(!e.AZURE_OPENAI_API_KEY||!e.AZURE_OPENAI_LIVE_WS_URL)return client.close(1011)
 const live=new WS(e.AZURE_OPENAI_LIVE_WS_URL,{headers:{'api-key':e.AZURE_OPENAI_API_KEY},handshakeTimeout:10000})
 let i=0,ready=false,idleTimer,idleSeconds=90,search=true
 function close(){client.close();live.terminate()}
 const timer=setTimeout(close,20*60*1000)
 function resetIdle(){
  clearTimeout(idleTimer)
  idleTimer=setTimeout(()=>{
   if(client.readyState===1)client.send(JSON.stringify({type:'session.idle'}))
   close()
  },idleSeconds*1000+2000)
 }
 function send(type,fields){if(live.readyState===1)live.send(JSON.stringify({type:'session.'+type,event_id:'e'+ ++i,...fields}))}
 // instructions steer the live model, thinking is silent context, commentary is spoken. Each is capped at 500 tokens.
 const append=(kind,content,delegation_id=null)=>send(kind+'.append',{delegation_id,content})
 // The live model starts with the same memory and conversation context a text turn gets.
 live.on('open',()=>companion.voiceStart().then(instructions=>send('start',{session:{model:e.AZURE_OPENAI_LIVE_DEPLOYMENT,instructions,audio:{output:{voice:companion.persona().voice}},delegation:{type:'client'}}}),close))
 client.on('message',(d,binary)=>{
  if(!ready)return
  if(binary&&d.length%2===0)return send('input_audio.append',{audio:d.toString('base64')})
  let data
  try{data=JSON.parse(d.toString())}catch{return}
  if(data?.interaction===true){
   if([30,60,90,120,180,300].includes(data.idle))idleSeconds=data.idle
   resetIdle()
  }
  // A person is not switched between chat modes.
  if(data?.mode){search=data.search!==false;if(!character)append('instructions','最新聊天偏好：'+preferenceLine(data))}
  if(typeof data?.line==='string'&&data.line)append('commentary',data.line.slice(0,120))
 })
 live.on('message',data=>{
  const m=JSON.parse(data)
  // Only an error before the session starts is fatal; a rejected append must not end the call.
  if(m.type==='error'){console.warn('Live',m.error?.code);if(!ready)close();return}
  if(m.type==='session.started'){ready=true;resetIdle()}
  if(m.type==='session.closed'&&m.reason==='content'&&client.readyState===1)client.send(JSON.stringify({type:'session.filtered'}))
  if(m.type==='session.input_transcript.delta'&&/[\p{L}\p{N}]/u.test(m.delta||''))resetIdle()
  // The live model handed a request to its backend: the text model answers it (memory, web search), and the result is said aloud.
  if(m.type==='session.delegation.created'&&m.delegation?.target==='client')companion.voiceDelegate({search}).then(text=>append('commentary',text,m.delegation.id),()=>{})
  // Each finished user turn goes through the observer and memory; the results reach the live model mid-call.
  const role={'session.input_transcript.delta':'user','session.output_transcript.delta':'assistant'}[m.type]
  if(role)companion.voiceDelta(role,m.delta||'')?.then(hint=>{
   if(hint?.thinking)append('thinking',hint.thinking)
   if(hint?.directive)append('instructions',hint.directive)
   if(hint?.safety&&client.readyState===1)client.send(JSON.stringify({type:'safety',safety:hint.safety}))
  },()=>{})
  if(m.type==='session.output_audio.delta')client.send(Buffer.from(m.delta||m.audio,'base64'))
  else if(ready&&/started|transcript.delta/.test(m.type))client.send(JSON.stringify({type:m.type,delta:m.delta}))
 })
 live.on('error',()=>client.close(1011))
 live.on('close',()=>client.close())
 client.on('error',()=>client.terminate())
 client.on('close',()=>{clearTimeout(timer);clearTimeout(idleTimer);live.terminate();companion.voiceEnd()})
})
server.listen(port,host,()=>console.log(lan?'https://'+host+':'+port+'/join/'+token:'http://127.0.0.1:'+port))
// On shutdown, give the conversation in progress a few seconds to be written into memory.
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{
 for(const client of hub.clients)client.close()
 const open=await Promise.all(single?[single]:[...people.values()].map(entry=>entry.companion.catch(()=>null)))
 for(const companion of open)companion?.close()
 await Promise.race([Promise.all(open.map(companion=>companion?.idle())),new Promise(done=>setTimeout(done,8000))])
 process.exit(0)
})
