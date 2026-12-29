// Draw a deterministic, layered lakeside panorama at the screen's native density.
const canvas=document.querySelector('canvas'),c=canvas.getContext('2d')
function draw(){
 const w=innerWidth,h=innerHeight,d=Math.min(devicePixelRatio,2),short=Math.min(w,h)
 canvas.width=w*d;canvas.height=h*d;c.scale(d,d)
 let seed=731
 function random(){seed=(seed*16807)%2147483647;return seed/2147483647}
 const horizon=h*.72
 function wash(y,end,colors){
  const g=c.createLinearGradient(0,y,0,end)
  colors.forEach((v,i)=>g.addColorStop(i/(colors.length-1),v))
  c.fillStyle=g;c.fillRect(0,y,w,end-y)
 }
 wash(0,horizon,['#cde6e7','#edf3ea','#fff4d9'])
 wash(horizon,h,['#dce5d8','#9ccac8','#508e98'])
 const sun=w*.183,sy=h*.52
 const glow=c.createRadialGradient(sun,sy,0,sun,sy,w*.35)
 glow.addColorStop(0,'#ffe2a7');glow.addColorStop(1,'#ffeac000')
 c.fillStyle=glow;c.fillRect(0,0,w,horizon)
 c.fillStyle='#fffce2';c.beginPath();c.arc(sun,sy,short*.045,0,Math.PI*2);c.fill()
 for(let i=0;i<540;i++){
  const y=random(),x=sun+(random()-.5)*(y+.15)*w*.23
  c.fillStyle='rgba(255,241,191,'+random()*.83+')';c.fillRect(x,horizon+y*h*.28,random()*w*.034,random()*2)
 }
 for(let i=0;i<1800;i++){
  c.fillStyle=random()>.5?'#ffffff40':'#367f8e17'
  c.fillRect(random()*w,horizon+random()*h*.28,random()*w*.05,random()*1.2)
 }
 function pine(x,y,size){
  c.fillRect(x-size*.013,y-size,size*.026,size)
  for(let i=0;i<16;i++){
   const z=i/16,half=(.07+.14*z)*size*(.6+.4*random()),top=y-size+z*size*.81
   c.beginPath();c.moveTo(x,top-size*.13);c.lineTo(x-half,top+size*.12);c.lineTo(x,top+size*.055);c.lineTo(x+half,top+size*.11);c.closePath();c.fill()
  }
 }
 function ridge(right,base,span,height,color,trees){
  c.save()
  if(right){c.translate(w,0);c.scale(-1,1)}
  const length=w*span,phase=random()*8
  const points=[]
  for(let x=0;x<=length;x++){
   const t=x/length
   let detail=0
   for(let n=1;n<=64;n*=2)detail+=Math.sin(t*n*9+phase*n)*.13/n
   const y=h*base-h*height*Math.pow(1-t,.63)*(1+detail+random()*.014)
   points.push(y)
  }
  c.fillStyle=color;c.beginPath();c.moveTo(0,h*base)
  points.forEach((y,x)=>c.lineTo(x,y))
  c.lineTo(length,h*base);c.fill()
  if(trees)for(let x=0;x<length;x+=1+random()*3){
   pine(x,points[Math.floor(x)]+1,short*trees*(.1+random()**3)*(1-x/length))
  }
  c.restore()
 }
 ridge(false,.721,.66,.138,'#bdcec3',0)
 ridge(true,.721,.68,.19,'#afccc6',0)
 ridge(false,.738,.44,.162,'#90b7b3',.011)
 ridge(true,.746,.42,.222,'#78a7a6',.015)
 ridge(false,.769,.30,.148,'#588e91',.05)
 ridge(true,.794,.28,.17,'#437b80',.063)
 ridge(false,.836,.19,.15,'#285f66',.14)
 ridge(true,.89,.145,.23,'#235863',.16)
 ridge(false,1,.34,.145,'#164b56',.115)
 ridge(true,1,.28,.094,'#153f49',.082)
 c.lineWidth=1.5;c.strokeStyle='#446d70'
 for(const [u,v,r] of [[.735,.325,10],[.766,.29,7],[.8,.34,5],[.71,.36,5]]){
  const x=u*w,y=v*h,a=r*Math.min(1,w/830)
  c.beginPath();c.moveTo(x-a,y-a*.4);c.quadraticCurveTo(x-a*.5,y-a*.5,x,y);c.quadraticCurveTo(x+a*.3,y-a*.6,x+a,y-a*.7);c.stroke()
 }
}
draw()
window.addEventListener('resize',draw)
