'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {promisify}=require('node:util');
const {zstdDecompress,constants}=require('node:zlib');
const {createHalfPlaneKernel}=require('./half-plane-kernel.cjs');
const frameBytes=2*1024*1024;
const sha256Pattern=/^[0-9a-f]{64}$/u;
const names=Object.freeze(['encoder-live-frames.zst','decoder-live-frames.zst']);
const archives=Object.freeze(names.map(name=>'onnx/'+name));
const map='decoder_model_merged_quantized.onnx.half.json';
const recipeName='structural-aliases-recipe.json';
const decode=promisify(zstdDecompress);
const sha=b=>createHash('sha256').update(b).digest('hex');
function signed(signature){
  return Number.isSafeInteger(signature?.size)&&signature.size>0&&sha256Pattern.test(signature.sha256);
}
function sharedEmbeddingSignature(model){
  const layout=model?.sharedEmbedding;
  if(layout?.version!==1||model.framedEncoder||model.halfDecoder) return;
  const {encoder,decoder}=layout;
  if(!signed(encoder)||encoder.size!==109777877||!signed(decoder)||decoder.size!==670124132||decoder.packedSize!==337424022)return;
  const files=Object.fromEntries([...names,...names.map(name=>name+'.json'),map,recipeName].map(name=>[name,model.files?.['onnx/'+name]]));
  if(Object.entries(files).some(([name,signature])=>!signed(signature)||signature.size>(name.endsWith('.json')?65536:384*1024*1024)))return;
  return {encoder,decoder,files};
}
function readSignedJSON(directory,name,signature){
  const resource=path.join(directory,name);
  assert.equal(fs.realpathSync.native(resource),resource);
  assert.equal(fs.statSync(resource).size,signature.size);
  const data=fs.readFileSync(resource);
  assert.equal(data.length,signature.size);
  assert.equal(sha(data),signature.sha256);
  return JSON.parse(data.toString('utf8'));
}
function readFrameIndex(directory,name,signature,rawSize,aliasStart,aliasEnd){
  const index=readSignedJSON(directory,name+'.json',signature.files[name+'.json']);
  assert.equal(index.archive,name);
  assert.equal(index.rawSize,rawSize);
  assert.equal(index.size,signature.files[name].size);
  assert.equal(index.sha256,signature.files[name].sha256);
  assert.equal(index.dontWriteFrom,aliasStart);
  assert.equal(index.dontWriteUntil,aliasEnd);
  assert(Array.isArray(index.frames)&&index.frames.length===Math.ceil(rawSize/frameBytes));
  let remaining=rawSize,encoded=0;
  for(const frame of index.frames){
    const rawLength=Math.min(remaining,frameBytes);
    assert.equal(frame.rawLength,rawLength);
    if(frame.zero===true){
      assert(frame.length===undefined&&rawSize-remaining>=aliasStart&&rawSize-remaining+rawLength<=aliasEnd);
    }else{
      assert(frame.zero===undefined&&signed({size:frame.length,sha256:frame.sha256})&&frame.length<=3*1024*1024);
      encoded+=frame.length;
    }
    remaining-=rawLength;
  }
  assert.equal(encoded,index.size);
  assert.equal(remaining,0);
  return index;
}
function shapeSections(layout){
 const sections=[];
 let encoded=0,out=0;
 function append(kind,length,destination){if(length){sections.push({kind,length,destination});encoded+=length;}}
 for(const {offset,length} of layout.ranges){
   append('literal',offset-out,out);
   append('padding',encoded%2);
   for(let at=0;at<length;at+=layout.chunkBytes)
     append('half',Math.min(layout.chunkBytes,length-at)/2,offset+at);
   out=offset+length;
 }
 append('literal',layout.originalSize-out,out);
 assert.equal(encoded,layout.packedSize);
 return sections;
}
async function unpack(directory,index,consume,strict){
 const file=path.join(directory,index.archive);
 assert.equal(fs.realpathSync.native(file),file);
 const reader=await fs.promises.open(file,'r');
 const pending=new Array(4);
 try {
   const stat=await reader.stat();
   assert(stat.isFile()&&stat.size===index.size);
   let planned=0,stored=0,raw=0;
   const total=strict?createHash('sha256'):null;
   async function get(frame,offset) {
     if(frame.zero) {
       assert(Number.isSafeInteger(frame.rawLength)&&frame.rawLength>0&&frame.rawLength<=2097152);
       return {zero:frame.rawLength};
     }
     assert(frame.rawLength>0&&frame.rawLength<=2097152&&frame.length>0&&frame.length<=3145728);
     const compressed=Buffer.allocUnsafe(frame.length);
     for(let filled=0;filled<frame.length;){
       const {bytesRead}=await reader.read(compressed,filled,frame.length-filled,offset+filled);
       assert(bytesRead>0);filled+=bytesRead;
     }
     assert.equal(sha(compressed),frame.sha256);
     const block=await decode(compressed,{maxOutputLength:frame.rawLength,chunkSize:Math.max(frame.rawLength,64),params:{[constants.ZSTD_d_windowLogMax]:21}});
     assert.equal(block.length,frame.rawLength);
     return {compressed,block};
   }
   function queue(i){
     const frame=index.frames[i],offset=planned;
     planned+=frame.length||0;
     pending[i%pending.length]=get(frame,offset).then(value=>({value}),error=>({error}));
   }
   for(let i=0;i<Math.min(pending.length,index.frames.length);i++)queue(i);
   for(let i=0;i<index.frames.length;i++){
     const entry=await pending[i%pending.length];
     if(entry.error)throw entry.error;
     const at=i+pending.length;
     if(at<index.frames.length)queue(at);
     const {compressed,block,zero}=entry.value;
     if(zero){
       assert(raw>=index.dontWriteFrom&&raw+zero<=index.dontWriteUntil);
       consume(zero,raw);raw+=zero;
     }else{
       total?.update(compressed);consume(block,raw);
       raw+=block.length;stored+=compressed.length;
     }
   }
   assert.equal(stored,stat.size);assert.equal(raw,index.rawSize);if(total)assert.equal(total.digest('hex'),index.sha256);
 }finally{await Promise.all(pending);await reader.close();}
}
function f16(u){
 const s=(u&32768)?-1:1,e=(u>>10)&31,m=u&1023;
 if(e===0)return s*m*2**-24;
 if(e===31)return m?NaN:s*Infinity;
 return s*(m+1024)*2**(e-25);
}
function quantLut(scale,zero){
 const lut=new Uint8Array(65536);
 for(let w=0;w<lut.length;w++){
   const q=Math.fround(f16(w)/scale), lower=Math.floor(q),f=q-lower;
   lut[w]=Math.max(0,Math.min(255,lower+zero+(f>0.5||f===0.5&&lower%2!==0?1:0)));
 }
 return lut;
}
function decoderCollector(layout,decoder,encoder,recipe,expectedSha,strict,signalGather){
 const sections=shapeSections(layout);
 const {memory,widen}=createHalfPlaneKernel();
 const outAddress=layout.chunkBytes/2;
 const input=Buffer.from(memory.buffer,0,outAddress);
 const expanded=Buffer.from(memory.buffer,outAddress,layout.chunkBytes);
 const widened=new Float32Array(memory.buffer,outAddress,layout.chunkBytes/4);
 const tail=new Float16Array(15),tailBits=new Uint16Array(tail.buffer);
 const {rows,columns}=recipe.decoder;
 const elements=rows*columns;
 const gather=642904,head=539043076;
 const gatherEnd=gather+elements*4,headEnd=head+elements*4;
 const target=new Uint32Array(decoder.buffer,head,elements);
 const table=recipe.encoder.tableOffset;
 const lut=quantLut(recipe.encoder.scale,recipe.encoder.zero);
 let current=0,received=0;
 const digest=strict?createHash('sha256'):null;
 function finishHalf(section){
   const count=section.length/2,blocks=Math.floor(count/16),processed=blocks*16;
   widen(0,count,outAddress,blocks);
   for(let i=processed;i<count;i++)tailBits[i-processed]=input[i]|(input[count+i]<<8);
   widened.set(tail.subarray(0,count-processed),processed);
   expanded.copy(decoder,section.destination,0,count*4);
   if(section.destination<gather||section.destination>=gatherEnd)return;
   const base=(section.destination-gather)/4;
   assert(base%columns===0&&count%columns===0);
   for(let i=0;i<count;i++)encoder[table+base+i]=lut[input[i]|input[count+i]<<8];
   const source=new Uint32Array(decoder.buffer,section.destination,count);
   const firstRow=base/columns,blockRows=count/columns,side=64;
   for(let top=0;top<blockRows;top+=side){
     const edge=Math.min(blockRows,top+side);
     for(let left=0;left<columns;left+=side){
       const edgeCol=Math.min(columns,left+side);
       for(let row=top;row<edge;row++)for(let col=left;col<edgeCol;col++)target[col*rows+firstRow+row]=source[row*columns+col];
     }
   }
   if(base+count===elements)signalGather();
 }
 function finish(section,elided){
   const bytes=section.kind==='half'?section.length*2:section.length;
   if(section.kind==='padding')return;
   if(section.kind==='half'&&!elided)finishHalf(section);
   // Decoder output enters its digest in model order; the output-head chunks
   // already exist because the source table appeared earlier in the archive.
   digest?.update(decoder.subarray(section.destination,section.destination+bytes));
 }
 function consume(bytes){
   const hole=typeof bytes==='number',length=hole?bytes:bytes.length;
   for(let copied=0;copied<length;){
     const section=sections[current];
     assert(section);
     const n=Math.min(length-copied,section.length-received);
     const elided=section.kind==='half'&&section.destination>=head&&section.destination<headEnd;
     if(hole)assert(elided);
     if(section.kind==='literal')bytes.copy(decoder,section.destination+received,copied,copied+n);
     if(section.kind==='half'&&!elided)bytes.copy(input,received,copied,copied+n);
     copied+=n;received+=n;
     if(received===section.length){finish(section,elided);current++;received=0;}
   }
 }
 return {consume,check(){assert(current===sections.length&&received===0);if(digest)assert.equal(digest.digest('hex'),expectedSha);}};
}
function restoreSharedEmbedding(directory,signature,strict=false){
  const {encoder,decoder,files}=signature;
  const recipe=readSignedJSON(directory,recipeName,files[recipeName]);
  const layout=readSignedJSON(directory,map,files[map]);
  assert.equal(layout.version,2);
  assert.equal(layout.chunkBytes,4*1024*1024);
  assert.equal(layout.originalSize,decoder.size);
  assert.equal(layout.originalSha256,decoder.sha256);
  assert.equal(layout.packedSize,decoder.packedSize);
  assert.equal(recipe.encoder.restoredEncoderSha,encoder.sha256);
  assert(recipe.encoder.float32Divide&&recipe.encoder.corrections===0);
  assert(recipe.decoder.rows===32001&&recipe.decoder.columns===1024&&recipe.decoder.headAt===271881014);
  assert(recipe.encoder.tableOffset===426415&&recipe.encoder.scale===0.002039292361587286&&recipe.encoder.zero===127);
  const tableStart=recipe.encoder.tableOffset,tableEnd=tableStart+32001*1024;
  const headStart=recipe.decoder.headAt,headEnd=headStart+2*32001*1024;
  const encIndex=readFrameIndex(directory,names[0],signature,encoder.size,tableStart,tableEnd);
  const decIndex=readFrameIndex(directory,names[1],signature,decoder.packedSize,headStart,headEnd);
  const encoded=Buffer.allocUnsafeSlow(encoder.size),decoded=Buffer.allocUnsafeSlow(decoder.size);
  const gather=Promise.withResolvers();
  gather.promise.catch(()=>{});
  const collector=decoderCollector(layout,decoded,encoded,recipe,decoder.sha256,strict,gather.resolve);
  const decoderTask=unpack(directory,decIndex,collector.consume,strict).then(()=>{
    collector.check();
    return decoded.buffer;
  }).catch(error=>{gather.reject(error);throw error;});
  const encoderTask=Promise.all([gather.promise,unpack(directory,encIndex,(part,offset)=>{
    if(typeof part==='number'){assert(offset>=tableStart&&offset+part<=tableEnd);return;}
    const end=offset+part.length;
    if(offset<tableStart)part.copy(encoded,offset,0,Math.min(part.length,tableStart-offset));
    if(end>tableEnd)part.copy(encoded,Math.max(offset,tableEnd),Math.max(0,tableEnd-offset));
  },strict)]).then(()=>{
    assert.equal(sha(encoded),encoder.sha256);
    return encoded.buffer;
  });
  encoderTask.catch(()=>{});
  decoderTask.catch(()=>{});
  return [encoderTask,decoderTask];
}

function wrapSharedEmbedding(root,model,fallback){
  if(model?.sharedEmbedding===undefined)return fallback;
  const signature=sharedEmbeddingSignature(model);
  assert(signature);
  const directory=path.join(root,'opus-mt-en-ko','onnx');
  const files=['encoder_model_quantized.onnx','decoder_model_merged_quantized.onnx'].map(file=>path.join(directory,file));
  let active,requested=0;
  function load(index){
    const bit=1<<index;
    if(!active||requested&bit){
      active=restoreSharedEmbedding(directory,signature);
      requested=0;
    }
    const result=active[index];
    active[index]=undefined;
    requested|=bit;
    if(requested===3)active=undefined;
    return result;
  }
  return {
    match(filename){
      const index=files.indexOf(path.normalize(filename));
      if(index<0)return fallback?.match(filename);
      const size=(index===0?signature.encoder:signature.decoder).size;
      const response=new Response(null,{headers:{'Content-Length':String(size)}});
      let pending;
      response.arrayBuffer=()=>pending??=load(index);
      return response;
    },
    put(...arguments_){return fallback?.put(...arguments_);},
  };
}

module.exports={sharedEmbeddingSignature,wrapSharedEmbedding,restoreSharedEmbedding,sharedEmbeddingArchives:archives};
