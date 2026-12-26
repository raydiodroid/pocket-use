import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {nativeFailure} from '../lib/startup-diagnostics.js'

test('missing system HEVC support reaches the operator as a typed media error',()=>{
  const failure=nativeFailure({code:'RTMP_HEVC_UNAVAILABLE'})
  assert.equal(failure.stage,'rtmp-media')
  assert.match(failure.message,/HEVC.*H\.264/)
})

test('native webcam policy and demux parse synthetic AVC, codec 12, hvc1 and bounded hvcC across all NAL length sizes',async t=>{
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const output = join(root,'outputs')
  await mkdir(output,{recursive:true})
  const temp = await mkdtemp(join(output,'hevc-test-'))
  t.after(()=>rm(temp,{force:true,recursive:true}))
  const win = process.platform === 'win32'
  const compiler = win ? 'cl.exe' : 'c++'
  const header = join(root,'bridges','windows','native')
  const source = join(temp,'check.cpp')
  const binary = join(temp,win?'check.exe':'check')
  const args = win ? ['/nologo','/std:c++17','/EHsc','/O2','/MT','/W4','/WX','/I'+header,source,'/Fe:'+binary] :
    ['-std=c++17','-Wall','-Wextra','-Werror','-Wconversion','-I'+header,source,'-o',binary]
  const hvcc = new Array(23).fill(0)
  hvcc[0]=1; hvcc[21]=3; hvcc[22]=3
  for (const type of [34,32,33]) hvcc.push(128|type,0,1,0,3,type<<1,1,128)
  const coded = [0x91,...Buffer.from('hvc1'),255,255,254,0,0,0,3,38,1,128]
  await writeFile(source,`#include "win_mf_decoder.hpp"
#include "win_webcam.hpp"
#include <cassert>
using namespace pocket_use::flv;
int main() {
  assert(pocket_use::webcam::policySelfTest());
  std::vector<uint8_t> hvcc{${hvcc.join(',')}};
  for (uint32_t size : {1u,2u,4u}) {
    hvcc[21] = static_cast<uint8_t>(size - 1u);
    const auto config = parseHvcc(hvcc.data(),hvcc.size());
    assert(config && config->nalLength == size && config->annexB.size() == 21u);
    assert(config->annexB == std::vector<uint8_t>({0,0,0,1,64,1,128,0,0,0,1,66,1,128,0,0,0,1,68,1,128}));
  }
  for (size_t n=0;n<hvcc.size();++n) assert(!parseHvcc(hvcc.data(),n));
  for (size_t i : {0u,21u,22u,23u,24u,27u,28u,29u}) {
    auto bad = hvcc;
    bad[i] = static_cast<uint8_t>(i==21u ? 2u : i==29u ? 0u : 255u);
    assert(!parseHvcc(bad.data(),bad.size()));
  }
  const std::vector<uint8_t> coded{${coded.join(',')}};
  for (size_t n=0;n<=8u;++n) assert(!parseVideoTag(std::vector<uint8_t>(coded.data(),coded.data()+n)));
  auto tag = parseVideoTag(coded);
  assert(tag && tag->hevc && tag->keyframe && tag->compositionMs==-2 && tag->offset==8u && tag->packet==1u);
  tag = parseVideoTag({0x93,'h','v','c','1',3,38,1,128});
  assert(tag && tag->hevc && tag->compositionMs==0 && tag->offset==5u && tag->packet==1u);
  tag = parseVideoTag({0x90,'h','v','c','1',1});
  assert(tag && tag->hevc && tag->packet==0u);
  tag = parseVideoTag({0x1c,1,0,0,2,1});
  assert(tag && tag->hevc && tag->compositionMs==2);
  tag = parseVideoTag({0x17,1,0,0,0,1});
  assert(tag && !tag->hevc && tag->keyframe && tag->packet==1u);
  assert(!parseVideoTag({0x93,'a','v','0','1',1}));
  assert(!parseVideoTag({0x94,'h','v','c','1',1}));
  assert(!parseVideoTag({0x1c,2,0,0,0,1}));
  for (int i=0;i<64;++i) {
    const uint8_t nal[]{static_cast<uint8_t>(i<<1),1};
    assert(hevcNalType(nal,2)==i && hevcKeyframe(i)==(i>=19 && i<=21));
  }
}`)
  const compile=spawnSync(compiler,args,{cwd:temp,encoding:'utf8',timeout:30000})
  if (compile.error?.code === 'ENOENT') return t.skip('C++17 toolchain unavailable')
  assert.equal(compile.status,0,compile.error?.message ?? compile.stdout+compile.stderr)
  const check=spawnSync(binary,[],{cwd:temp,encoding:'utf8',timeout:10000})
  assert.equal(check.status,0,check.error?.message ?? check.stdout+check.stderr)
})
