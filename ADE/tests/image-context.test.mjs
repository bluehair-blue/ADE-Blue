// 이미지 압축, 장수 제한, 원본 메타데이터 읽기를 가짜 이미지로 본다. Pi 세션과 잇는 확인은 pi-image-context-integration에 있다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import {createRequire} from 'node:module';
import {createReadTool,formatDimensionNote} from '@earendil-works/pi-coding-agent';
import {DETAIL_LIMITS,IMAGE_GUIDE,IMAGE_LIMITS,compactImage,compactToolResult,createImageTools,limitImages,readImageInfo} from '../src/image-context.mjs';
import {buildPrompt} from '../src/prompt.mjs';

const photon=createRequire(import.meta.resolve('@earendil-works/pi-coding-agent'))('@silvia-odwyer/photon-node');
const encoded=bytes=>Math.ceil(bytes/3)*4;
const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
// paint(x,y)는 [r,g,b,a]를 준다.
function png(width,height,paint){
 const pixels=new Uint8Array(width*height*4);
 for(let y=0;y<height;y++)for(let x=0;x<width;x++)pixels.set(paint(x,y),(y*width+x)*4);
 const image=new photon.PhotonImage(pixels,width,height);try{return Buffer.from(image.get_bytes());}finally{image.free();}
}
const gradient=(width,height,hue=0)=>png(width,height,(x,y)=>[(x*255/width+hue)&255,(y*255/height)&255,(hue*3)&255,255]);
let seed=7;const noise=()=>{seed=(seed*1103515245+12345)&0x7fffffff;return seed>>16&255;};
const noisy=(width,height)=>png(width,height,()=>[noise(),noise(),noise(),255]);
function decode(bytes){const image=photon.PhotonImage.new_from_byteslice(bytes);try{return {width:image.get_width(),height:image.get_height(),pixels:image.get_raw_pixels()};}finally{image.free();}}
function pngChunk(type,data){const body=Buffer.concat([Buffer.from(type,'latin1'),data]),out=Buffer.alloc(body.length+8);out.writeUInt32BE(data.length,0);body.copy(out,4);out.writeUInt32BE(zlib.crc32(body),body.length+4);return out;}
const withPngChunks=(bytes,chunks)=>Buffer.concat([bytes.subarray(0,33),...chunks,bytes.subarray(33)]);
// Orientation과 ImageDescription만 든 EXIF를 JPEG 맨 앞에 끼운다.
function withExif(jpeg,{orientation,description}){
 const text=Buffer.from(description+'\0','latin1'),tiff=Buffer.alloc(8+2+24+4+text.length);
 tiff.write('II','latin1');tiff.writeUInt16LE(42,2);tiff.writeUInt32LE(8,4);tiff.writeUInt16LE(2,8);
 tiff.writeUInt16LE(0x010e,10);tiff.writeUInt16LE(2,12);tiff.writeUInt32LE(text.length,14);tiff.writeUInt32LE(38,18);
 tiff.writeUInt16LE(0x0112,22);tiff.writeUInt16LE(3,24);tiff.writeUInt32LE(1,26);tiff.writeUInt16LE(orientation,30);
 text.copy(tiff,38);
 const body=Buffer.concat([Buffer.from('Exif\0\0','latin1'),tiff]),head=Buffer.from([0xff,0xe1,0,0]);head.writeUInt16BE(body.length+2,2);
 return Buffer.concat([jpeg.subarray(0,2),head,body,jpeg.subarray(2)]);
}
// Pi의 read가 2000px를 넘는 이미지에 붙이는 안내. 문구는 Pi의 것을 그대로 쓴다.
const piNote=(originalWidth,originalHeight,width,height)=>formatDimensionNote({originalWidth,originalHeight,width,height,wasResized:true});
function tempDir(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ade-image-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
const imageBlock=(bytes,mimeType='image/png')=>({type:'image',data:bytes.toString('base64'),mimeType});

test('장당 한도 안의 작은 이미지는 다시 인코딩하지 않는다',()=>{
 const bytes=gradient(64,64),result=compactImage(bytes,'image/png');
 assert.equal(result.recoded,false);assert.equal(result.bytes,bytes);assert.equal(result.mimeType,'image/png');
});

test('큰 이미지는 긴 변 1568 이하의 JPEG가 되고, 세로로 긴 캡처는 짧은 변을 768까지 남긴다',()=>{
 const square=compactImage(gradient(2400,2400),'image/png');
 assert.deepEqual([square.width,square.height,square.originalWidth,square.mimeType,square.recoded],[1568,1568,2400,'image/jpeg',true]);
 assert.deepEqual([square.bytes[0],square.bytes[1]],[0xff,0xd8]);
 const tall=compactImage(gradient(1280,5000),'image/png');
 assert.deepEqual([tall.width,tall.height],[768,3000]);
 assert.equal(compactImage(Buffer.from('not an image'),'image/png'),null);
});

test('경로 앞의 @는 Pi의 read처럼 이름의 일부로 보고, 그런 파일이 없을 때만 뗀다',async t=>{
 const dir=tempDir(t);fs.mkdirSync(path.join(dir,'@refs'));fs.mkdirSync(path.join(dir,'refs'));
 const literal=gradient(300,200),stripped=gradient(2400,2400,90);
 fs.writeFileSync(path.join(dir,'@refs','a.png'),literal);fs.writeFileSync(path.join(dir,'refs','a.png'),stripped);fs.writeFileSync(path.join(dir,'refs','b.png'),stripped);
 const read=await createReadTool(dir).execute('id',{path:'@refs/a.png'});
 const result=compactToolResult({toolName:'read',input:{path:'@refs/a.png'},content:read.content},{cwd:dir});
 assert.equal(result.content.find(block=>block.type==='image').data,literal.toString('base64'),'Pi가 읽은 그 파일이 실린다');
 assert.ok(result.content.some(block=>block.type==='text'&&block.text.includes(path.join(dir,'@refs','a.png'))));
 const info=async given=>JSON.parse((await createImageTools({cwd:dir})[0].execute('id',{path:given})).content[0].text);
 assert.equal((await info('@refs/a.png')).width,300);
 assert.equal((await info('@refs/b.png')).path,path.join(dir,'refs','b.png'));
});

test('압축이 잘 안 되는 이미지도 크기를 줄여 장당 한도 안에 넣는다',()=>{
 const result=compactImage(noisy(1200,1200),'image/png');
 assert.ok(result.bytes.length<=IMAGE_LIMITS.maxImageBytes,String(result.bytes.length));
 assert.ok(result.width<1200&&result.width===result.height);
 const shown=decode(result.bytes);assert.deepEqual([shown.width,shown.height],[result.width,result.height]);
});

test('실제 투명은 체크무늬로 깔고, NAI의 알파 254는 투명으로 보지 않는다',()=>{
 const limits={...IMAGE_LIMITS,maxImageBytes:300};
 const cutout=compactImage(png(96,96,x=>x<48?[255,0,0,0]:[0,0,255,255]),'image/png',limits);
 assert.equal(cutout.transparent,true);
 const shown=decode(cutout.bytes),at=x=>[...shown.pixels.subarray((8*shown.width+x)*4,(8*shown.width+x)*4+3)];
 const [r,g,b]=at(2);assert.ok(r>180&&g>180&&b>180,'투명한 자리는 밑색(빨강)이 아니라 밝은 바탕이어야 한다: '+[r,g,b]);
 assert.ok(at(shown.width-3)[2]>180&&at(shown.width-3)[0]<80,'불투명한 자리는 그대로다');
 const stealth=compactImage(png(96,96,(x,y)=>[x*2,y*2,90,(x+y)&1?254:255]),'image/png',limits);
 assert.equal(stealth.transparent,false);
});

test('EXIF 방향이 있는 사진은 세워서 싣는다',()=>{
 const source=png(40,20,x=>[x*6,80,120,255]),image=photon.PhotonImage.new_from_byteslice(source);
 const jpeg=withExif(Buffer.from(image.get_bytes_jpeg(90)),{orientation:6,description:'rotated'});image.free();
 const result=compactImage(jpeg,'image/jpeg');
 assert.deepEqual([result.originalWidth,result.originalHeight,result.recoded],[20,40,true]);
});

test('read 결과는 원본 파일에서 한 번만 줄이고 원본 경로를 안내한다. 원본 파일과 폴더는 그대로다',t=>{
 const dir=tempDir(t),file=path.join(dir,'art','big.png');fs.mkdirSync(path.dirname(file));fs.writeFileSync(file,gradient(2600,2600));
 const before=sha(fs.readFileSync(file)),listing=()=>fs.readdirSync(dir,{recursive:true}).sort().join('|'),names=listing();
 // Pi는 2000px를 넘으면 먼저 줄인 블록과 원본 크기 안내를 준다.
 const piBlock=imageBlock(gradient(2000,2000));
 const result=compactToolResult({toolName:'read',input:{path:'art/big.png'},content:[{type:'text',text:'Read image file [image/png]\n'+piNote(2600,2600,2000,2000)},piBlock]},{cwd:dir});
 const texts=result.content.filter(block=>block.type==='text').map(block=>block.text),image=result.content.find(block=>block.type==='image');
 assert.equal(texts[0],'Read image file [image/png]');
 assert.match(texts[1],/original 2600x2600, \d+KB at /);assert.ok(texts[1].includes(file));
 assert.match(texts[1],/shown as a 1568x1568 JPEG copy\. Multiply coordinates by 1\.66 /);assert.match(texts[1],/image_info with the original path.*image_region/);
 assert.equal(image.mimeType,'image/jpeg');assert.ok(image.data.length<=encoded(IMAGE_LIMITS.maxImageBytes));
 assert.deepEqual({type:result.structuredContent.type,data:result.structuredContent.data,mimeType:result.structuredContent.mimeType},{type:'image',data:image.data,mimeType:'image/jpeg'});
 assert.equal(sha(fs.readFileSync(file)),before);assert.equal(listing(),names);
});

test('원본이 한도 안이면 Pi가 줄인 블록 대신 원본을 그대로 싣고, 읽을 수 없는 파일이면 Pi의 블록과 안내를 둔다',t=>{
 const dir=tempDir(t),strip=gradient(700,3000);fs.writeFileSync(path.join(dir,'strip.png'),strip);
 assert.ok(strip.length<=IMAGE_LIMITS.maxImageBytes);
 const piText='Read image file [image/png]\n'+piNote(700,3000,467,2000),piBlock=imageBlock(gradient(467,2000));
 const result=compactToolResult({toolName:'read',input:{path:'strip.png'},content:[{type:'text',text:piText},piBlock]},{cwd:dir});
 assert.equal(result.content[0].text,'Read image file [image/png]');
 assert.match(result.content[1].text,/original 700x3000, \d+KB at .*; shown unchanged\./);
 assert.deepEqual(result.content[2],{type:'image',data:strip.toString('base64'),mimeType:'image/png'});
 fs.writeFileSync(path.join(dir,'broken.png'),'not an image');
 const broken=[{type:'text',text:piText},imageBlock(Buffer.from('still not an image'))];
 assert.equal(compactToolResult({toolName:'read',input:{path:'broken.png'},content:broken},{cwd:dir}),undefined);
});

test('경로가 없는 도구의 이미지도 줄이고, 이미지가 없거나 이미 작으면 손대지 않는다',()=>{
 const capture=compactToolResult({toolName:'browser',input:{action:'screenshot'},content:[{type:'text',text:'{"url":"http://localhost"}'},imageBlock(gradient(2560,1440))]},{cwd:os.tmpdir()});
 assert.equal(capture.structuredContent,undefined);
 assert.deepEqual(capture.content.map(block=>block.type),['text','text','image']);
 assert.match(capture.content[1].text,/^\[Image: original 2560x1440; shown as a 1568x882 JPEG copy\. Multiply coordinates by 1\.63 to map to the original image\.\]$/);
 assert.equal(compactToolResult({toolName:'read',input:{path:'a.txt'},content:[{type:'text',text:'hello'}]},{cwd:os.tmpdir()}),undefined);
 assert.equal(compactToolResult({toolName:'browser',input:{},content:[imageBlock(gradient(64,64))]},{cwd:os.tmpdir()}),undefined);
});

function conversation(count,block=i=>imageBlock(gradient(32,32,i))){
 const messages=[{role:'user',content:[{type:'text',text:'비교해 줘'}]}];
 for(let i=1;i<=count;i++){
  messages.push({role:'assistant',content:[{type:'toolCall',id:'call'+i,name:'read',arguments:{path:`cuts/${i}.png`}}]});
  messages.push({role:'toolResult',toolCallId:'call'+i,toolName:'read',content:[{type:'text',text:'Read image file [image/png]'},block(i)],isError:false});
 }
 return messages;
}
const images=messages=>messages.flatMap(message=>Array.isArray(message.content)?message.content.filter(block=>block.type==='image'):[]);

test('가장 새 10장만 남기고 더 오래된 것은 출처를 적은 글로 바꾼다. 받은 메시지는 고치지 않는다',()=>{
 const messages=conversation(12),snapshot=JSON.stringify(messages),result=limitImages(messages);
 assert.equal(JSON.stringify(messages),snapshot);
 assert.equal(images(result).length,10);
 for(const index of [2,4])assert.deepEqual(result[index].content[1],{type:'text',text:`[Image removed from context: the conversation keeps only the most recent images (at most 10). To see it again, read cuts/${index/2}.png.]`});
 for(let index=6;index<messages.length;index++)assert.equal(result[index],messages[index],'남는 메시지는 같은 객체다');
 assert.deepEqual(limitImages(messages),result,'같은 대화에는 같은 결과가 나와야 프롬프트 캐시가 유지된다');
 const few=conversation(10);assert.equal(limitImages(few),few);
 const none=[{role:'user',content:'글만'}];assert.equal(limitImages(none),none);
});

test('출처 안내는 도구에 따라 다르고, 사용자가 붙인 이미지에는 다시 읽으라고 하지 않는다',()=>{
 const messages=[
  {role:'user',content:[{type:'text',text:'이 그림'},imageBlock(gradient(32,32))]},
  {role:'assistant',content:[{type:'toolCall',id:'region',name:'image_region',arguments:{path:'a.png',x:0,y:0,width:10,height:10}},{type:'toolCall',id:'shot',name:'browser',arguments:{action:'screenshot'}}]},
  {role:'toolResult',toolCallId:'region',toolName:'image_region',content:[imageBlock(gradient(32,32,1))]},
  {role:'toolResult',toolCallId:'shot',toolName:'browser',content:[imageBlock(gradient(32,32,2))]},
  {role:'user',content:[imageBlock(gradient(32,32,3))]},
 ];
 const result=limitImages(messages,{...IMAGE_LIMITS,maxImages:1});
 assert.equal(result[0].content[1].text,'[Image removed from context: the conversation keeps only the most recent images (at most 1).]');
 assert.match(result[2].content[0].text,/It was a region of a\.png; call image_region again to see it\.\]$/);
 assert.match(result[3].content[0].text,/It came from the browser tool\.\]$/);
 assert.equal(result[4],messages[4]);
});

test('줄일 수 없는 큰 블록은 그 한 장만 빼고, 압축 전의 큰 이미지는 요청 직전에 줄인다',()=>{
 const unreadable={type:'image',data:'A'.repeat(4_000_000),mimeType:'image/x-unknown'};
 const mixed=conversation(3,i=>i===2?unreadable:imageBlock(gradient(32,32,i))),result=limitImages(mixed);
 assert.match(result[4].content[1].text,/it does not fit the image size budget of a request/);
 assert.equal(images(result).length,2);
 const pasted=[{role:'user',content:[{type:'text',text:'붙여 넣음'},imageBlock(noisy(900,900))]}],memo=new Map();
 const first=limitImages(pasted,IMAGE_LIMITS,memo),block=first[0].content.find(part=>part.type==='image');
 assert.match(first[0].content[1].text,/^\[Image shown reduced to (\d+)x\1 from 900x900: multiply coordinates by \d\.\d\d to map to the 900x900 image\.\]$/);
 assert.equal(block.mimeType,'image/jpeg');assert.ok(block.data.length<=encoded(IMAGE_LIMITS.maxImageBytes));
 assert.deepEqual(limitImages(pasted,IMAGE_LIMITS,memo),first,'두 번째 요청도 같은 결과다');assert.equal(limitImages(pasted,IMAGE_LIMITS,memo)[0].content[2],block,'같은 블록을 다시 쓴다');
 assert.equal(limitImages(first,IMAGE_LIMITS,memo),first,'이미 줄인 사본은 다시 인코딩하지 않는다');
});

function stealthPng(width,height,payload){
 const body=zlib.gzipSync(Buffer.from(payload,'utf8')),length=Buffer.alloc(4);length.writeUInt32BE(body.length*8);
 const data=Buffer.concat([Buffer.from('stealth_pngcomp','latin1'),length,body]);
 // 세로 줄 순서로 알파 최하위 비트에 심는다.
 return png(width,height,(x,y)=>{const position=x*height+y,byte=data[position>>3];return [x*3&255,y*3&255,60,byte===undefined?255:254|byte>>(7-(position&7))&1];});
}

test('원본 PNG의 글 청크와 알파에 숨은 NAI 메타데이터를 읽는다',async t=>{
 const dir=tempDir(t),file=path.join(dir,'nai.png'),comment=JSON.stringify({prompt:'1girl, 캐릭터',seed:42});
 const itxt=Buffer.concat([Buffer.from('Title\0\0\0\0\0','latin1'),Buffer.from('네 컷','utf8')]),ztxt=Buffer.concat([Buffer.from('Source\0\0','latin1'),zlib.deflateSync(Buffer.from('NovelAI Diffusion'))]);
 fs.writeFileSync(file,withPngChunks(stealthPng(64,64,JSON.stringify({Comment:comment})),[pngChunk('tEXt',Buffer.concat([Buffer.from('Comment\0','latin1'),Buffer.from(comment,'utf8')])),pngChunk('iTXt',itxt),pngChunk('zTXt',ztxt)]));
 const before=sha(fs.readFileSync(file)),info=readImageInfo(file);
 assert.deepEqual({format:info.format,width:info.width,height:info.height},{format:'png',width:64,height:64});
 assert.deepEqual(info.fields,{'alpha:stealth_pngcomp':JSON.stringify({Comment:comment}),'png:Comment':comment,'png:Title':'네 컷','png:Source':'NovelAI Diffusion'});
 const [imageInfo]=createImageTools({cwd:dir}),shown=JSON.parse((await imageInfo.execute('id',{path:'nai.png'})).content[0].text);
 assert.equal(shown.fields['alpha:stealth_pngcomp'],'(same values as the PNG text chunks)');assert.equal(shown.fields['png:Comment'],comment);
 assert.equal((await imageInfo.execute('id',{path:'nai.png',field:'alpha:stealth_pngcomp'})).content[0].text,JSON.stringify({Comment:comment}));
 await assert.rejects(imageInfo.execute('id',{path:'nai.png',field:'png:None'}),/Available: alpha:stealth_pngcomp, png:Comment/);
 assert.equal(sha(fs.readFileSync(file)),before);
});

test('JPEG의 EXIF를 읽고, 이미지가 아닌 파일은 거절한다',t=>{
 const dir=tempDir(t),file=path.join(dir,'photo.jpg'),image=photon.PhotonImage.new_from_byteslice(gradient(40,20));
 fs.writeFileSync(file,withExif(Buffer.from(image.get_bytes_jpeg(90)),{orientation:6,description:'studio shot'}));image.free();
 assert.deepEqual(readImageInfo(file).fields,{'exif:ImageDescription':'studio shot','exif:Orientation':'6'});
 fs.writeFileSync(path.join(dir,'note.txt'),'글');
 assert.throws(()=>readImageInfo(path.join(dir,'note.txt')),/Not a supported image file/);
});

test('image_region은 EXIF로 세운 그림의 좌표로 자른다',async t=>{
 const dir=tempDir(t),image=photon.PhotonImage.new_from_byteslice(gradient(400,200));
 fs.writeFileSync(path.join(dir,'photo.jpg'),withExif(Buffer.from(image.get_bytes_jpeg(90)),{orientation:6,description:'rotated'}));image.free();
 const region=createImageTools({cwd:dir})[1],result=await region.execute('id',{path:'photo.jpg',x:0,y:300,width:200,height:100});
 assert.match(result.content[0].text,/^Region x=0 y=300 200x100 of /);
 await assert.rejects(region.execute('id',{path:'photo.jpg',x:300,y:0,width:50,height:50}),/outside the image \(200x400\)/);
});

test('image_region은 원본의 일부를 원래 해상도로 돌려준다',async t=>{
 const dir=tempDir(t),file=path.join(dir,'page.png');fs.writeFileSync(file,gradient(1000,800));
 const region=createImageTools({cwd:dir})[1],result=await region.execute('id',{path:'page.png',x:900,y:700,width:300,height:300});
 assert.equal(result.content[0].text,`Region x=900 y=700 100x100 of ${file}.`);
 assert.equal(result.content[1].mimeType,'image/png');
 assert.deepEqual((({width,height})=>[width,height])(decode(Buffer.from(result.content[1].data,'base64'))),[100,100]);
 assert.equal(compactToolResult({toolName:'image_region',input:{},content:result.content},{cwd:dir}),undefined,'이미 한도 안이라 다시 줄이지 않는다');
 await assert.rejects(region.execute('id',{path:'page.png',x:1000,y:0,width:10,height:10}),/outside the image \(1000x800\)/);
});

test('이미지 안내는 Pi 세션의 프롬프트에만 실린다',t=>{
 const dir=tempDir(t),file=path.join(dir,'AGENTS.md');fs.writeFileSync(file,'<!-- BEGIN HUMAN FOLDER ORGANIZATION -->\n정책\n<!-- END HUMAN FOLDER ORGANIZATION -->');
 const options={libraryRoot:dir,project:{name:'Fixture',path:dir},folderPolicyFile:file,worker:{id:'w',name:'W',role:'worker'}};
 assert.ok(buildPrompt({...options,imageGuide:true}).includes(IMAGE_GUIDE));
 assert.ok(!buildPrompt(options).includes('image_region'));
 assert.match(IMAGE_GUIDE,/only the 10 most recent images stay in context/);assert.match(IMAGE_GUIDE,/full quality only for your next step/);assert.match(IMAGE_GUIDE,/must not be deleted or overwritten/);
});

test('방금 받은 image_region 세부본은 큰 본문이 허용될 때만 그대로 나가고, 모델이 답한 뒤에는 줄인 사본이 된다',async t=>{
 const dir=tempDir(t);fs.writeFileSync(path.join(dir,'sheet.png'),noisy(900,900));
 const region=createImageTools({cwd:dir})[1],result=await region.execute('id',{path:'sheet.png',x:0,y:0,width:900,height:900}),detailBlock=result.content[1];
 assert.ok(detailBlock.data.length>encoded(IMAGE_LIMITS.maxImageBytes)&&detailBlock.data.length<=encoded(DETAIL_LIMITS.maxImageBytes),'세부본은 보통 한도보다 크고 세부 한도 안이다');
 assert.deepEqual((({width,height})=>[width,height])(decode(Buffer.from(detailBlock.data,'base64'))),[900,900]);
 assert.equal(compactToolResult({toolName:'image_region',input:{},content:result.content},{cwd:dir}),undefined,'세션에는 세부본이 남는다');
 const call={role:'assistant',content:[{type:'toolCall',id:'r1',name:'image_region',arguments:{path:'sheet.png',x:0,y:0,width:900,height:900}}]};
 const fresh=[{role:'user',content:'글자를 읽어 줘'},call,{role:'toolResult',toolCallId:'r1',toolName:'image_region',content:result.content}],memo=new Map();
 assert.equal(limitImages(fresh,IMAGE_LIMITS,memo,{detail:true}),fresh,'큰 본문이 허용되면 세부본 그대로다');
 const reducedContent=limitImages(fresh,IMAGE_LIMITS,memo,{detail:false})[2].content,reduced=reducedContent.find(part=>part.type==='image');
 assert.match(reducedContent[1].text,/^\[Image shown reduced to \d+x\d+ from 900x900: multiply coordinates by /,'줄인 사본에는 줄인 크기와 배율을 적는다');
 assert.equal(reduced.mimeType,'image/jpeg');assert.ok(reduced.data.length<=encoded(IMAGE_LIMITS.maxImageBytes),'허용되지 않으면 보통 한도로 줄인다');
 const answered=[...fresh,{role:'assistant',content:[{type:'text',text:'읽었다'}]},{role:'user',content:'다음'}];
 assert.equal(limitImages(answered,IMAGE_LIMITS,memo,{detail:true})[2].content.find(part=>part.type==='image'),reduced,'모델이 답한 뒤에는 같은 사본이 실린다');
 const failed=[...fresh,{role:'assistant',content:[],stopReason:'error',errorMessage:'503'}];
 assert.equal(limitImages(failed,IMAGE_LIMITS,memo,{detail:true})[2],fresh[2],'오류로 끝난 응답 뒤에 다시 보낼 때는 세부본 그대로다');
 // 한 요청에 실리는 세부본의 합에도 한도가 있다. 넘치는 것은 사본으로 줄인다.
 const many=[{role:'user',content:'여러 곳'},{role:'assistant',content:[]},...Array.from({length:3},(_,i)=>({role:'toolResult',toolCallId:'m'+i,toolName:'image_region',content:[detailBlock]}))];
 const kept=limitImages(many,IMAGE_LIMITS,memo,{detail:true,detailLimits:{...DETAIL_LIMITS,maxEncoded:detailBlock.data.length*2}}).map(message=>Array.isArray(message.content)?message.content.find(part=>part.type==='image')?.data.length:undefined);
 assert.deepEqual(kept.slice(2),[reduced.data.length,detailBlock.data.length,detailBlock.data.length]);
 // read로 읽은 이미지는 방금 받은 것이어도 세부본이 되지 않는다.
 const pasted=[{role:'assistant',content:[]},{role:'toolResult',toolCallId:'x',toolName:'read',content:[detailBlock]}];
 assert.equal(limitImages(pasted,IMAGE_LIMITS,memo,{detail:true})[1].content.find(part=>part.type==='image'),reduced);
});
