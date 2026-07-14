(function(){
  'use strict';
  if(window.__ZETA_MEMORY_BRIDGE_FINAL__){window.__ZETA_MEMORY_BRIDGE_FINAL__.openSettings();return;}
  var script=document.currentScript;
  var base='';
  try{base=new URL(script&&script.src||location.href).origin;}catch{return alert('제타 메모리 브리지 주소를 찾지 못했습니다.');}
  window.__ZMB_BASE_URL__=base;
  function load(src,id){return new Promise(function(resolve,reject){
    var old=document.getElementById(id);if(old)old.remove();
    var s=document.createElement('script');s.id=id;s.src=base+src+'?v=1.7.3';s.onload=resolve;s.onerror=function(){reject(new Error(src+' 로드 실패'));};
    (document.head||document.documentElement).appendChild(s);
  });}
  (async function(){
    try{
      if(!window.ZetaMemoryBridgeCore)await load('/assets/core.js','zmb-final-core');
      await load('/assets/bridge.js','zmb-final-bridge');
    }catch(error){alert('제타 메모리 브리지 실행 실패: '+error.message);}
  })();
})();
