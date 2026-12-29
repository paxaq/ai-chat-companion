export async function connect(onEvent,closed){
 const ctx=new AudioContext()
 let socket,stream,stopped=false,ready=false,t=0
 const stop=()=>{
  if(stopped)return
  stopped=true
  clearTimeout(timer)
  stream?.getTracks().forEach(track=>track.stop())
  socket?.close()
  ctx.close()
  closed(ready)
 }
 const timer=setTimeout(stop,18000)
 try{
  await ctx.resume()
  stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true}})
  if(stopped){stream.getTracks().forEach(track=>track.stop());return}
  const url=URL.createObjectURL(new Blob([`
  class Capture extends AudioWorkletProcessor{
   constructor(){super();this.samples=[];this.phase=0}
   process(inputs){
    const raw=inputs[0][0]
    if(raw)for(const sample of raw){
     this.phase+=24000
     if(this.phase>=sampleRate){
      this.phase-=sampleRate
      this.samples.push(Math.max(-1,Math.min(1,sample))*32767)
      if(this.samples.length===960){
       this.port.postMessage(new Int16Array(this.samples))
       this.samples=[]
      }
     }
    }
    return true
   }
  }
  registerProcessor('capture',Capture)`],{type:'text/javascript'}))
  await ctx.audioWorklet.addModule(url)
  URL.revokeObjectURL(url)
  if(stopped)return
  const node=new AudioWorkletNode(ctx,'capture')
  ctx.createMediaStreamSource(stream).connect(node).connect(ctx.destination)
  socket=new WebSocket(location.origin.replace('http','ws')+'/voice')
  socket.binaryType='arraybuffer'
  node.port.onmessage=e=>{if(ready&&socket.readyState===1&&socket.bufferedAmount<48000)socket.send(e.data)}
  socket.onclose=stop
  socket.onmessage=e=>{
   if(stopped)return
   if(typeof e.data==='string'){
    const m=JSON.parse(e.data)
    if(m.type==='session.started'){ready=true;clearTimeout(timer)}
    onEvent(m.type,m.delta,m)
   }else{
    const pcm=new Int16Array(e.data)
    if(!pcm.length)return
    const buffer=ctx.createBuffer(1,pcm.length,24000)
    buffer.getChannelData(0).set(Float32Array.from(pcm,x=>x/32768))
    const player=ctx.createBufferSource()
    player.buffer=buffer
    player.connect(ctx.destination)
    t=Math.max(ctx.currentTime,t)
    player.start(t)
    t+=buffer.duration
    // Live may send quiet frames between utterances.
    if(pcm.some(sample=>Math.abs(sample)>400))onEvent('talk')
   }
  }
  return {stop,mute:value=>stream.getTracks().forEach(track=>track.enabled=!value),update:msg=>{if(ready&&socket.readyState===1)socket.send(msg)}}
 }catch{stop()}
}
