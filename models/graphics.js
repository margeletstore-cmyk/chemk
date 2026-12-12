(function(){
 "use strict";
 const presets={
  low:{shadowMapSize:512,reflections:false,reflectionIntensity:0,weaponReflectionIntensity:0},
  balanced:{shadowMapSize:1024,reflections:true,reflectionIntensity:.45,weaponReflectionIntensity:.025},
  high:{shadowMapSize:1536,reflections:true,reflectionIntensity:.7,weaponReflectionIntensity:.035},
  ultra:{shadowMapSize:2048,reflections:true,reflectionIntensity:1,weaponReflectionIntensity:.05}
 };
 const sunDirection=new THREE.Vector3(.08,.62,.78).normalize();
 function applyViewmodelMaterial(material,preset){
  if(!material||!material.isMeshStandardMaterial)return;
  const isSkin=/arm|hand|glove|skin/i.test(material.name);
  const roughnessFloor=isSkin ? .82 : .68;
  const metalnessCeiling=isSkin ? .04 : .35;
  material.envMapIntensity=preset.weaponReflectionIntensity;
  material.roughness=Math.max(material.roughness,roughnessFloor);
  material.metalness=Math.min(material.metalness,metalnessCeiling);
  if(!material.userData.chemkRoughnessFloor){
   const originalOnBeforeCompile=material.onBeforeCompile;
   const originalProgramCacheKey=material.customProgramCacheKey.bind(material);
   material.onBeforeCompile=function(shader,renderer){
    originalOnBeforeCompile.call(this,shader,renderer);
    shader.fragmentShader=shader.fragmentShader.replace(
     "#include <roughnessmap_fragment>",
     `#include <roughnessmap_fragment>\nroughnessFactor = max(roughnessFactor, ${roughnessFloor.toFixed(2)});`
    );
   };
   material.customProgramCacheKey=function(){return `${originalProgramCacheKey()}|chemk-roughness-${roughnessFloor}`};
   material.userData.chemkRoughnessFloor=true;
   material.needsUpdate=true;
  }
 }
 function applyViewmodel(root,quality){
  const preset=presets[quality]||presets.balanced;
  root.traverse(object=>{
   if(!object.isMesh)return;
   const materials=Array.isArray(object.material)?object.material:[object.material];
   materials.forEach(material=>applyViewmodelMaterial(material,preset));
  });
 }
 function apply(renderer,scene,mapId,bounds,settings){
  const preset=presets[settings.quality]||presets.balanced;
  renderer.toneMapping=THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure=1;
  renderer.outputEncoding=THREE.sRGBEncoding;
  renderer.shadowMap.type=THREE.PCFSoftShadowMap;
  const shadowEnabled=Boolean(scene&&settings.shadows==="Да");
  renderer.shadowMap.enabled=shadowEnabled;
  renderer.shadowMap.autoUpdate=shadowEnabled;
  if(!scene)return;
  const graphics=scene.userData.graphics;
  if(!graphics)return;
  scene.environment=settings.reflections==="Да"&&preset.reflections?graphics.skyTexture:null;
  scene.traverse(object=>{
   if(!object.isMesh)return;
   const isViewmodel=(object.layers.mask&2)!==0;
   const reflectionIntensity=isViewmodel?preset.weaponReflectionIntensity:preset.reflectionIntensity;
   const materials=Array.isArray(object.material)?object.material:[object.material];
   materials.forEach(material=>{
    if(!material||!material.isMeshStandardMaterial)return;
    if(isViewmodel){
     applyViewmodelMaterial(material,preset);
     return;
    }
    if(material.envMapIntensity!==reflectionIntensity){
     material.envMapIntensity=reflectionIntensity;
     material.needsUpdate=true;
    }
   });
  });
  if(settings.fog==="Да"&&mapId==="dust2"&&bounds){
   const size=bounds.getSize(new THREE.Vector3());
   const far=Math.max(70,size.length()*.8);
   scene.fog=new THREE.Fog(0xc8b89e,far*.35,far);
  }else scene.fog=null;
  if(graphics.sun){
   graphics.sun.castShadow=shadowEnabled;
   graphics.sun.shadow.mapSize.set(preset.shadowMapSize,preset.shadowMapSize);
   graphics.sun.shadow.camera.updateProjectionMatrix();
  }
 }
 window.GameGraphics={apply,applyViewmodel,sunDirection};
})();
