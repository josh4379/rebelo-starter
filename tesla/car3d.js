// The 3D Model Y at the top of the Tesla page: drag (or use the arrow keys) to
// turn it. tesla.js loads this file only when it is needed, and keeps Tesla's
// own picture on screen if anything here fails. Draws only while something moves.
import {
  BackSide, BoxGeometry, Color, DoubleSide, Group, Mesh, MeshBasicMaterial, NeutralToneMapping,
  PerspectiveCamera, PlaneGeometry, PMREMGenerator, Scene, ShaderMaterial, WebGLRenderer, GLTFLoader,
} from "/tesla/vendor/three-188.min.js";

const MODEL = "/tesla/model-y.glb?v=5";
const RADIANS = Math.PI / 180;
const HOME_YAW = -52 * RADIANS;
const HOME_TILT = 9 * RADIANS;
const TILT = [3 * RADIANS, 32 * RADIANS];
const FOV = 22;
// How long a flick takes to fade, in seconds (to about a third).
const GLIDE = 0.55;
// After this long untouched (ms) the car eases back to the angle it started at;
// the pull is how firmly, per second.
const REST = 1000;
const PULL = 2.6;

// The studio the paint and glass reflect: a room with long soft lights.
// [width, height, x, y, z, brightness]
const STUDIOS = {
  light: {
    room: 0.3, floor: 0.2, exposure: 0.88, shadow: 0.62,
    lights: [[4, 9, 0, 6, 0, 4.2], [9, 1.4, 0, 3.8, 8, 3.2], [1.6, 5, 8, 2.8, 3, 6], [1.2, 5, -8, 2.8, 2, 3.6], [9, 1.2, 0, 3.4, -8, 3.6]],
  },
  dark: {
    room: 0.12, floor: 0.05, exposure: 1, shadow: 0.7,
    lights: [[4, 9, 0, 6, 0, 4.6], [9, 1.2, 0, 3.8, 8, 3.4], [1.6, 5, 8, 2.8, 3, 7], [1.2, 5, -8, 2.8, 2, 4.2], [9, 1.2, 0, 3.4, -8, 4]],
  },
};

const isDark = () => {
  const chosen = document.documentElement.dataset.theme;
  return chosen ? chosen === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
};

function studio(renderer, { room, floor, lights }) {
  const scene = new Scene();
  const grey = (value) => new Color(value, value, value * 1.02);
  const add = (geometry, material, place) => {
    const mesh = new Mesh(geometry, material);
    place(mesh);
    scene.add(mesh);
  };
  const walls = [room, room, room, floor, room, room].map((value) => new MeshBasicMaterial({ color: grey(value), side: BackSide }));
  add(new BoxGeometry(20, 10, 20), walls, (mesh) => mesh.position.set(0, 4.5, 0));
  for (const [width, height, x, y, z, power] of lights) {
    add(new PlaneGeometry(width, height), new MeshBasicMaterial({ color: grey(power), side: DoubleSide }), (mesh) => {
      mesh.position.set(x, y, z);
      mesh.lookAt(0, 0.6, 0);
    });
  }
  const generator = new PMREMGenerator(renderer);
  const target = generator.fromScene(scene, 0.012, 0.1, 40);
  generator.dispose();
  scene.traverse((item) => {
    item.geometry?.dispose();
    [item.material].flat().forEach((material) => material?.dispose());
  });
  return target;
}

// A soft pool of shade under the body, darker where the tyres touch.
function groundShadow() {
  const material = new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: { strength: { value: 0.5 } },
    vertexShader: "varying vec2 p; void main() { p = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: `
      varying vec2 p; uniform float strength;
      float box(vec2 q, vec2 size, float r) { vec2 d = abs(q) - size + r; return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - r; }
      void main() {
        float body = 1.0 - smoothstep(-0.5, 0.5, box(p, vec2(0.92, 2.3), 0.5));
        float under = 1.0 - smoothstep(-0.3, 0.16, box(p, vec2(0.92, 2.2), 0.3));
        vec2 w = vec2(abs(p.x) - 0.785, p.y > 0.0 ? p.y - 1.45 : p.y + 1.44);
        float tyre = 1.0 - smoothstep(-0.05, 0.13, box(w, vec2(0.13, 0.13), 0.05));
        float shade = 1.0 - (1.0 - body * 0.42) * (1.0 - under * 0.6) * (1.0 - tyre * 0.75);
        gl_FragColor = vec4(0.0, 0.0, 0.0, shade * strength);
      }`,
  });
  const mesh = new Mesh(new PlaneGeometry(4.6, 7.4), material);
  mesh.rotation.x = Math.PI / 2;
  mesh.scale.z = -1;
  material.side = DoubleSide;
  mesh.position.y = 0.002;
  mesh.renderOrder = -1;
  return mesh;
}

// Resolves once the first frame is on screen. `onLost` runs if the browser takes the
// graphics away, when the picture should come back.
export async function showCar(stage, { label, onLost }) {
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  const canvas = document.createElement("canvas");
  canvas.className = "car-3d";
  // Throws where WebGL is missing or blocked.
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "high-performance" });
  renderer.toneMapping = NeutralToneMapping;

  let gltf;
  try {
    gltf = await new GLTFLoader().loadAsync(MODEL);
  } catch (error) {
    renderer.dispose();
    renderer.forceContextLoss();
    throw error;
  }

  const scene = new Scene();
  const camera = new PerspectiveCamera(FOV, 1, 1, 60);
  const car = new Group();
  const shadow = groundShadow();
  car.add(gltf.scene, shadow);
  scene.add(car);
  gltf.scene.traverse((item) => {
    if (!item.isMesh || !item.material.transparent) return;
    item.material.depthWrite = false;
    item.renderOrder = 1;
    // Clear glass is mostly see-through, which would thin its reflections too.
    if (item.material.name === "MY_glassfront") item.material.envMapIntensity = 2.2;
  });

  const studios = {};
  let yaw = HOME_YAW;
  let tilt = HOME_TILT;
  let turn = 0; // radians a second
  let lean = 0;
  let goal = null; // where the arrow keys are heading
  let drag = null;
  let home = null; // the starting angle, while easing back to it
  let resting = 0; // timer until that begins
  let frame = 0;
  let last = 0;
  let onScreen = true;
  let ended = false;

  function applyTheme() {
    const name = isDark() ? "dark" : "light";
    studios[name] ||= studio(renderer, STUDIOS[name]);
    scene.environment = studios[name].texture;
    renderer.toneMappingExposure = STUDIOS[name].exposure;
    shadow.material.uniforms.strength.value = STUDIOS[name].shadow;
    wake();
  }

  function resize() {
    const { clientWidth: width, clientHeight: height } = stage;
    if (!width || !height) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    draw();
  }

  function draw() {
    // Far enough back for the whole length side-on, or the height on a wide stage.
    const half = Math.tan((FOV / 2) * RADIANS);
    const distance = Math.max(2.6 / (half * camera.aspect), 1.16 / half) + 0.75;
    car.rotation.y = yaw;
    camera.position.set(0, 0.64 + Math.sin(tilt) * distance, Math.cos(tilt) * distance);
    camera.lookAt(0, 0.64, 0);
    renderer.render(scene, camera);
  }

  const nearestHome = () => HOME_YAW + Math.round((yaw - HOME_YAW) / (2 * Math.PI)) * 2 * Math.PI;
  function stay() {
    clearTimeout(resting);
    home = null;
  }
  function restSoon() {
    stay();
    resting = setTimeout(() => {
      if (ended || drag) return;
      goal = null;
      home = nearestHome();
      if (calm.matches) {
        yaw = home;
        tilt = HOME_TILT;
        home = null;
      }
      wake();
    }, REST);
  }
  // One step of a spring that settles without overshooting, exact for any frame
  // rate and starting from the speed it already has. Returns [value, speed].
  function settle(value, speed, target, seconds) {
    const from = value - target;
    const push = speed + PULL * from;
    const fade = Math.exp(-PULL * seconds);
    return [target + (from + push * seconds) * fade, (speed - PULL * push * seconds) * fade];
  }

  function tick(now) {
    frame = 0;
    if (ended || !onScreen) return;
    const seconds = Math.min((now - (last || now - 16)) / 1000, 0.05);
    last = now;
    if (goal != null) {
      yaw += (goal - yaw) * (1 - Math.exp(-seconds * 9));
      if (Math.abs(goal - yaw) < 0.0005) goal = null;
    } else if (drag) {
      // Follow the finger through a very short lag, which hides uneven touch events.
      const follow = 1 - Math.exp(-seconds * 38);
      const from = yaw;
      const fromTilt = tilt;
      yaw += (drag.yaw - yaw) * follow;
      tilt += (drag.tilt - tilt) * follow;
      if (seconds > 0) {
        const blend = 1 - Math.exp(-seconds * 18);
        turn += ((yaw - from) / seconds - turn) * blend;
        lean += ((tilt - fromTilt) / seconds - lean) * blend;
      }
    } else if (home != null) {
      [yaw, turn] = settle(yaw, turn, home, seconds);
      [tilt, lean] = settle(tilt, lean, HOME_TILT, seconds);
      if (Math.abs(yaw - home) + Math.abs(tilt - HOME_TILT) + Math.abs(turn) + Math.abs(lean) < 0.001) {
        yaw = home;
        tilt = HOME_TILT;
        turn = lean = 0;
        home = null;
      }
    } else {
      // Exact for any frame rate: the glide is the same at 60 and 120 Hz.
      const fade = Math.exp(-seconds / GLIDE);
      yaw += turn * GLIDE * (1 - fade);
      tilt = Math.min(TILT[1], Math.max(TILT[0], tilt + lean * GLIDE * (1 - fade)));
      turn *= fade;
      lean *= fade;
    }
    draw();
    if (drag || goal != null || home != null || Math.abs(turn) > 0.004 || Math.abs(lean) > 0.004) wake();
    else { turn = lean = 0; last = 0; }
  }
  function wake() {
    if (!frame && !ended && onScreen) frame = requestAnimationFrame(tick);
  }

  canvas.addEventListener("pointerdown", (event) => {
    if (drag || (event.pointerType === "mouse" && event.button !== 0)) return;
    canvas.setPointerCapture(event.pointerId);
    stay();
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, yaw, tilt };
    goal = null;
    turn = lean = 0;
    last = 0;
    canvas.classList.add("is-held");
    wake();
  });
  canvas.addEventListener("pointermove", (event) => {
    if (drag?.id !== event.pointerId) return;
    // A full stage width turns the car a little over half way round.
    const rate = (Math.PI * 1.15) / Math.max(320, Math.min(stage.clientWidth, 620));
    drag.yaw += (event.clientX - drag.x) * rate;
    // Up and down belongs to scrolling on a touch screen.
    if (event.pointerType === "mouse") drag.tilt = Math.min(TILT[1], Math.max(TILT[0], drag.tilt + (event.clientY - drag.y) * rate * 0.5));
    drag.x = event.clientX;
    drag.y = event.clientY;
  });
  const release = (event) => {
    if (drag?.id !== event.pointerId) return;
    drag = null;
    canvas.classList.remove("is-held");
    if (calm.matches) turn = lean = 0;
    restSoon();
    wake();
  };
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) canvas.addEventListener(name, release);
  canvas.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!step && event.key !== "Home") return;
    event.preventDefault();
    turn = lean = 0;
    const next = step ? (goal ?? yaw) + step * 20 * RADIANS : nearestHome();
    restSoon();
    if (calm.matches) yaw = next;
    else goal = next;
    wake();
  });
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    if (ended) return;
    remove();
    onLost();
  });

  const sizes = new ResizeObserver(resize);
  const views = new IntersectionObserver(([entry]) => {
    onScreen = entry.isIntersecting;
    last = 0;
    if (onScreen) wake();
  });
  const themes = new MutationObserver(applyTheme);

  function remove() {
    if (ended) return;
    ended = true;
    cancelAnimationFrame(frame);
    clearTimeout(resting);
    sizes.disconnect();
    views.disconnect();
    themes.disconnect();
    scheme.removeEventListener("change", applyTheme);
    canvas.remove();
    scene.traverse((item) => {
      item.geometry?.dispose();
      item.material?.dispose();
    });
    Object.values(studios).forEach((target) => target.dispose());
    renderer.dispose();
    renderer.forceContextLoss();
  }

  canvas.tabIndex = 0;
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", `${label}, in 3D. Drag, or use the left and right arrow keys, to turn it.`);
  try {
    applyTheme();
    // Prepares the shaders without freezing the page, where the browser can.
    await renderer.compileAsync(scene, camera);
    stage.append(canvas);
    resize();
  } catch (error) {
    remove();
    throw error;
  }
  themes.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  scheme.addEventListener("change", applyTheme);
  sizes.observe(stage);
  views.observe(stage);
  // It starts at the picture's own angle. Let that first frame reach the screen before
  // the picture behind it goes, or Safari can show neither. (No frames come while hidden.)
  if (!document.hidden) await new Promise((resolve) => {
    setTimeout(resolve, 200);
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  });
  return { remove };
}
