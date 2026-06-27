import { useState, useEffect, useRef, useCallback } from "react";

const Trophy = () => <span>🏆</span>;
const Wifi = () => <span style={{fontSize:12}}>●</span>;
const WifiOff = () => <span style={{fontSize:12}}>○</span>;
const RotateCcw = () => <span>↺</span>;
const Camera = () => <span>📷</span>;
const Hand = () => <span>✋</span>;
const CheckCircle = () => <span>✓</span>;

// ─── Firebase (CDN via dynamic import) ───────────────────────────────────────
// We'll init Firebase lazily after mount
const FIREBASE_CONFIG = {
  // Replace with your Firebase project config
  apiKey: "YOUR_API_KEY",
  authDomain: "YOUR_PROJECT.firebaseapp.com",
  projectId: "YOUR_PROJECT_ID",
};

// ─── Constants ────────────────────────────────────────────────────────────────
const GRID = 3;
const MEDIAPIPE_CDN = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm";
const MODEL_URL = "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

const PHASES = { LOADING: "LOADING", CAPTURE: "CAPTURE", PLAY: "PLAY", WIN: "WIN", LEADERBOARD: "LEADERBOARD" };

const NEON = "#ccff00";
const NEON_DIM = "rgba(204,255,0,0.18)";
const PINCH_THRESHOLD = 0.06;
const FIST_THRESHOLD = 0.12;
const LERP = 0.18;

// Fisher-Yates shuffle
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  // Ensure shuffled (not identity)
  return a.every((v, i) => v === i) ? shuffle(a) : a;
}

// Check win: tiles[i].src === i
function checkWin(tiles) {
  return tiles && tiles.every((t) => t.originalIndex === t.currentIndex);
}

// Distance between two canvas-normalized points
function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

// Lerp
function lerp(a, b, t) { return a + (b - a) * t; }

// ─── Main Component ───────────────────────────────────────────────────────────
export default function App() {
  const canvasRef = useRef(null);
  const videoRef = useRef(null);
  const rafRef = useRef(null);

  // MediaPipe
  const handLandmarkerRef = useRef(null);
  const lastVideoTimeRef = useRef(-1);

  // Game state (all in refs for RAF loop)
  const phaseRef = useRef(PHASES.LOADING);
  const tilesRef = useRef([]); // { originalIndex, currentIndex, img (ImageBitmap) }
  const capturedImageRef = useRef(null); // ImageBitmap of full capture
  const puzzleRegionRef = useRef(null); // { x,y,w,h } in canvas px

  // Cursor
  const cursorRef = useRef({ x: 0.5, y: 0.5, visible: false });
  const rawCursorRef = useRef({ x: 0.5, y: 0.5 });

  // Drag
  const dragRef = useRef({ active: false, tileIndex: null, startPinch: false });

  // Capture framing
  const framingRef = useRef({ active: false, x1: 0, y1: 0, x2: 0, y2: 0 });
  const captureFlashRef = useRef(0); // flash timer

  // Fist reset
  const fistRef = useRef({ active: false, startTime: 0, progress: 0 });
  const FIST_HOLD = 1500;

  // Timer
  const timerRef = useRef({ start: 0, elapsed: 0, running: false });

  // Firebase / leaderboard
  const fbRef = useRef({ db: null, online: false });

  // React UI state (only for overlays / phase transitions)
  const [phase, setPhase] = useState(PHASES.LOADING);
  const [loadStatus, setLoadStatus] = useState("Initializing...");
  const [elapsed, setElapsed] = useState(0);
  const [fbOnline, setFbOnline] = useState(false);
  const [leaderboard, setLeaderboard] = useState([]);
  const [playerName, setPlayerName] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [winTime, setWinTime] = useState(0);

  // Sync phaseRef → React state
  const setPhaseSync = useCallback((p) => {
    phaseRef.current = p;
    setPhase(p);
  }, []);

  // ── Firebase init ──────────────────────────────────────────────────────────
  useEffect(() => {
    (async () => {
      try {
        const { initializeApp } = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js");
        const { getFirestore, collection, addDoc, query, orderBy, limit, onSnapshot, serverTimestamp }
          = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js");
        const { getAuth, signInAnonymously } = await import("https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js");

        const app = initializeApp(FIREBASE_CONFIG);
        const db = getFirestore(app);
        const auth = getAuth(app);

        await signInAnonymously(auth);

        const q = query(collection(db, "leaderboard"), orderBy("time", "asc"), limit(50));
        onSnapshot(q, (snap) => {
          const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
          setLeaderboard(rows);
        });

        fbRef.current = {
          db,
          online: true,
          addScore: async (name, time) => {
            await addDoc(collection(db, "leaderboard"), { name, time, date: serverTimestamp() });
          },
        };
        setFbOnline(true);
      } catch {
        setFbOnline(false);
        fbRef.current = { db: null, online: false, addScore: null };
      }
    })();
  }, []);

  // ── MediaPipe init ─────────────────────────────────────────────────────────
  useEffect(() => {
    (async () => {
      try {
        setLoadStatus("Loading MediaPipe vision...");
        const vision = await import("https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/+esm");
        const { HandLandmarker, FilesetResolver } = vision;

        setLoadStatus("Downloading hand model...");
        const filesetResolver = await FilesetResolver.forVisionTasks(MEDIAPIPE_CDN);

        const handLandmarker = await HandLandmarker.createFromOptions(filesetResolver, {
          baseOptions: { modelAssetPath: MODEL_URL, delegate: "GPU" },
          runningMode: "VIDEO",
          numHands: 2,
        });

        handLandmarkerRef.current = handLandmarker;
        setLoadStatus("Starting camera...");

        const stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" },
        });

        const video = videoRef.current;
        video.srcObject = stream;
        video.onloadedmetadata = () => {
          video.play();
          setLoadStatus("Ready!");
          setTimeout(() => setPhaseSync(PHASES.CAPTURE), 500);
        };
      } catch (e) {
        setLoadStatus(`Error: ${e.message}`);
      }
    })();

    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      if (videoRef.current?.srcObject) {
        videoRef.current.srcObject.getTracks().forEach((t) => t.stop());
      }
    };
  }, []);

  // ── Canvas resize ──────────────────────────────────────────────────────────
  useEffect(() => {
    const resize = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
    };
    resize();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);

  // ── Timer tick ─────────────────────────────────────────────────────────────
  useEffect(() => {
    let id;
    const tick = () => {
      if (timerRef.current.running) {
        const e = Date.now() - timerRef.current.start;
        timerRef.current.elapsed = e;
        setElapsed(e);
      }
      id = setTimeout(tick, 33);
    };
    tick();
    return () => clearTimeout(id);
  }, []);

  // ── Build puzzle tiles from captured image ─────────────────────────────────
  const buildPuzzle = useCallback(async (imgBitmap, region) => {
    const tw = imgBitmap.width / GRID;
    const th = imgBitmap.height / GRID;
    const tiles = [];

    for (let row = 0; row < GRID; row++) {
      for (let col = 0; col < GRID; col++) {
        const idx = row * GRID + col;
        const offscreen = new OffscreenCanvas(tw, th);
        const ctx = offscreen.getContext("2d");
        ctx.drawImage(imgBitmap, col * tw, row * th, tw, th, 0, 0, tw, th);
        const slice = await createImageBitmap(offscreen);
        tiles.push({ originalIndex: idx, img: slice });
      }
    }

    const indices = shuffle(tiles.map((_, i) => i));
    const shuffled = indices.map((srcIdx, currentIdx) => ({
      ...tiles[srcIdx],
      currentIndex: currentIdx,
    }));

    tilesRef.current = shuffled;
    capturedImageRef.current = imgBitmap;
    puzzleRegionRef.current = region;

    timerRef.current = { start: Date.now(), elapsed: 0, running: true };
    setPhaseSync(PHASES.PLAY);
  }, [setPhaseSync]);

  // ── Main RAF loop ──────────────────────────────────────────────────────────
  useEffect(() => {
    const canvas = canvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video) return;

    const loop = () => {
      rafRef.current = requestAnimationFrame(loop);
      const ctx = canvas.getContext("2d");
      const W = canvas.width;
      const H = canvas.height;
      const ph = phaseRef.current;

      if (ph === PHASES.LOADING) {
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, W, H);
        return;
      }

      // ── Draw mirrored video ─────────────────────────────────────────────
      ctx.save();
      ctx.translate(W, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(video, 0, 0, W, H);
      ctx.restore();

      // ── MediaPipe detection ─────────────────────────────────────────────
      let hands = null;
      if (handLandmarkerRef.current && video.readyState >= 2) {
        const now = performance.now();
        if (now !== lastVideoTimeRef.current) {
          lastVideoTimeRef.current = now;
          try {
            const result = handLandmarkerRef.current.detectForVideo(video, now);
            hands = result.landmarks;
          } catch { /* ignore */ }
        }
      }

      // ── CAPTURE phase ───────────────────────────────────────────────────
      if (ph === PHASES.CAPTURE) {
        // Dim overlay
        ctx.fillStyle = "rgba(0,0,0,0.35)";
        ctx.fillRect(0, 0, W, H);

        if (hands && hands.length >= 2) {
          // Get thumb tips (4) and index tips (8) from both hands
          const pts = hands.slice(0, 2).map((lm) => ({
            thumb: { x: (1 - lm[4].x) * W, y: lm[4].y * H },
            index: { x: (1 - lm[8].x) * W, y: lm[8].y * H },
          }));

          const allX = [pts[0].thumb.x, pts[0].index.x, pts[1].thumb.x, pts[1].index.x];
          const allY = [pts[0].thumb.y, pts[0].index.y, pts[1].thumb.y, pts[1].index.y];
          const fx = Math.min(...allX), fy = Math.min(...allY);
          const fw = Math.max(...allX) - fx, fh = Math.max(...allY) - fy;

          framingRef.current = { active: true, x: fx, y: fy, w: fw, h: fh };

          // Draw neon frame
          const pad = 8;
          ctx.strokeStyle = NEON;
          ctx.lineWidth = 3;
          ctx.shadowColor = NEON;
          ctx.shadowBlur = 16;
          ctx.strokeRect(fx - pad, fy - pad, fw + pad * 2, fh + pad * 2);
          ctx.shadowBlur = 0;

          // Corner accents
          const cs = 24;
          [[fx - pad, fy - pad], [fx + fw + pad, fy - pad], [fx - pad, fy + fh + pad], [fx + fw + pad, fy + fh + pad]]
            .forEach(([cx, cy], qi) => {
              const sx = qi % 2 === 0 ? 1 : -1;
              const sy = qi < 2 ? 1 : -1;
              ctx.beginPath();
              ctx.moveTo(cx, cy + sy * cs);
              ctx.lineTo(cx, cy);
              ctx.lineTo(cx + sx * cs, cy);
              ctx.strokeStyle = NEON;
              ctx.lineWidth = 5;
              ctx.shadowColor = NEON;
              ctx.shadowBlur = 20;
              ctx.stroke();
              ctx.shadowBlur = 0;
            });

          // Pinch detection on both hands
          const pinch0 = dist({ x: hands[0][4].x, y: hands[0][4].y }, { x: hands[0][8].x, y: hands[0][8].y }) < PINCH_THRESHOLD;
          const pinch1 = dist({ x: hands[1][4].x, y: hands[1][4].y }, { x: hands[1][8].x, y: hands[1][8].y }) < PINCH_THRESHOLD;

          if (pinch0 && pinch1 && fw > 50 && fh > 50) {
            // Capture!
            captureFlashRef.current = 10;
            const offscreen = new OffscreenCanvas(fw, fh);
            const octx = offscreen.getContext("2d");
            // Draw the original (un-mirrored) region from video
            octx.save();
            octx.translate(fw, 0);
            octx.scale(-1, 1);
            // Map framing back to video coords
            const vw = video.videoWidth, vh = video.videoHeight;
            const scaleX = vw / W, scaleY = vh / H;
            octx.drawImage(video,
              (W - (fx + fw)) * scaleX, fy * scaleY,
              fw * scaleX, fh * scaleY,
              0, 0, fw, fh
            );
            octx.restore();
            createImageBitmap(offscreen).then((bmp) => {
              buildPuzzle(bmp, { x: fx, y: fy, w: fw, h: fh });
            });
          }
        } else {
          framingRef.current.active = false;
        }

        // Capture flash
        if (captureFlashRef.current > 0) {
          ctx.fillStyle = `rgba(204,255,0,${captureFlashRef.current / 10 * 0.6})`;
          ctx.fillRect(0, 0, W, H);
          captureFlashRef.current--;
        }

        // HUD text
        ctx.font = "bold 15px monospace";
        ctx.fillStyle = NEON;
        ctx.shadowColor = NEON;
        ctx.shadowBlur = 10;
        ctx.textAlign = "center";
        ctx.fillText("SPREAD HANDS TO FRAME · PINCH BOTH TO CAPTURE", W / 2, H - 24);
        ctx.shadowBlur = 0;
      }

      // ── PLAY phase ──────────────────────────────────────────────────────
      if (ph === PHASES.PLAY || ph === PHASES.WIN) {
        const tiles = tilesRef.current;
        if (!tiles.length) return;

        const tileW = tiles[0].img.width;
        const tileH = tiles[0].img.height;
        const gridW = tileW * GRID;
        const gridH = tileH * GRID;

        // Center grid
        const gx = Math.floor((W - gridW) / 2);
        const gy = Math.floor((H - gridH) / 2);

        // Dim background
        ctx.fillStyle = "rgba(0,0,0,0.7)";
        ctx.fillRect(0, 0, W, H);

        // ── Cursor tracking ─────────────────────────────────────────────
        let pinching = false;
        if (hands && hands.length >= 1 && ph === PHASES.PLAY) {
          const hand = hands[0];
          const thumbTip = hand[4];
          const indexTip = hand[8];
          const midX = 1 - (thumbTip.x + indexTip.x) / 2;
          const midY = (thumbTip.y + indexTip.y) / 2;

          rawCursorRef.current.x = midX;
          rawCursorRef.current.y = midY;
          cursorRef.current.visible = true;
          pinching = dist({ x: thumbTip.x, y: thumbTip.y }, { x: indexTip.x, y: indexTip.y }) < PINCH_THRESHOLD;

          // Fist detection (all fingers curled)
          const wrist = hand[0];
          const fingerTips = [hand[8], hand[12], hand[16], hand[20]];
          const fistDetected = fingerTips.every(
            (tip) => Math.hypot(tip.x - wrist.x, tip.y - wrist.y) < FIST_THRESHOLD
          );

          if (fistDetected) {
            if (!fistRef.current.active) {
              fistRef.current = { active: true, startTime: Date.now(), progress: 0 };
            } else {
              fistRef.current.progress = Math.min(1, (Date.now() - fistRef.current.startTime) / FIST_HOLD);
              if (fistRef.current.progress >= 1) {
                // Reset
                tilesRef.current = [];
                timerRef.current = { start: 0, elapsed: 0, running: false };
                fistRef.current = { active: false, startTime: 0, progress: 0 };
                dragRef.current = { active: false, tileIndex: null };
                setPhaseSync(PHASES.CAPTURE);
                return;
              }
            }
          } else {
            fistRef.current.active = false;
            fistRef.current.progress = 0;
          }
        } else {
          cursorRef.current.visible = false;
        }

        // Smooth cursor
        cursorRef.current.x = lerp(cursorRef.current.x, rawCursorRef.current.x, LERP);
        cursorRef.current.y = lerp(cursorRef.current.y, rawCursorRef.current.y, LERP);

        const cx = cursorRef.current.x * W;
        const cy = cursorRef.current.y * H;

        // ── Drag logic ──────────────────────────────────────────────────
        if (ph === PHASES.PLAY) {
          if (pinching && !dragRef.current.active && cursorRef.current.visible) {
            // Find tile under cursor
            for (let i = 0; i < tiles.length; i++) {
              const col = tiles[i].currentIndex % GRID;
              const row = Math.floor(tiles[i].currentIndex / GRID);
              const tx = gx + col * tileW;
              const ty = gy + row * tileH;
              if (cx >= tx && cx < tx + tileW && cy >= ty && cy < ty + tileH) {
                dragRef.current = { active: true, tileIndex: i, startPinch: true };
                break;
              }
            }
          } else if (!pinching && dragRef.current.active) {
            // Drop
            const col = Math.floor((cx - gx) / tileW);
            const row = Math.floor((cy - gy) / tileH);
            if (col >= 0 && col < GRID && row >= 0 && row < GRID) {
              const dropIndex = row * GRID + col;
              const dragTile = dragRef.current.tileIndex;
              const targetTileIdx = tiles.findIndex((t) => t.currentIndex === dropIndex);
              if (targetTileIdx !== -1 && targetTileIdx !== dragTile) {
                // Swap
                const tmp = tiles[dragTile].currentIndex;
                tiles[dragTile] = { ...tiles[dragTile], currentIndex: tiles[targetTileIdx].currentIndex };
                tiles[targetTileIdx] = { ...tiles[targetTileIdx], currentIndex: tmp };

                if (checkWin(tilesRef.current)) {
                  const finalTime = Date.now() - timerRef.current.start;
                  timerRef.current.running = false;
                  timerRef.current.elapsed = finalTime;
                  setWinTime(finalTime);
                  setSubmitted(false);
                  setPhaseSync(PHASES.WIN);
                }
              }
            }
            dragRef.current = { active: false, tileIndex: null };
          }
        }

        // ── Draw tiles ──────────────────────────────────────────────────
        const dragging = dragRef.current;
        // Draw non-dragged tiles first
        for (let i = 0; i < tiles.length; i++) {
          if (dragging.active && dragging.tileIndex === i) continue;
          const col = tiles[i].currentIndex % GRID;
          const row = Math.floor(tiles[i].currentIndex / GRID);
          const tx = gx + col * tileW;
          const ty = gy + row * tileH;
          ctx.drawImage(tiles[i].img, tx, ty, tileW, tileH);

          // Subtle border
          ctx.strokeStyle = "rgba(0,0,0,0.6)";
          ctx.lineWidth = 2;
          ctx.strokeRect(tx, ty, tileW, tileH);
        }

        // Hover highlight
        if (cursorRef.current.visible && !dragging.active) {
          const hCol = Math.floor((cx - gx) / tileW);
          const hRow = Math.floor((cy - gy) / tileH);
          if (hCol >= 0 && hCol < GRID && hRow >= 0 && hRow < GRID) {
            ctx.strokeStyle = NEON;
            ctx.lineWidth = 2.5;
            ctx.shadowColor = NEON;
            ctx.shadowBlur = 12;
            ctx.strokeRect(gx + hCol * tileW, gy + hRow * tileH, tileW, tileH);
            ctx.shadowBlur = 0;
          }
        }

        // Drop zone highlight
        if (dragging.active) {
          const dropCol = Math.floor((cx - gx) / tileW);
          const dropRow = Math.floor((cy - gy) / tileH);
          if (dropCol >= 0 && dropCol < GRID && dropRow >= 0 && dropRow < GRID) {
            ctx.fillStyle = "rgba(204,255,0,0.15)";
            ctx.fillRect(gx + dropCol * tileW, gy + dropRow * tileH, tileW, tileH);
            ctx.strokeStyle = NEON;
            ctx.lineWidth = 3;
            ctx.shadowColor = NEON;
            ctx.shadowBlur = 20;
            ctx.strokeRect(gx + dropCol * tileW, gy + dropRow * tileH, tileW, tileH);
            ctx.shadowBlur = 0;
          }
        }

        // Draw dragged tile
        if (dragging.active && dragging.tileIndex !== null) {
          const tile = tiles[dragging.tileIndex];
          ctx.save();
          ctx.shadowColor = NEON;
          ctx.shadowBlur = 30;
          const scale = 1.08;
          ctx.drawImage(tile.img,
            cx - (tileW * scale) / 2,
            cy - (tileH * scale) / 2,
            tileW * scale, tileH * scale
          );
          ctx.restore();
        }

        // ── Grid border ─────────────────────────────────────────────────
        ctx.strokeStyle = NEON;
        ctx.lineWidth = 3;
        ctx.shadowColor = NEON;
        ctx.shadowBlur = 10;
        ctx.strokeRect(gx, gy, gridW, gridH);
        ctx.shadowBlur = 0;

        // ── Cursor ──────────────────────────────────────────────────────
        if (cursorRef.current.visible) {
          const r = pinching ? 12 : 18;
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.strokeStyle = NEON;
          ctx.lineWidth = 3;
          ctx.shadowColor = NEON;
          ctx.shadowBlur = 20;
          ctx.stroke();
          ctx.shadowBlur = 0;
          if (pinching) {
            ctx.beginPath();
            ctx.arc(cx, cy, 5, 0, Math.PI * 2);
            ctx.fillStyle = NEON;
            ctx.fill();
          }
        }

        // ── Fist progress ring ──────────────────────────────────────────
        if (fistRef.current.active && fistRef.current.progress > 0) {
          const pr = 40;
          const startAngle = -Math.PI / 2;
          const endAngle = startAngle + Math.PI * 2 * fistRef.current.progress;
          ctx.beginPath();
          ctx.arc(W / 2, H - 60, pr, startAngle, endAngle);
          ctx.strokeStyle = NEON;
          ctx.lineWidth = 6;
          ctx.shadowColor = NEON;
          ctx.shadowBlur = 20;
          ctx.stroke();
          ctx.shadowBlur = 0;
          ctx.font = "bold 12px monospace";
          ctx.fillStyle = NEON;
          ctx.textAlign = "center";
          ctx.fillText("RESET", W / 2, H - 56);
        }

        // Timer
        if (ph === PHASES.PLAY) {
          const ms = timerRef.current.elapsed;
          const s = Math.floor(ms / 1000);
          const m = Math.floor(s / 60);
          const timeStr = `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
          ctx.font = "bold 22px monospace";
          ctx.fillStyle = NEON;
          ctx.textAlign = "right";
          ctx.shadowColor = NEON;
          ctx.shadowBlur = 12;
          ctx.fillText(timeStr, W - 20, 36);
          ctx.shadowBlur = 0;
        }
      }
    };

    rafRef.current = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafRef.current);
  }, [buildPuzzle, setPhaseSync]);

  // ── Format time ───────────────────────────────────────────────────────────
  const fmtTime = (ms) => {
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    return `${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
  };

  // ── Submit score ──────────────────────────────────────────────────────────
  const submitScore = async () => {
    if (!playerName.trim()) return;
    if (fbRef.current.addScore) {
      try {
        await fbRef.current.addScore(playerName.trim().slice(0, 10), winTime);
      } catch { /* ignore */ }
    }
    setSubmitted(true);
  };

  // ─── Render ───────────────────────────────────────────────────────────────
  return (
    <div style={{ position: "fixed", inset: 0, background: "#000", overflow: "hidden", fontFamily: "sans-serif" }}>
      {/* Hidden video element */}
      <video
        ref={videoRef}
        style={{ display: "none" }}
        autoPlay
        playsInline
        muted
      />

      {/* Main canvas */}
      <canvas
        ref={canvasRef}
        style={{ position: "absolute", inset: 0 }}
      />

      {/* ── LOADING overlay ──────────────────────────────────────────────── */}
      {phase === PHASES.LOADING && (
        <div style={{
          position: "absolute", inset: 0, display: "flex", flexDirection: "column",
          alignItems: "center", justifyContent: "center", gap: 24,
        }}>
          <div style={{ position: "relative" }}>
            <div style={{
              width: 80, height: 80, border: `3px solid ${NEON}`,
              borderTopColor: "transparent", borderRadius: "50%",
              animation: "spin 1s linear infinite",
            }} />
            <Hand size={28} color={NEON} style={{ position: "absolute", top: "50%", left: "50%", transform: "translate(-50%,-50%)" }} />
          </div>
          <div style={{ textAlign: "center" }}>
            <div style={{ color: NEON, fontSize: 28, fontWeight: 700, letterSpacing: 4, fontFamily: "monospace" }}>
              GESTURE PUZZLE
            </div>
            <div style={{ color: "rgba(204,255,0,0.6)", fontSize: 14, marginTop: 8, fontFamily: "monospace" }}>
              {loadStatus}
            </div>
          </div>
          <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
        </div>
      )}

      {/* ── CAPTURE HUD ──────────────────────────────────────────────────── */}
      {phase === PHASES.CAPTURE && (
        <div style={{ position: "absolute", top: 20, left: 0, right: 0, display: "flex", justifyContent: "center" }}>
          <div style={{
            background: "rgba(0,0,0,0.65)", border: `1px solid ${NEON}`,
            borderRadius: 8, padding: "10px 24px", backdropFilter: "blur(8px)",
            display: "flex", alignItems: "center", gap: 12,
          }}>
            <Camera size={18} color={NEON} />
            <span style={{ color: NEON, fontFamily: "monospace", fontSize: 13, letterSpacing: 1 }}>
              CAPTURE MODE
            </span>
          </div>
        </div>
      )}

      {/* ── PLAY HUD ─────────────────────────────────────────────────────── */}
      {phase === PHASES.PLAY && (
        <div style={{ position: "absolute", top: 20, left: 20, display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{
            background: "rgba(0,0,0,0.65)", border: `1px solid rgba(204,255,0,0.3)`,
            borderRadius: 8, padding: "8px 16px", backdropFilter: "blur(8px)",
          }}>
            <div style={{ color: "rgba(255,255,255,0.5)", fontSize: 10, letterSpacing: 2, fontFamily: "monospace" }}>INSTRUCTIONS</div>
            <div style={{ color: "rgba(255,255,255,0.75)", fontSize: 12, marginTop: 4, lineHeight: 1.7 }}>
              ✊ Hold fist 1.5s → Reset<br />
              👌 Pinch + move → Drag tile
            </div>
          </div>
          <button
            onClick={() => {
              tilesRef.current = [];
              dragRef.current = { active: false, tileIndex: null };
              fistRef.current = { active: false, startTime: 0, progress: 0 };
              timerRef.current = { start: 0, elapsed: 0, running: false };
              setElapsed(0);
              setPhaseSync(PHASES.CAPTURE);
            }}
            style={{
              background: "rgba(0,0,0,0.75)", border: "1px solid rgba(204,255,0,0.5)",
              borderRadius: 8, padding: "10px 16px", color: "#ccff00",
              fontFamily: "monospace", cursor: "pointer", fontSize: 13,
              backdropFilter: "blur(8px)", letterSpacing: 1,
            }}
          >
            ↺ RESTART
          </button>
        </div>
      )}

      {/* ── WIN overlay ──────────────────────────────────────────────────── */}
      {phase === PHASES.WIN && (
        <div style={{
          position: "absolute", inset: 0, display: "flex", alignItems: "center",
          justifyContent: "center", background: "rgba(0,0,0,0.82)", backdropFilter: "blur(10px)",
        }}>
          <div style={{
            background: "rgba(10,10,10,0.95)", border: `2px solid ${NEON}`,
            borderRadius: 16, padding: 40, maxWidth: 400, width: "90%",
            boxShadow: `0 0 60px rgba(204,255,0,0.3)`, textAlign: "center",
          }}>
            <Trophy size={48} color={NEON} style={{ margin: "0 auto 16px" }} />
            <div style={{ color: NEON, fontSize: 28, fontWeight: 700, letterSpacing: 4, fontFamily: "monospace" }}>
              COMPLETE!
            </div>
            <div style={{ color: "rgba(255,255,255,0.6)", fontSize: 13, marginTop: 6, fontFamily: "monospace" }}>
              YOUR TIME
            </div>
            <div style={{ color: "#fff", fontSize: 36, fontWeight: 700, fontFamily: "monospace", marginTop: 4, marginBottom: 24 }}>
              {fmtTime(winTime)}
            </div>

            {!submitted ? (
              <>
                <div style={{ color: "rgba(255,255,255,0.6)", fontSize: 12, marginBottom: 10, fontFamily: "monospace" }}>
                  ENTER YOUR NAME FOR THE LEADERBOARD
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    value={playerName}
                    onChange={(e) => setPlayerName(e.target.value.slice(0, 10))}
                    maxLength={10}
                    placeholder="YOUR NAME"
                    style={{
                      flex: 1, background: "rgba(255,255,255,0.05)", border: `1px solid rgba(204,255,0,0.4)`,
                      borderRadius: 6, padding: "10px 14px", color: "#fff", fontFamily: "monospace",
                      fontSize: 14, outline: "none", letterSpacing: 2,
                    }}
                    onKeyDown={(e) => e.key === "Enter" && submitScore()}
                  />
                  <button
                    onClick={submitScore}
                    style={{
                      background: NEON, border: "none", borderRadius: 6, padding: "10px 18px",
                      color: "#000", fontWeight: 700, fontFamily: "monospace", cursor: "pointer",
                      fontSize: 14, letterSpacing: 1,
                    }}
                  >
                    SAVE
                  </button>
                </div>
                <button
                  onClick={() => setPhaseSync(PHASES.LEADERBOARD)}
                  style={{
                    marginTop: 14, background: "transparent", border: `1px solid rgba(255,255,255,0.2)`,
                    borderRadius: 6, padding: "8px 18px", color: "rgba(255,255,255,0.5)",
                    fontFamily: "monospace", cursor: "pointer", fontSize: 12, width: "100%",
                  }}
                >
                  SKIP → VIEW LEADERBOARD
                </button>
              </>
            ) : (
              <>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8, color: NEON, marginBottom: 20 }}>
                  <CheckCircle size={20} />
                  <span style={{ fontFamily: "monospace", fontSize: 14 }}>Score saved!</span>
                </div>
                <button
                  onClick={() => setPhaseSync(PHASES.LEADERBOARD)}
                  style={{
                    background: NEON, border: "none", borderRadius: 8, padding: "12px 28px",
                    color: "#000", fontWeight: 700, fontFamily: "monospace", cursor: "pointer",
                    fontSize: 14, letterSpacing: 1, width: "100%",
                  }}
                >
                  VIEW LEADERBOARD
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* ── LEADERBOARD overlay ───────────────────────────────────────────── */}
      {phase === PHASES.LEADERBOARD && (
        <div style={{
          position: "absolute", inset: 0, display: "flex", alignItems: "center",
          justifyContent: "center", background: "rgba(0,0,0,0.9)", backdropFilter: "blur(12px)",
        }}>
          <div style={{
            background: "rgba(10,10,10,0.97)", border: `2px solid ${NEON}`,
            borderRadius: 16, padding: 32, maxWidth: 480, width: "92%",
            boxShadow: `0 0 60px rgba(204,255,0,0.2)`, maxHeight: "85vh",
            display: "flex", flexDirection: "column",
          }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 20 }}>
              <Trophy size={24} color={NEON} />
              <span style={{ color: NEON, fontSize: 22, fontWeight: 700, fontFamily: "monospace", letterSpacing: 3 }}>
                LEADERBOARD
              </span>
              <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 6 }}>
                {fbOnline
                  ? <><Wifi size={14} color={NEON} /><span style={{ color: NEON, fontSize: 11, fontFamily: "monospace" }}>LIVE</span></>
                  : <><WifiOff size={14} color="#666" /><span style={{ color: "#666", fontSize: 11, fontFamily: "monospace" }}>OFFLINE</span></>
                }
              </div>
            </div>

            <div style={{ overflowY: "auto", flex: 1, paddingRight: 4 }}>
              {leaderboard.length === 0 ? (
                <div style={{ color: "rgba(255,255,255,0.3)", textAlign: "center", fontFamily: "monospace", padding: 40 }}>
                  {fbOnline ? "No scores yet. Be the first!" : "Connect Firebase to see scores."}
                </div>
              ) : (
                leaderboard.map((entry, i) => (
                  <div key={entry.id} style={{
                    display: "flex", alignItems: "center", gap: 14,
                    padding: "10px 14px", borderRadius: 8, marginBottom: 6,
                    background: i === 0 ? "rgba(204,255,0,0.08)" : "rgba(255,255,255,0.03)",
                    border: i === 0 ? `1px solid rgba(204,255,0,0.25)` : "1px solid rgba(255,255,255,0.06)",
                  }}>
                    <div style={{
                      width: 28, height: 28, borderRadius: "50%",
                      background: i < 3 ? NEON : "rgba(255,255,255,0.08)",
                      display: "flex", alignItems: "center", justifyContent: "center",
                      color: i < 3 ? "#000" : "rgba(255,255,255,0.4)",
                      fontWeight: 700, fontFamily: "monospace", fontSize: 13, flexShrink: 0,
                    }}>
                      {i + 1}
                    </div>
                    <div style={{ flex: 1, color: "#fff", fontFamily: "monospace", fontSize: 14, letterSpacing: 1 }}>
                      {entry.name || "ANON"}
                    </div>
                    <div style={{ color: i === 0 ? NEON : "rgba(255,255,255,0.6)", fontFamily: "monospace", fontSize: 14, fontWeight: 600 }}>
                      {fmtTime(entry.time)}
                    </div>
                  </div>
                ))
              )}
            </div>

            <button
              onClick={() => {
                tilesRef.current = [];
                dragRef.current = { active: false, tileIndex: null };
                fistRef.current = { active: false, startTime: 0, progress: 0 };
                timerRef.current = { start: 0, elapsed: 0, running: false };
                setPlayerName("");
                setSubmitted(false);
                setPhaseSync(PHASES.CAPTURE);
              }}
              style={{
                marginTop: 20, background: NEON, border: "none", borderRadius: 8, padding: "12px",
                color: "#000", fontWeight: 700, fontFamily: "monospace", cursor: "pointer",
                fontSize: 14, letterSpacing: 2, display: "flex", alignItems: "center",
                justifyContent: "center", gap: 8,
              }}
            >
              <RotateCcw size={16} />
              PLAY AGAIN
            </button>
          </div>
        </div>
      )}

      {/* ── Status bar ───────────────────────────────────────────────────── */}
      {phase !== PHASES.LOADING && (
        <div style={{
          position: "absolute", bottom: 16, right: 16,
          display: "flex", alignItems: "center", gap: 6,
        }}>
          {fbOnline
            ? <><Wifi size={13} color={NEON} /><span style={{ color: NEON, fontSize: 11, fontFamily: "monospace" }}>LIVE</span></>
            : <><WifiOff size={13} color="#444" /><span style={{ color: "#444", fontSize: 11, fontFamily: "monospace" }}>OFFLINE</span></>
          }
        </div>
      )}
    </div>
  );
}