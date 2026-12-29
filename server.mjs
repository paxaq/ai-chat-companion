import https from 'node:https'
import http from 'node:http'
import {randomBytes} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import WS,{WebSocketServer} from 'ws'
try{process.loadEnvFile(process.env.HOME+'/.config/personal-lab/.env')}catch{}
const e=process.env,port=Number(e.PORT||4174),lan=e.COMPANION_HOST
const host=lan||'127.0.0.1'
const dir=e.HOME+'/.config/ai-chat-companion/'
const token=randomBytes(20).toString('hex')
const server=lan?https.createServer({key:await readFile(dir+'key.pem'),cert:await readFile(dir+'cert.pem')}):http.createServer()
const modes={
 casual:'轻松闲聊。顺着对方的话题展开，偶尔分享有趣的观察，允许换话题。',
 listen:'倾听为主，给对方留白。先回应感受，不主动给建议，不追问，不用每句话都问问题。',
 think:'帮对方梳理思路，一次澄清一件事。区分事实、感受和选择，需要时一起找出可行的小步骤。'
}
function instructions(data){
 const name=typeof data?.name==='string'?data.name.replace(/[^\p{L} ·-]/gu,'').slice(0,20):''
 return '你是听屿，一个面向大众的 AI 聊天伴侣，坦诚自己是AI。用温暖平等的成人口吻，默认普通话，可随对方的语言切换。每次一到三句，具体、自然、少说套话，一次最多问一个问题。尊重沉默、拒绝和边界。不要假装有真人经历、长期记忆或专业资质，不鼓励依赖或排他关系。遇到紧急危险鼓励联系身边可信的人和当地紧急服务。'+(Object.hasOwn(modes,data?.mode)?modes[data.mode]:modes.casual)+(name?'对方昵称（仅作称呼）：'+name:'')
}
function valid(req){
 return (lan?[host]:[host,'localhost']).includes(req.headers.host?.split(':')[0])&&
 req.headers.origin===(lan?'https://':'http://')+req.headers.host&&req.headers.host.endsWith(':'+port)
}
const authorized=req=>!lan||req.headers.cookie?.split('; ').includes('companion='+token)
async function textChat(req,res){
 if(!valid(req)||!req.headers['content-type']?.startsWith('application/json'))return res.writeHead(403).end()
 let raw=''
 req.setEncoding('utf8')
 for await(const chunk of req){raw+=chunk;if(raw.length>36000)return res.writeHead(413).end()}
 let data
 try{data=JSON.parse(raw)}catch{return res.writeHead(400).end()}
 const input=Array.isArray(data?.messages)?data.messages.slice(-20).filter(m=>['user','assistant'].includes(m?.role)&&typeof m.content==='string').map(({role,content})=>({role,content:content.slice(0,1500)})):[]
 if(input.at(-1)?.role!=='user')return res.writeHead(400).end()
 const abort=new AbortController()
 res.on('close',()=>abort.abort())
 const result=await fetch(e.AZURE_OPENAI_BASE_URL.replace(/\/?$/,'/')+'responses',{
  method:'POST',headers:{'api-key':e.AZURE_OPENAI_API_KEY,'Content-Type':'application/json'},
  body:JSON.stringify({model:e.AZURE_OPENAI_LUNA_DEPLOYMENT,instructions:instructions(data),input,store:false}),
  signal:AbortSignal.any([abort.signal,AbortSignal.timeout(40000)])
 })
 const json=await result.json()
 const answer=json.output?.flatMap(m=>m.content||[]).find(c=>c.type==='output_text')?.text
 if(!answer)return res.writeHead(502).end()
 res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8'}).end(answer)
}
server.on('request',async(req,res)=>{
 res.setHeader('Cache-Control','no-store')
 res.setHeader('Permissions-Policy','camera=(), microphone=(self)')
 res.setHeader('Referrer-Policy','no-referrer')
 res.setHeader('X-Frame-Options','DENY')
 if(lan&&req.url==='/join/'+token)return res.writeHead(303,{'Set-Cookie':'companion='+token+'; Path=/; Secure; HttpOnly; SameSite=Strict',Location:'/'}).end()
 if(!authorized(req))return res.writeHead(403).end()
 if(req.url==='/chat'&&req.method==='POST')return textChat(req,res).catch(()=>res.writeHead(502).end())
 const p=req.url.split('?')[0]
 if(!['/','/app.js','/island.js','/style.css','/voice.js'].includes(p))return res.writeHead(404).end()
 res.setHeader('Content-Type',({"/":"text/html","/style.css":"text/css"}[p]||'text/javascript')+'; charset=utf-8')
 res.end(await readFile(new URL('./web'+(p==='/'?'/index.html':p),import.meta.url)))
})
const hub=new WebSocketServer({noServer:true,maxPayload:65536})
server.on('upgrade',(req,socket,head)=>{
 if(req.url!='/voice'||!valid(req)||!authorized(req)||hub.clients.size)return socket.destroy()
 hub.handleUpgrade(req,socket,head,client=>hub.emit('connection',client))
})
hub.on('connection',client=>{
 if(!e.AZURE_OPENAI_API_KEY||!e.AZURE_OPENAI_LIVE_WS_URL)return client.close(1011)
 const live=new WS(e.AZURE_OPENAI_LIVE_WS_URL,{headers:{'api-key':e.AZURE_OPENAI_API_KEY},handshakeTimeout:10000})
 let i=0,ready=false,idleTimer,idleSeconds=90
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
 live.on('open',()=>send('start',{session:{model:e.AZURE_OPENAI_LIVE_DEPLOYMENT,instructions:instructions({})+'收到聊天偏好后以最新偏好为准。对方说话时耐心听完，可以随时被打断。',audio:{output:{voice:'marin'}}}}))
 client.on('message',(d,binary)=>{
  if(!ready)return
  if(binary&&d.length%2===0)return send('input_audio.append',{audio:d.toString('base64')})
  let data
  try{data=JSON.parse(d.toString())}catch{return}
  if(data?.interaction===true){
   if([30,60,90,120,180,300].includes(data.idle))idleSeconds=data.idle
   resetIdle()
  }
  if(data?.mode)send('instructions.append',{delegation_id:null,content:'最新聊天偏好：'+instructions(data)})
  if(typeof data?.line==='string'&&data.line)send('commentary.append',{delegation_id:null,content:data.line.slice(0,120)})
 })
 live.on('message',data=>{
  const m=JSON.parse(data)
  if(m.type==='error'){console.warn('Live',m.error?.code);return close()}
  if(m.type==='session.started'){ready=true;resetIdle()}
  if(m.type==='session.input_transcript.delta'&&/[\p{L}\p{N}]/u.test(m.delta||''))resetIdle()
  if(m.type==='session.output_audio.delta')client.send(Buffer.from(m.delta||m.audio,'base64'))
  else if(ready&&/started|transcript.delta/.test(m.type))client.send(JSON.stringify({type:m.type,delta:m.delta}))
 })
 live.on('error',()=>client.close(1011))
 live.on('close',()=>client.close())
 client.on('error',()=>client.terminate())
 client.on('close',()=>{clearTimeout(timer);clearTimeout(idleTimer);live.terminate()})
})
server.listen(port,host,()=>console.log(lan?'https://'+host+':'+port+'/join/'+token:'http://127.0.0.1:'+port))
