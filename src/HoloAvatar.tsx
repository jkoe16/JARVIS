import { useEffect, useRef } from 'react'

/**
 * Hologram face: a wireframe head projected onto a 2D canvas (no 3D library, no extra download).
 * Idle animation: slow sway/rotation, floating, scan line, flicker, orbiting particles.
 * `active` makes it a little brighter and livelier (e.g. while JARVIS answers).
 */

type P3 = [number, number, number]
const ROWS = 22
const COLS = 34
const g = (x: number, y: number, cx: number, cy: number, sx: number, sy: number) =>
  Math.exp(-((x - cx) ** 2 / sx + (y - cy) ** 2 / sy))

/** Relief of the face: nose, eye sockets, brow, cheekbones, lips, chin. */
function features(x: number, y: number) {
  return (
    0.26 * g(x, y, 0, -0.12, 0.005, 0.05) + // nose
    0.08 * g(x, y, 0, -0.3, 0.012, 0.003) - // nose tip / nostrils
    0.15 * (g(x, y, -0.29, 0.12, 0.016, 0.01) + g(x, y, 0.29, 0.12, 0.016, 0.01)) + // eye sockets
    0.08 * (g(x, y, -0.28, 0.3, 0.03, 0.003) + g(x, y, 0.28, 0.3, 0.03, 0.003)) + // brows
    0.06 * (g(x, y, -0.42, -0.12, 0.02, 0.02) + g(x, y, 0.42, -0.12, 0.02, 0.02)) + // cheekbones
    0.06 * g(x, y, 0, -0.5, 0.025, 0.004) - // lips
    0.05 * g(x, y, 0, -0.6, 0.02, 0.002) + // under-lip groove
    0.08 * g(x, y, 0, -0.85, 0.02, 0.01) // chin
  )
}
/** Approximate face-surface depth at (x, y), for drawing feature lines on top of the mesh. */
const faceZ = (x: number, y: number) => 0.82 * Math.sqrt(Math.max(0.02, 1 - (x / 0.74) ** 2 - (y / 1.12) ** 2)) + features(x, y) + 0.02

/** Unit head mesh: grid[row][col] = point. y up, z toward the viewer. */
function buildHead(): P3[][] {
  const grid: P3[][] = []
  for (let r = 0; r <= ROWS; r++) {
    const phi = 0.12 + (r / ROWS) * (Math.PI - 0.3) // top -> chin
    const row: P3[] = []
    for (let c = 0; c <= COLS; c++) {
      const th = -Math.PI * 0.62 + (c / COLS) * Math.PI * 1.24 // front-facing shell
      let y = Math.cos(phi)
      let x = 0.74 * Math.sin(phi) * Math.sin(th)
      let z = 0.82 * Math.sin(phi) * Math.cos(th)
      if (y < 0) {
        // Narrow jaw and chin.
        const k = 1 - 0.32 * (-y) ** 1.4
        x *= k
        z *= 0.92 + 0.08 * k
        y *= 1.12
      }
      const front = Math.max(0, Math.cos(th)) // features only on the face side
      z += front * features(x, y)
      row.push([x, y, z])
    }
    grid.push(row)
  }
  return grid
}

type Particle = { r: number; a: number; y: number; s: number; size: number; tilt: number }

export default function HoloAvatar({ active = false, className = '' }: { active?: boolean; className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const activeRef = useRef(active)
  activeRef.current = active

  useEffect(() => {
    const canvas = ref.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const head = buildHead()
    const parts: Particle[] = Array.from({ length: 70 }, (_, i) => ({
      r: 0.95 + Math.random() * 0.55,
      a: Math.random() * Math.PI * 2,
      y: (Math.random() - 0.5) * 1.8,
      s: (0.15 + Math.random() * 0.35) * (i % 2 ? 1 : -1),
      size: 0.6 + Math.random() * 1.6,
      tilt: (Math.random() - 0.5) * 0.5,
    }))
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    let w = 0
    let h = 0
    let raf = 0
    let energy = 0

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      w = canvas.clientWidth
      h = canvas.clientHeight
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }
    resize()
    const ro = new ResizeObserver(resize)
    ro.observe(canvas)

    const draw = (ms: number) => {
      const t = (ms / 1000) * (reduce ? 0.4 : 1) // reduced-motion setting: slower, no flicker
      energy += ((activeRef.current ? 1 : 0) - energy) * 0.05
      ctx.clearRect(0, 0, w, h)
      ctx.globalCompositeOperation = 'lighter'
      const S = Math.min(w, h) * 0.34 // head radius in px
      const cx = w / 2
      const cy = h * 0.46 + Math.sin(t * 0.9) * S * 0.03
      const yaw = Math.sin(t * 0.32) * 0.55 + Math.sin(t * 0.11) * 0.15
      const pitch = Math.sin(t * 0.23) * 0.08 - 0.05
      const cyw = Math.cos(yaw), syw = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch)
      const flicker = reduce ? 1 : 0.9 + 0.1 * Math.sin(t * 23) * Math.sin(t * 7.3) + (Math.random() < 0.01 ? -0.3 : 0)
      const bright = (0.75 + 0.35 * energy) * flicker
      const scanY = ((t * 0.35) % 1.6) - 0.8 // unit coords, top -> bottom

      const proj = ([x, y, z]: P3): [number, number, number] => {
        const x1 = x * cyw + z * syw
        const z1 = -x * syw + z * cyw
        const y2 = y * cp - z1 * sp
        const z2 = y * sp + z1 * cp
        const f = 3.2 / (3.2 - z2)
        return [cx + x1 * S * f, cy - y2 * S * f, z2]
      }
      const pts = head.map((row) => row.map(proj))

      // Projector beam and base ring.
      const baseY = cy + S * 1.55
      const beam = ctx.createLinearGradient(0, baseY, 0, cy - S)
      beam.addColorStop(0, `rgba(34,211,238,${0.16 * bright})`)
      beam.addColorStop(1, 'rgba(34,211,238,0)')
      ctx.fillStyle = beam
      ctx.beginPath()
      ctx.moveTo(cx - S * 0.35, baseY)
      ctx.lineTo(cx - S * 1.1, cy - S)
      ctx.lineTo(cx + S * 1.1, cy - S)
      ctx.lineTo(cx + S * 0.35, baseY)
      ctx.fill()
      for (let i = 0; i < 3; i++) {
        ctx.strokeStyle = `rgba(56,189,248,${(0.5 - i * 0.14) * bright})`
        ctx.lineWidth = 1.2
        ctx.beginPath()
        ctx.ellipse(cx, baseY, S * (0.45 + i * 0.22), S * (0.09 + i * 0.04), 0, 0, Math.PI * 2)
        ctx.stroke()
      }

      // Wireframe: glow pass (wide, faint) + core pass (thin, bright).
      const seg = (a: [number, number, number], b: [number, number, number], y: number, pass: number) => {
        const depth = (a[2] + b[2]) / 2 // -1 (back) .. 1 (front)
        let alpha = (0.12 + 0.55 * Math.max(0, depth + 0.35)) * bright
        alpha += Math.max(0, 1 - Math.abs(y - scanY) * 9) * 0.6 // scan line highlight
        ctx.strokeStyle = pass ? `rgba(165,243,252,${Math.min(alpha, 1)})` : `rgba(34,211,238,${alpha * 0.25})`
        ctx.beginPath()
        ctx.moveTo(a[0], a[1])
        ctx.lineTo(b[0], b[1])
        ctx.stroke()
      }
      for (const pass of [0, 1]) {
        ctx.lineWidth = pass ? 0.8 : 3.5
        for (let r = 0; r <= ROWS; r++)
          for (let c = 0; c < COLS; c++) seg(pts[r][c], pts[r][c + 1], head[r][c][1], pass)
        for (let c = 0; c <= COLS; c += 2)
          for (let r = 0; r < ROWS; r++) seg(pts[r][c], pts[r + 1][c], head[r][c][1], pass)
      }

      // Vertices: tiny sparkles on the front.
      ctx.fillStyle = `rgba(207,250,254,${0.5 * bright})`
      for (let r = 0; r <= ROWS; r += 2)
        for (let c = 0; c <= COLS; c += 2) {
          const p = pts[r][c]
          if (p[2] > 0.2) ctx.fillRect(p[0] - 0.6, p[1] - 0.6, 1.2, 1.2)
        }

      // Feature lines: brows, nose ridge, lips.
      const line = (pts2: [number, number][], alpha: number) => {
        ctx.strokeStyle = `rgba(165,243,252,${alpha * bright})`
        ctx.lineWidth = 1.3
        ctx.beginPath()
        pts2.forEach(([x, y], i) => {
          const [px, py] = proj([x, y, faceZ(x, y)])
          if (i) ctx.lineTo(px, py)
          else ctx.moveTo(px, py)
        })
        ctx.stroke()
      }
      const curve = (x0: number, x1: number, f: (x: number) => number, n = 10) =>
        Array.from({ length: n + 1 }, (_, i): [number, number] => {
          const x = x0 + ((x1 - x0) * i) / n
          return [x, f(x)]
        })
      for (const sx of [-1, 1]) {
        line(curve(0.12 * sx, 0.44 * sx, (x) => 0.3 + 0.05 * Math.sin(((Math.abs(x) - 0.12) / 0.32) * Math.PI)), 0.7) // brow
        line(curve(0.17 * sx, 0.41 * sx, (x) => 0.12 + 0.045 * Math.sin(((Math.abs(x) - 0.17) / 0.24) * Math.PI)), 0.8) // upper lid
        line(curve(0.17 * sx, 0.41 * sx, (x) => 0.12 - 0.03 * Math.sin(((Math.abs(x) - 0.17) / 0.24) * Math.PI)), 0.6) // lower lid
      }
      line([[0, 0.18], [0, -0.05], [0, -0.26]], 0.55) // nose ridge
      line(curve(-0.09, 0.09, (x) => -0.3 + 2.5 * x * x), 0.6) // nostrils
      const talk = energy * (0.5 + 0.5 * Math.sin(t * 14)) * 0.03
      line(curve(-0.17, 0.17, (x) => -0.5 + 0.6 * x * x), 0.75) // upper lip
      line(curve(-0.17, 0.17, (x) => -0.5 - talk + 0.6 * x * x - 0.04 * Math.cos((x / 0.17) * (Math.PI / 2))), 0.55) // lower lip

      // Eyes.
      for (const ex of [-0.3, 0.3]) {
        const [x, y] = proj([ex, 0.13, faceZ(ex, 0.13)])
        const rad = S * (0.09 + 0.02 * Math.sin(t * 2.2) + 0.04 * energy)
        const eg = ctx.createRadialGradient(x, y, 0, x, y, rad)
        eg.addColorStop(0, `rgba(236,254,255,${0.95 * bright})`)
        eg.addColorStop(0.25, `rgba(34,211,238,${0.6 * bright})`)
        eg.addColorStop(1, 'rgba(34,211,238,0)')
        ctx.fillStyle = eg
        ctx.beginPath()
        ctx.arc(x, y, rad, 0, Math.PI * 2)
        ctx.fill()
      }

      // Particles orbiting the head.
      for (const p of parts) {
        const a = p.a + t * p.s * (1 + energy)
        const [x, y, z] = proj([Math.cos(a) * p.r, p.y + Math.sin(a) * p.tilt + Math.sin(t * 0.5 + p.a) * 0.05, Math.sin(a) * p.r])
        const al = (0.25 + 0.5 * (z + 1) / 2) * bright
        ctx.fillStyle = `rgba(103,232,249,${al})`
        ctx.beginPath()
        ctx.arc(x, y, p.size * (0.7 + 0.3 * (z + 1)), 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.globalCompositeOperation = 'source-over'
      raf = requestAnimationFrame(draw) // keeps drawing so a resize (which clears the canvas) never leaves it blank
    }
    raf = requestAnimationFrame(draw)
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
    }
  }, [])

  return (
    <canvas
      ref={ref}
      role="img"
      aria-label="JARVIS 홀로그램 아바타"
      data-testid="holo-avatar"
      className={`[filter:drop-shadow(0_0_12px_rgb(34_211_238/0.45))] ${className}`}
    />
  )
}
