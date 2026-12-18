// SPDX-License-Identifier: MPL-2.0
import { nativeImage } from 'electron'

/** Only generated static artwork is rasterized. Imported GIF and WebP keep their original bytes. */
export function fitGeneratedSticker(dataUrl:string) {
  const bitmap=nativeImage.createFromDataURL(dataUrl)
  if (bitmap.isEmpty()) throw new Error('未能读取生成的图片。')
  const {width,height}=bitmap.getSize()
  const side=Math.min(width,height)
  return bitmap.crop({x:Math.floor((width-side)/2),y:Math.floor((height-side)/2),width:side,height:side})
    .resize({width:256,height:256,quality:'best'}).toPNG()
}

// GIF LZW with a 9-bit dictionary. Clear before the 10-bit transition so each
// frame uses the same bit width, while still compressing long runs of one color.
function gifImageData(pixels:Buffer) {
  const packed:number[]=[]
  let bits=0, count=0
  const emit=(code:number)=>{
    bits |= code << count
    count += 9
    while(count>=8){packed.push(bits & 255);bits >>>= 8;count-=8}
  }
  const dictionary=new Map<number,number>()
  emit(256)
  let prefix=pixels[0]!
  for (const next of pixels.subarray(1)) {
    const pair=(prefix<<8)|next, known=dictionary.get(pair)
    if(known!==undefined){prefix=known;continue}
    emit(prefix)
    if(dictionary.size<251) dictionary.set(pair,dictionary.size+258)
    else {emit(256);dictionary.clear()}
    prefix=next
  }
  emit(prefix);emit(257)
  if(count)packed.push(bits & 255)
  const data=Buffer.from(packed), blocks=[Buffer.from([8])]
  for(let i=0;i<data.length;i+=255){
    const block=data.subarray(i,i+255)
    blocks.push(Buffer.from([block.length]),block)
  }
  return Buffer.concat([...blocks,Buffer.from([0])])
}
export function animatedSecretarySticker(dataUrl:string) {
  const image=nativeImage.createFromDataURL(dataUrl)
  const {width,height}=image.getSize()
  if(width<2 || height<2)throw new Error('无法读取四格表情分镜。')
  const palette=Buffer.alloc(256*3)
  for(let color=0;color<256;color++){
    palette[color*3]=Math.round((color>>>5)*255/7)
    palette[color*3+1]=Math.round(((color>>>2)&7)*255/7)
    palette[color*3+2]=(color&3)*85
  }
  const frames=[Buffer.from('GIF89a'),Buffer.from([0,1,0,1,0xf7,0,0]),palette,
    Buffer.from([0x21,0xff,11]),Buffer.from('NETSCAPE2.0'),Buffer.from([3,1,0,0,0])]
  for(let i=0;i<4;i++){
    const x=Math.floor(i%2*width/2),y=Math.floor(Math.floor(i/2)*height/2)
    const bitmap=image.crop({x,y,width:Math.floor((i%2+1)*width/2)-x,height:Math.floor((Math.floor(i/2)+1)*height/2)-y})
      .resize({width:256,height:256,quality:'best'}).toBitmap()
    const pixels=Buffer.alloc(256*256)
    for(let n=0;n<pixels.length;n++){
      // nativeImage exposes premultiplied BGRA. Composite over the storyboard's white background.
      const white=255-bitmap[n*4+3]!
      pixels[n]=(Math.min(255,bitmap[n*4+2]!+white)&224)|((Math.min(255,bitmap[n*4+1]!+white)>>>3)&28)|(Math.min(255,bitmap[n*4]!+white)>>>6)
    }
    frames.push(Buffer.from([0x21,0xf9,4,4,22,0,0,0,0x2c,0,0,0,0,0,1,0,1,0]),gifImageData(pixels))
  }
  return Buffer.concat([...frames,Buffer.from([0x3b])])
}
