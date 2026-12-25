import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { generateAss } from '../core/captions.mjs';
import { getFfmpegBin } from '../core/config.mjs';
import { renderSubtitlePngTrack } from '../core/subtitle-png.mjs';
import { stylePreview, captionGeometry } from '../public/caption-style.mjs';

const cues = [{text:'知识诅咒', startMs:0, endMs:1000}];
test('boxed styles share the preview palette with ASS and do not stroke the text', () => {
  const node = {style:{}};
  for (const style of ['clean_outline','soft_pill','dark_ink']) {
    stylePreview(node,style);
    const track = generateAss(cues,{style,width:1080,height:1920});
    const fields = track.split('\n').find(line=>line.startsWith('Style: ')).split(',');
    assert.equal(fields[15],style==='clean_outline' ? '1':'3');
    if (style==='dark_ink') {
      assert.match(node.style.background,/250,248,244/);
      assert.equal(node.style.webkitTextStroke,'0');
      assert.match(node.style.color,/20,22,26/);
      assert.equal(fields[3],'&H001A1614');
      assert.equal(fields[5],'&H19F4F8FA');
    }
  }
});

test('dark ink renders a translucent light plate and solid opaque strokes in the native image', {
  skip:!['darwin','win32'].includes(process.platform),
},async t=>{
  const workDir=mkdtempSync(path.join(tmpdir(),'lite-ink-'));
  t.after(()=>rmSync(workDir,{recursive:true,force:true}));
  const width=1080,height=1920;
  await renderSubtitlePngTrack({cues,totalDurationMs:1000,width,height,style:'dark_ink',workDir});
  const pixels=execFileSync(getFfmpegBin(),[
    '-v','error','-i',path.join(workDir,'sub_pngs','cue_0001.png'),
    '-pix_fmt','rgba','-f','rawvideo','pipe:1',
  ],{maxBuffer:width*height*4+4096});
  const bottom=height-captionGeometry(width,height).margin;
  let light=0,dark=0,whiteStrokes=0;
  for(let y=bottom-110;y<bottom;y++) for(let x=445;x<635;x++){
    const i=(y*width+x)*4;
    const r=pixels[i],g=pixels[i+1],b=pixels[i+2],a=pixels[i+3];
    if(a>=220 && a<=235 && Math.min(r,g,b)>210) light++;
    if(a>250 && Math.max(r,g,b)<50) dark++;
    if(a>250 && Math.min(r,g,b)>235) whiteStrokes++;
  }
  assert.ok(light>5000,'missing light background');
  assert.ok(dark>1600,'missing dark glyphs');
  assert.equal(whiteStrokes,0,'unexpected white lines inside the text');
});
