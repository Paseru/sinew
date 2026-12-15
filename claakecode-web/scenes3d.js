/* ==========================================================================
   Claake Code — « Brise de Clairière » (WebGL haute performance Three.js)
   1 draw call GPU instancié pour les 150 feuilles, shader de brume analytique,
   mise en pause onglet masqué, zéro getBoundingClientRect au scroll.
   ========================================================================== */

(() => {
  if (typeof window.THREE === 'undefined') return;
  const THREE = window.THREE;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  const canvas = document.querySelector('[data-webgl-world]');
  if (!canvas) return;

  function boot() {
    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        alpha: true,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance',
      });
    } catch {
      return;
    }

    // Cap DPR to 1.25 for silky 60fps even with frosted backdrop-filter layers
    const getDpr = () => Math.min(window.devicePixelRatio || 1, 1.25);
    renderer.setPixelRatio(getDpr());
    renderer.setSize(window.innerWidth, window.innerHeight, false);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 0.1, 100);
    camera.position.set(0, 0, 8.0);

    const sharedUniforms = {
      uTime: { value: 0 },
      uWind: { value: 0 },
      uTheme: { value: document.documentElement.getAttribute('data-theme') === 'light' ? 1 : 0 },
      uScroll: { value: 0 },
      uSpiral: { value: 0 },
      uSanctuary: { value: 0 },
      uCompact: { value: 0 },
      uStillness: { value: 0 },
      uLockTone: { value: 0 },
      uGustTime: { value: 9.0 },
      uGustOrigin: { value: new THREE.Vector2(0, 0) },
      uPointer: { value: new THREE.Vector2(0, 0) },
      uPixelRatio: { value: getDpr() },
    };

    // =========================================================================
    // 1. ANALYTICAL CANOPY MIST (1 draw call, zero FBM loop -> ~15x faster GPU)
    // =========================================================================
    const skyGeo = new THREE.PlaneGeometry(48, 30, 1, 1);
    const skyMat = new THREE.ShaderMaterial({
      uniforms: sharedUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        precision mediump float;

        uniform float uTime;
        uniform float uTheme;
        uniform float uScroll;
        uniform float uCompact;
        uniform float uLockTone;
        uniform vec2 uPointer;

        varying vec2 vUv;

        void main() {
          vec2 p = vUv * 2.0 - 1.0;
          float t = uTime * 0.08;

          // Diffused Claake botanical lantern aura
          vec2 lumPos = vec2(0.06 + uPointer.x * 0.08, 0.04 - uScroll * 0.1 + uPointer.y * 0.06);
          float dLum = length((p - lumPos) * vec2(1.15, 1.0));
          float halo = exp(-dLum * 1.55) * 0.52 + exp(-dLum * 3.8) * (0.24 + uCompact * 0.42);

          // Soft diagonal canopy light shafts
          float beam = (p.x * 0.68 - p.y * 0.42) * 2.2 + t * 0.5;
          float rays = pow(max(0.0, sin(beam) * 0.5 + 0.5), 3.0)
                     * smoothstep(1.2, 0.05, abs(p.x + 0.1));

          // Ultra-fast analytical drifting mist (zero multi-octave loop)
          float m1 = sin(p.x * 2.3 + t + sin(p.y * 1.9 - t * 0.6)) * 0.5 + 0.5;
          float m2 = cos(p.y * 2.7 - t * 0.7 + cos(p.x * 1.8 + t * 0.4)) * 0.5 + 0.5;
          float mist = m1 * 0.58 + m2 * 0.42;

          vec3 mistDark   = vec3(0.11, 0.25, 0.18);
          vec3 mistLight  = vec3(0.86, 0.93, 0.89);
          vec3 mistCol    = mix(mistDark, mistLight, uTheme);

          vec3 warmDark   = vec3(0.24, 0.56, 0.37);
          vec3 warmLight  = vec3(0.83, 0.92, 0.86);
          vec3 amberLock  = vec3(0.84, 0.62, 0.18);
          vec3 quietRed   = vec3(0.76, 0.26, 0.26);

          vec3 warmCol = mix(warmDark, warmLight, uTheme);
          if (uLockTone > 0.01 && uLockTone <= 1.0) {
            warmCol = mix(warmCol, amberLock, uLockTone);
          } else if (uLockTone > 1.0) {
            warmCol = mix(amberLock, quietRed, clamp(uLockTone - 1.0, 0.0, 1.0));
          }

          vec3 col = mix(mistCol, warmCol, clamp(halo * 1.15 + rays * 0.52, 0.0, 1.0));
          float alpha = clamp(
            (mist * mix(0.20, 0.14, uTheme)) +
            (halo * mix(0.30, 0.16, uTheme)) +
            (rays * mix(0.14, 0.08, uTheme)),
            0.0,
            0.44
          );

          gl_FragColor = vec4(col, alpha);
        }
      `,
    });

    const sky = new THREE.Mesh(skyGeo, skyMat);
    sky.position.set(0, 0, -18);
    sky.renderOrder = -10;
    scene.add(sky);

    const world = new THREE.Group();
    scene.add(world);

    // =========================================================================
    // 2. 150 GPU-INSTANCED 3D BOTANICAL LEAVES (1 SINGLE DRAW CALL, 0ms CPU!)
    //    All drift, spiral, halo, gust swirl, pointer breeze & 3D rotation run
    //    directly in the vertex shader on the GPU.
    // =========================================================================
    const leafShape = new THREE.Shape();
    leafShape.moveTo(0, -0.52);
    leafShape.bezierCurveTo(0.3, -0.22, 0.34, 0.24, 0, 0.56);
    leafShape.bezierCurveTo(-0.34, 0.24, -0.3, -0.22, 0, -0.52);

    const baseLeaf = new THREE.ShapeGeometry(leafShape, 9);
    const pAttr = baseLeaf.attributes.position;
    for (let i = 0; i < pAttr.count; i++) {
      const x = pAttr.getX(i);
      const y = pAttr.getY(i);
      pAttr.setZ(i, (x * x) * 0.44 - (y * y) * 0.15);
    }
    baseLeaf.computeVertexNormals();

    const LEAF_COUNT = 150;
    const instGeo = new THREE.InstancedBufferGeometry();
    instGeo.index = baseLeaf.index;
    instGeo.attributes.position = baseLeaf.attributes.position;
    instGeo.attributes.normal = baseLeaf.attributes.normal;
    instGeo.instanceCount = LEAF_COUNT;

    const aBasePos = new Float32Array(LEAF_COUNT * 3);
    const aMotion  = new Float32Array(LEAF_COUNT * 4); // x: phase, y: speed, z: scale, w: isCream
    const aOrbit   = new Float32Array(LEAF_COUNT * 4); // x: ang, y: rad, z: ringIdx, w: rotSign

    for (let i = 0; i < LEAF_COUNT; i++) {
      const i3 = i * 3;
      const i4 = i * 4;
      const r1 = Math.abs(Math.sin(i * 19.31) * 43758.5453) % 1;
      const r2 = Math.abs(Math.sin(i * 73.17 + 1.1) * 24634.6345) % 1;
      const r3 = Math.abs(Math.sin(i * 41.89 + 2.3) * 19191.1919) % 1;

      aBasePos[i3]     = (r1 - 0.5) * 14.5;
      aBasePos[i3 + 1] = (r2 - 0.5) * 8.6;
      aBasePos[i3 + 2] = (r3 - 0.5) * 7.0 - 1.0;

      aMotion[i4]     = r1 * Math.PI * 2;
      aMotion[i4 + 1] = 0.2 + r2 * 0.3;
      aMotion[i4 + 2] = 0.15 + r3 * 0.28;
      aMotion[i4 + 3] = i % 3 === 0 ? 1.0 : 0.0;

      aOrbit[i4]     = (i / LEAF_COUNT) * Math.PI * 6.0;
      aOrbit[i4 + 1] = 1.45 + r1 * 2.35;
      aOrbit[i4 + 2] = i % 3;
      aOrbit[i4 + 3] = (r2 - 0.5) * 1.4;
    }

    instGeo.setAttribute('aBasePos', new THREE.InstancedBufferAttribute(aBasePos, 3));
    instGeo.setAttribute('aMotion', new THREE.InstancedBufferAttribute(aMotion, 4));
    instGeo.setAttribute('aOrbit', new THREE.InstancedBufferAttribute(aOrbit, 4));

    const leafMat = new THREE.ShaderMaterial({
      uniforms: sharedUniforms,
      transparent: true,
      side: THREE.DoubleSide,
      depthWrite: false,
      vertexShader: /* glsl */ `
        attribute vec3 aBasePos;
        attribute vec4 aMotion;
        attribute vec4 aOrbit;

        uniform float uWind;
        uniform float uSpiral;
        uniform float uSanctuary;
        uniform float uCompact;
        uniform float uGustTime;
        uniform vec2 uGustOrigin;
        uniform vec2 uPointer;

        varying vec2 vLeafUv;
        varying vec3 vNorm;
        varying vec3 vWPos;
        varying float vIsCream;

        mat3 rotXYZ(vec3 r) {
          vec3 c = cos(r), s = sin(r);
          mat3 rx = mat3(1.0, 0.0, 0.0, 0.0, c.x, -s.x, 0.0, s.x, c.x);
          mat3 ry = mat3(c.y, 0.0, s.y, 0.0, 1.0, 0.0, -s.y, 0.0, c.y);
          mat3 rz = mat3(c.z, -s.z, 0.0, s.z, c.z, 0.0, 0.0, 0.0, 1.0);
          return rz * ry * rx;
        }

        void main() {
          float phase = aMotion.x;
          float speed = aMotion.y;
          float sc    = aMotion.z;
          vIsCream    = aMotion.w;
          vLeafUv     = position.xy;

          // State A: Gentle horizontal breeze across entire viewport
          float dxWrap = mod(aBasePos.x + uWind * speed * 0.8 + 7.5, 15.0) - 7.5;
          vec3 pDrift = vec3(
            dxWrap,
            aBasePos.y + sin(uWind * 0.62 + phase) * 0.52,
            aBasePos.z + cos(uWind * 0.42 + phase) * 0.45
          );

          // State B: RLM Prime rising lantern spiral
          float spAng = aOrbit.x + uWind * 0.35;
          float spRad = aOrbit.y * (1.0 - uCompact * 0.68);
          vec3 pSpiral = vec3(
            cos(spAng) * spRad,
            mod(aBasePos.y + uWind * 0.34 + 4.3, 8.6) - 4.3,
            sin(spAng) * spRad - 0.6
          );

          // State C: SQL Vault suspended halo across full height
          float saAng = aOrbit.x + uWind * 0.08;
          float saRad = 2.4 + aOrbit.z * 0.95;
          vec3 pSanct = vec3(
            cos(saAng) * saRad,
            sin(saAng * 2.0 + phase) * 1.45 + aBasePos.y * 0.25,
            sin(saAng) * saRad - 1.0
          );

          vec3 center = mix(pDrift, pSpiral, uSpiral);
          center = mix(center, pSanct, uSanctuary);

          // Click gust swirl
          float gustAmp = exp(-uGustTime * 0.85) * sin(min(uGustTime * 3.0, 3.14159));
          if (gustAmp > 0.01) {
            vec2 gOff = center.xy - vec2(uGustOrigin.x * 3.8, uGustOrigin.y * 2.6);
            float gd = length(gOff);
            if (gd < 3.6 && gd > 0.001) {
              float push = (3.6 - gd) * 0.14 * gustAmp;
              vec2 gDir = gOff / gd;
              center.x += gDir.x * push - gDir.y * push * 0.5;
              center.y += gDir.y * push + push * 0.4;
            }
          }

          // Cursor breeze deflection
          vec2 pOff = center.xy - vec2(uPointer.x * 3.8, uPointer.y * 2.6);
          float pd = length(pOff);
          if (pd < 2.0 && pd > 0.001) {
            float f = (2.0 - pd) * 0.22;
            vec2 pDir = pOff / pd;
            center.x += pDir.x * f;
            center.y += pDir.y * f + f * 0.25;
          }

          center.xy *= vec2(1.0 - uCompact * 0.45, 1.0 - uCompact * 0.35);

          // Local sculpted leaf rotation & scale
          vec3 euler = vec3(
            phase + uWind * aOrbit.w * 0.55,
            phase * 0.7 + uWind * aOrbit.w * 0.65,
            uWind * aOrbit.w * 0.38
          );
          mat3 R = rotXYZ(euler);
          vec3 localPos = R * (position * vec3(sc, sc * 1.28, sc));
          vec3 localNorm = R * normal;

          vec4 wp = modelMatrix * vec4(center + localPos, 1.0);
          vWPos = wp.xyz;
          vNorm = normalize(mat3(modelMatrix) * localNorm);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        precision mediump float;

        uniform float uTheme;
        uniform float uLockTone;

        varying vec2 vLeafUv;
        varying vec3 vNorm;
        varying vec3 vWPos;
        varying float vIsCream;

        void main() {
          vec3 N = normalize(vNorm);
          if (!gl_FrontFacing) N = -N;
          vec3 V = normalize(cameraPosition - vWPos);
          vec3 L = normalize(vec3(-0.38, 0.82, 0.52));
          float rim = pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 1.75);
          float lit = max(dot(N, L), 0.0);

          float midrib = smoothstep(0.032, 0.004, abs(vLeafUv.x)) * smoothstep(0.52, -0.38, vLeafUv.y);

          vec3 sage  = mix(vec3(0.26, 0.68, 0.44), vec3(0.14, 0.46, 0.28), uTheme);
          vec3 cream = mix(vec3(0.88, 0.85, 0.74), vec3(0.24, 0.56, 0.37), uTheme);
          vec3 mint  = mix(vec3(0.73, 0.90, 0.79), vec3(0.38, 0.72, 0.50), uTheme);
          vec3 amber = vec3(0.96, 0.73, 0.25);
          vec3 red   = vec3(0.95, 0.38, 0.38);

          vec3 base = mix(sage, cream, vIsCream);
          if (uLockTone > 0.01 && uLockTone <= 1.0) base = mix(base, amber, uLockTone);
          else if (uLockTone > 1.0) base = mix(amber, red, clamp(uLockTone - 1.0, 0.0, 1.0));

          vec3 rimCol = mix(cream, mint, vIsCream);
          vec3 col = base * (0.48 + lit * 0.52) + rimCol * (rim * 0.66 + midrib * 0.5);
          float tip = smoothstep(0.58, 0.12, abs(vLeafUv.y));
          float alpha = (0.38 + rim * 0.38 + midrib * 0.2) * (0.62 + tip * 0.38) * mix(0.86, 0.84, uTheme);
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });

    const leavesMesh = new THREE.Mesh(instGeo, leafMat);
    leavesMesh.frustumCulled = false;
    world.add(leavesMesh);

    // =========================================================================
    // 3. 900 BREATHING CLAAKE DEWLIGHT FIREFLIES (1 draw call, lower fill-rate)
    // =========================================================================
    const FLY_COUNT = 900;
    const posClearing  = new Float32Array(FLY_COUNT * 3);
    const posSpiral    = new Float32Array(FLY_COUNT * 3);
    const posSanctuary = new Float32Array(FLY_COUNT * 3);
    const flySeeds     = new Float32Array(FLY_COUNT * 3);

    for (let i = 0; i < FLY_COUNT; i++) {
      const i3 = i * 3;
      const f = i / FLY_COUNT;
      const r1 = Math.abs(Math.sin(i * 12.9898) * 43758.5453) % 1;
      const r2 = Math.abs(Math.sin(i * 78.233 + 1.7) * 24634.6345) % 1;
      const r3 = Math.abs(Math.sin(i * 45.164 + 3.1) * 19191.1919) % 1;

      posClearing[i3]     = (r1 - 0.5) * 15.0;
      posClearing[i3 + 1] = (r2 - 0.5) * 8.8;
      posClearing[i3 + 2] = (r3 - 0.5) * 7.8 - 1.0;

      const arm = (i % 3) * (Math.PI * 2 / 3);
      const sa = f * Math.PI * 8.0 + arm;
      const sr = 0.85 + Math.sin(f * Math.PI) * 2.25 + (r1 - 0.5) * 0.55;
      posSpiral[i3]     = Math.cos(sa) * sr;
      posSpiral[i3 + 1] = (f - 0.5) * 6.0 + (r2 - 0.5) * 0.4;
      posSpiral[i3 + 2] = Math.sin(sa) * sr - 0.6;

      const ringIdx = i % 3;
      const rr = 2.0 + ringIdx * 1.15 + (r1 - 0.5) * 0.35;
      const ra = f * Math.PI * 2.0 * 7.0 + r2 * 0.8;
      posSanctuary[i3]     = Math.cos(ra) * rr;
      posSanctuary[i3 + 1] = Math.sin(ra * 2.0 + ringIdx) * 0.55 + (r3 - 0.5) * 1.8;
      posSanctuary[i3 + 2] = Math.sin(ra) * rr - 1.0;

      flySeeds[i3]     = 0.5 + Math.pow(r1, 2.1) * 1.85;
      flySeeds[i3 + 1] = r2 * Math.PI * 2;
      flySeeds[i3 + 2] = r3;
    }

    const flyGeo = new THREE.BufferGeometry();
    flyGeo.setAttribute('position', new THREE.BufferAttribute(posClearing, 3));
    flyGeo.setAttribute('aSpiral', new THREE.BufferAttribute(posSpiral, 3));
    flyGeo.setAttribute('aSanctuary', new THREE.BufferAttribute(posSanctuary, 3));
    flyGeo.setAttribute('aSeed', new THREE.BufferAttribute(flySeeds, 3));

    const flyMat = new THREE.ShaderMaterial({
      uniforms: sharedUniforms,
      transparent: true,
      depthWrite: false,
      vertexShader: /* glsl */ `
        attribute vec3 aSpiral;
        attribute vec3 aSanctuary;
        attribute vec3 aSeed;

        uniform float uTime;
        uniform float uSpiral;
        uniform float uSanctuary;
        uniform float uCompact;
        uniform float uStillness;
        uniform float uGustTime;
        uniform vec2 uGustOrigin;
        uniform vec2 uPointer;
        uniform float uPixelRatio;

        varying float vTone;
        varying float vBreath;

        void main() {
          vec3 p = mix(position, aSpiral, uSpiral);
          p = mix(p, aSanctuary, uSanctuary);

          float t = uTime * (1.0 - uStillness * 0.92);
          float rotAng = t * (0.035 + uSpiral * 0.24 + uSanctuary * 0.04);
          float ca = cos(rotAng), sa = sin(rotAng);
          p.xz = mat2(ca, -sa, sa, ca) * p.xz;

          p.x += sin(t * 0.42 + aSeed.y) * 0.28 * (1.0 - uCompact * 0.65);
          p.y += cos(t * 0.36 + aSeed.y * 1.3) * 0.24 * (1.0 - uCompact * 0.65);
          p *= (1.0 - uCompact * 0.72);

          vec2 gustXY = uGustOrigin * 3.8;
          float dGust = length(p.xy - gustXY);
          float wave = exp(-abs(dGust - uGustTime * 2.4) * 0.85) * exp(-uGustTime * 0.65);
          p.y += wave * 0.55;
          p.x += wave * sin(aSeed.y) * 0.28;

          vec2 dp = p.xy - uPointer * 3.8;
          float dist = length(dp);
          if (dist < 1.9) {
            float push = (1.9 - dist) * 0.16;
            p.xy += normalize(dp + vec2(0.001)) * push;
            p.y += push * 0.42;
          }

          vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mvPosition;

          float breath = 0.28 + 0.72 * pow(0.5 + 0.5 * sin(uTime * (0.68 + aSeed.x * 0.35) + aSeed.y), 1.6);
          vBreath = breath * smoothstep(18.0, 2.2, -mvPosition.z);
          vTone = aSeed.z;

          float ptSize = (14.0 + aSeed.x * 26.0 * (0.65 + breath * 0.35)) * uPixelRatio;
          gl_PointSize = clamp(ptSize / max(1.4, -mvPosition.z), 1.8, 16.0);
        }
      `,
      fragmentShader: /* glsl */ `
        precision mediump float;

        uniform float uTheme;
        uniform float uLockTone;

        varying float vTone;
        varying float vBreath;

        void main() {
          float d = length(gl_PointCoord - vec2(0.5));
          if (d > 0.5) discard;

          float core = exp(-d * 7.0);
          float aura = smoothstep(0.5, 0.0, d) * 0.36;
          float shape = core + aura;

          vec3 lantern = mix(vec3(0.95, 0.92, 0.83), vec3(0.18, 0.48, 0.31), uTheme);
          vec3 moss    = mix(vec3(0.31, 0.71, 0.47), vec3(0.18, 0.62, 0.37), uTheme);
          vec3 amber   = vec3(0.96, 0.73, 0.25);
          vec3 crimson = vec3(0.96, 0.40, 0.40);

          vec3 accent = moss;
          if (uLockTone > 0.01 && uLockTone <= 1.0) {
            accent = mix(moss, amber, uLockTone);
          } else if (uLockTone > 1.0) {
            accent = mix(amber, crimson, clamp(uLockTone - 1.0, 0.0, 1.0));
          }

          vec3 col = mix(lantern, accent, vTone * 0.82);
          col += vec3(0.24, 0.30, 0.24) * core * (1.0 - uTheme * 0.7);

          gl_FragColor = vec4(col, clamp(shape * vBreath * mix(0.88, 0.64, uTheme), 0.0, 0.92));
        }
      `,
    });

    const fireflies = new THREE.Points(flyGeo, flyMat);
    world.add(fireflies);

    // =========================================================================
    // 4. ZERO-REFLOW CACHED SCROLL CHOREOGRAPHY (No getBoundingClientRect!)
    // =========================================================================
    const pageMode = document.body.dataset.webglMode || 'home';

    const ACT_PRESETS = {
      hero:      { camZ: 8.0, spiral: 0.0, sanctuary: 0.0 },
      workbench: { camZ: 8.9, spiral: 0.0, sanctuary: 0.15 },
      rlm:       { camZ: 7.5, spiral: 1.0, sanctuary: 0.0 },
      vault:     { camZ: 7.7, spiral: 0.0, sanctuary: 1.0 },
      models:    { camZ: 8.6, spiral: 0.0, sanctuary: 0.25 },
      rat:       { camZ: 7.7, spiral: 0.0, sanctuary: 0.85 },
      finale:    { camZ: 7.1, spiral: 0.2, sanctuary: 0.0 },
      legal:     { camZ: 9.2, spiral: 0.0, sanctuary: 0.1 },
    };

    const actSections = Array.from(document.querySelectorAll('[data-scene-act]'));
    let cachedActs = [];
    let cachedMaxScroll = 1;
    let cachedVh = window.innerHeight;

    function measureLayout() {
      cachedVh = window.innerHeight;
      cachedMaxScroll = Math.max(1, document.documentElement.scrollHeight - cachedVh);
      cachedActs = actSections.map(sec => ({
        act: sec.dataset.sceneAct || 'hero',
        top: sec.offsetTop,
        bottom: sec.offsetTop + sec.offsetHeight,
      }));
    }

    let target = { ...(ACT_PRESETS[pageMode === 'rat' ? 'rat' : pageMode === 'legal' ? 'legal' : 'hero']) };
    let cur    = { ...target };

    const dyn = {
      themeTarget: sharedUniforms.uTheme.value,
      scrollRatio: 0,
      compactTarget: 0,
      stillTarget: 0,
      lockToneTarget: 0,
      breezeBoost: 0,
      gustTime: 9.0,
      px: 0,
      py: 0,
      tx: 0,
      ty: 0,
      dragRotX: 0,
      dragRotY: 0,
      dragging: false,
      lx: 0,
      ly: 0,
    };

    function triggerGust(nx = 0, ny = 0) {
      dyn.gustTime = 0;
      sharedUniforms.uGustOrigin.value.set(nx, ny);
    }

    function updateTargetFromScroll() {
      const sy = window.scrollY;
      dyn.scrollRatio = Math.min(1, Math.max(0, sy / cachedMaxScroll));

      if (pageMode === 'rat') { target = { ...ACT_PRESETS.rat }; return; }
      if (pageMode === 'legal') { target = { ...ACT_PRESETS.legal }; return; }
      if (!cachedActs.length) return;

      const mid = sy + cachedVh * 0.48;
      let activeKey = 'hero';
      for (let i = 0; i < cachedActs.length; i++) {
        if (cachedActs[i].top <= mid) activeKey = cachedActs[i].act;
      }
      if (activeKey !== 'vault') {
        dyn.stillTarget = 0;
        dyn.lockToneTarget = 0;
      }
      target = { ...(ACT_PRESETS[activeKey] || ACT_PRESETS.hero) };
    }

    window.addEventListener('pointermove', e => {
      dyn.tx = (e.clientX / window.innerWidth - 0.5) * 2;
      dyn.ty = -(e.clientY / window.innerHeight - 0.5) * 2;
      if (dyn.dragging) {
        dyn.dragRotY += (e.clientX - dyn.lx) * 0.004;
        dyn.dragRotX = Math.max(-0.35, Math.min(0.35, dyn.dragRotX + (e.clientY - dyn.ly) * 0.003));
        dyn.lx = e.clientX;
        dyn.ly = e.clientY;
      }
    }, { passive: true });

    window.addEventListener('pointerdown', e => {
      if (e.target.closest('button, a, input, details, summary, dialog, .workbench, .caliper-panel, .fiche-box')) return;
      dyn.dragging = true;
      dyn.lx = e.clientX;
      dyn.ly = e.clientY;
      triggerGust((e.clientX / window.innerWidth - 0.5) * 2, -(e.clientY / window.innerHeight - 0.5) * 2);
      dyn.breezeBoost = 1.4;
    });

    window.addEventListener('pointerup', () => { dyn.dragging = false; });
    window.addEventListener('pointercancel', () => { dyn.dragging = false; });

    let scrollQueued = false;
    window.addEventListener('scroll', () => {
      if (!scrollQueued) {
        scrollQueued = true;
        requestAnimationFrame(() => {
          updateTargetFromScroll();
          scrollQueued = false;
        });
      }
    }, { passive: true });

    let resizeTimer = 0;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        const w = window.innerWidth;
        const h = window.innerHeight;
        const dpr = getDpr();
        renderer.setPixelRatio(dpr);
        renderer.setSize(w, h, false);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        sharedUniforms.uPixelRatio.value = dpr;
        measureLayout();
        updateTargetFromScroll();
      }, 90);
    }, { passive: true });

    const themeObserver = new MutationObserver(() => {
      const tVal = document.documentElement.getAttribute('data-theme') === 'light' ? 1 : 0;
      dyn.themeTarget = tVal;
      sharedUniforms.uTheme.value = tVal;
      renderer.render(scene, camera);
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    measureLayout();
    updateTargetFromScroll();

    let rafId = 0;
    let last = 0;
    let elapsed = 0;
    let windPhase = 0;

    function render(now) {
      rafId = 0;
      if (document.hidden) {
        last = 0;
        return;
      }

      const dt = last ? Math.min((now - last) / 1000, 0.05) : 0.016;
      last = now;
      elapsed += dt;

      const ease = 1 - Math.exp(-dt * 3.0);
      cur.camZ += (target.camZ - cur.camZ) * ease;
      cur.spiral += (target.spiral - cur.spiral) * ease;
      cur.sanctuary += (target.sanctuary - cur.sanctuary) * ease;

      const ptrEase = 1 - Math.exp(-dt * 3.8);
      dyn.px += (dyn.tx - dyn.px) * ptrEase;
      dyn.py += (dyn.ty - dyn.py) * ptrEase;
      if (!dyn.dragging) {
        const dDecay = Math.exp(-dt * 1.8);
        dyn.dragRotX *= dDecay;
        dyn.dragRotY *= dDecay;
      }

      dyn.breezeBoost *= Math.exp(-dt * 1.7);
      dyn.gustTime = Math.min(12.0, dyn.gustTime + dt);

      const smooth = 1 - Math.exp(-dt * 4.5);
      sharedUniforms.uTheme.value += (dyn.themeTarget - sharedUniforms.uTheme.value) * smooth;
      sharedUniforms.uCompact.value += (dyn.compactTarget - sharedUniforms.uCompact.value) * smooth;
      sharedUniforms.uStillness.value += (dyn.stillTarget - sharedUniforms.uStillness.value) * smooth;
      sharedUniforms.uLockTone.value += (dyn.lockToneTarget - sharedUniforms.uLockTone.value) * smooth;

      windPhase += dt * (1.0 - sharedUniforms.uStillness.value * 0.94) * (1.0 + dyn.breezeBoost);

      sharedUniforms.uTime.value = elapsed;
      sharedUniforms.uWind.value = windPhase;
      sharedUniforms.uScroll.value = dyn.scrollRatio;
      sharedUniforms.uSpiral.value = cur.spiral;
      sharedUniforms.uSanctuary.value = cur.sanctuary;
      sharedUniforms.uGustTime.value = dyn.gustTime;
      sharedUniforms.uPointer.value.set(dyn.px, dyn.py);

      camera.position.z = cur.camZ;
      camera.position.y = Math.sin(elapsed * 0.32) * 0.06 + dyn.py * 0.22;
      camera.position.x = Math.cos(elapsed * 0.24) * 0.08 + dyn.px * 0.28;
      camera.lookAt(0, 0, -1.5);

      world.rotation.y = dyn.dragRotY + dyn.px * 0.08;
      world.rotation.x = dyn.dragRotX - dyn.py * 0.05;

      renderer.render(scene, camera);

      if (!reducedMotion.matches) {
        rafId = requestAnimationFrame(render);
      }
    }

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !reducedMotion.matches && !rafId) {
        last = 0;
        rafId = requestAnimationFrame(render);
      }
    });

    rafId = requestAnimationFrame(render);

    // Public triggers wired to site.js
    window.ClaakeScenes = {
      pulse() {
        triggerGust(0, 0);
        dyn.breezeBoost = 1.4;
      },
      rlmTurn() {
        dyn.compactTarget = 0;
        dyn.stillTarget = 0;
        dyn.lockToneTarget = 0;
        dyn.breezeBoost = 2.6;
        triggerGust(0, 0);
      },
      rlmCompact() {
        dyn.compactTarget = 1.0;
        dyn.stillTarget = 0;
        dyn.lockToneTarget = 0;
        dyn.breezeBoost = 1.8;
        triggerGust(0, 0);
        window.setTimeout(() => { dyn.compactTarget = 0.22; }, 1900);
      },
      vaultMode(mode) {
        if (mode === 'read') {
          dyn.stillTarget = 0;
          dyn.lockToneTarget = 0;
          dyn.breezeBoost = 1.2;
          triggerGust(0, 0);
        } else if (mode === 'locked') {
          dyn.stillTarget = 1.0;
          dyn.lockToneTarget = 1.0;
        } else if (mode === 'unlocked') {
          dyn.stillTarget = 0;
          dyn.lockToneTarget = 0;
          dyn.breezeBoost = 2.2;
          triggerGust(0, 0);
        } else if (mode === 'denied') {
          dyn.stillTarget = 1.0;
          dyn.lockToneTarget = 2.0;
        }
      },
    };
  }

  // Let initial hero typography paint first before WebGL shader compilation
  requestAnimationFrame(boot);
})();
