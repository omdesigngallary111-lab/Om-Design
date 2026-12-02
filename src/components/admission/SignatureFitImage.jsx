import { useEffect, useRef } from 'react'

/**
 * Crops signature pad whitespace (white / near-white) then paints the ink
 * into a fixed-size slot with contain-fit. Keeps print field dimensions
 * unchanged while making the strokes readable. Canvas pixels are also
 * reliable for html2canvas PDF export (unlike CSS transform scale).
 */
function findInkBounds(ctx, width, height) {
  const { data } = ctx.getImageData(0, 0, width, height)
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1

  // Treat near-white / transparent as empty pad background.
  const isInk = (i) => {
    const r = data[i]
    const g = data[i + 1]
    const b = data[i + 2]
    const a = data[i + 3]
    if (a < 20) return false
    return r < 245 || g < 245 || b < 245
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      if (!isInk(i)) continue
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
    }
  }

  if (maxX < minX || maxY < minY) return null

  // Small padding so strokes are not flush against the slot edge.
  const pad = Math.max(2, Math.round(Math.min(width, height) * 0.02))
  return {
    x: Math.max(0, minX - pad),
    y: Math.max(0, minY - pad),
    w: Math.min(width, maxX + pad + 1) - Math.max(0, minX - pad),
    h: Math.min(height, maxY + pad + 1) - Math.max(0, minY - pad),
  }
}

/** Push soft gray stroke pixels toward solid black; leave transparent bg alone. */
function darkenInk(ctx, width, height) {
  const img = ctx.getImageData(0, 0, Math.floor(width), Math.floor(height))
  const { data } = img
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3]
    if (a < 8) continue
    const r = data[i]
    const g = data[i + 1]
    const b = data[i + 2]
    // Skip near-white leftovers from the pad background.
    if (r > 248 && g > 248 && b > 248) {
      data[i + 3] = 0
      continue
    }
    // Darken midtones harder so thin anti-aliased edges stay visible in print.
    const lum = (r + g + b) / 3
    const t = Math.min(1, Math.max(0, (245 - lum) / 245))
    const ink = Math.round(255 * (1 - Math.pow(t, 0.55)))
    data[i] = ink
    data[i + 1] = ink
    data[i + 2] = ink
    data[i + 3] = Math.min(255, Math.round(a * (0.75 + 0.25 * t) + 40 * t))
  }
  ctx.putImageData(img, 0, 0)
}

export default function SignatureFitImage({ src, alt = '' }) {
  const wrapRef = useRef(null)
  const canvasRef = useRef(null)

  useEffect(() => {
    const wrap = wrapRef.current
    const canvas = canvasRef.current
    if (!wrap || !canvas || !src) return

    let cancelled = false
    const img = new Image()
    img.crossOrigin = 'anonymous'

    const paint = () => {
      if (cancelled) return
      const w = Math.max(1, Math.floor(wrap.clientWidth))
      const h = Math.max(1, Math.floor(wrap.clientHeight))
      if (!img.naturalWidth || !img.naturalHeight) return

      // Measure ink on an offscreen canvas at source resolution.
      const probe = document.createElement('canvas')
      probe.width = img.naturalWidth
      probe.height = img.naturalHeight
      const probeCtx = probe.getContext('2d', { willReadFrequently: true })
      if (!probeCtx) return
      probeCtx.drawImage(img, 0, 0)
      const bounds = findInkBounds(probeCtx, probe.width, probe.height)

      const dpr = Math.min(2.5, Math.max(2, window.devicePixelRatio || 1))
      canvas.width = Math.floor(w * dpr)
      canvas.height = Math.floor(h * dpr)
      canvas.style.width = `${w}px`
      canvas.style.height = `${h}px`
      canvas.dataset.signatureReady = '1'

      const ctx = canvas.getContext('2d')
      if (!ctx) return

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, w, h)

      const sx = bounds?.x ?? 0
      const sy = bounds?.y ?? 0
      const sw = bounds?.w ?? img.naturalWidth
      const sh = bounds?.h ?? img.naturalHeight

      const scale = Math.min(w / sw, h / sh)
      const dw = sw * scale
      const dh = sh * scale
      // Sit the signature on the dotted baseline (bottom-center of the slot).
      const dx = (w - dw) / 2
      const dy = Math.max(0, h - dh)

      // Draw cropped ink, then push soft gray anti-alias toward solid black
      // so print/PDF strokes read like pen ink (helps existing signatures too).
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh)
      // Darken in device pixels (full buffer), not CSS space.
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      darkenInk(ctx, canvas.width, canvas.height)
    }

    img.onload = paint
    img.onerror = () => {
      if (canvas) canvas.dataset.signatureReady = '0'
    }
    img.src = src

    const ro = new ResizeObserver(() => {
      if (img.complete && img.naturalWidth > 0) paint()
    })
    ro.observe(wrap)

    requestAnimationFrame(() => requestAnimationFrame(paint))

    return () => {
      cancelled = true
      ro.disconnect()
    }
  }, [src])

  return (
    <div ref={wrapRef} className="signature-fit-wrap">
      <canvas
        ref={canvasRef}
        className="signature-fit-canvas"
        aria-label={alt}
        data-signature-ready="0"
      />
    </div>
  )
}
