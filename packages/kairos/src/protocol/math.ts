// kairos/protocol/math — Cross-engine bit-identical IEEE-754 trig & hypot (identical in Bun JSC, Node V8, and browsers).
// Uses ONLY +, -, *, /, Math.abs, Math.round, and Math.sqrt (all mandated to 0.5 ULP by IEEE-754).

const INV_HALF_PI = 0.6366197723675814; // 2 / pi
const HALF_PI_HI = 1.5707963267341256; // high 33 bits of pi/2
const HALF_PI_LO = 6.077100506506192e-11; // residual pi/2 - HALF_PI_HI

// Minimax polynomial for sin(r) on [-pi/4, pi/4]
function sinKernel(r: number): number {
  const r2 = r * r;
  return (
    r *
    (1 +
      r2 *
        (-1 / 6 +
          r2 * (1 / 120 + r2 * (-1 / 5040 + r2 * (1 / 362880 + r2 * (-1 / 39916800 + r2 * (1 / 6227020800)))))))
  );
}

// Minimax polynomial for cos(r) on [-pi/4, pi/4]
function cosKernel(r: number): number {
  const r2 = r * r;
  return (
    1 +
    r2 *
      (-0.5 +
        r2 * (1 / 24 + r2 * (-1 / 720 + r2 * (1 / 40320 + r2 * (-1 / 3628800 + r2 * (1 / 479001600))))))
  );
}

export function detSin(rad: number): number {
  if (!Number.isFinite(rad)) return Number.NaN;
  const k = Math.round(rad * INV_HALF_PI);
  const r = rad - k * HALF_PI_HI - k * HALF_PI_LO;
  const q = ((k % 4) + 4) % 4;
  switch (q) {
    case 0:
      return sinKernel(r);
    case 1:
      return cosKernel(r);
    case 2:
      return -sinKernel(r);
    default:
      return -cosKernel(r);
  }
}

export function detCos(rad: number): number {
  if (!Number.isFinite(rad)) return Number.NaN;
  const k = Math.round(rad * INV_HALF_PI);
  const r = rad - k * HALF_PI_HI - k * HALF_PI_LO;
  const q = ((k % 4) + 4) % 4;
  switch (q) {
    case 0:
      return cosKernel(r);
    case 1:
      return -sinKernel(r);
    case 2:
      return -cosKernel(r);
    default:
      return sinKernel(r);
  }
}

export function detHypot2(a: number, b: number): number {
  const ax = Math.abs(a);
  const ay = Math.abs(b);
  const max = ax >= ay ? ax : ay;
  if (max === 0) return 0;
  if (!Number.isFinite(max)) return max;
  const s1 = ax / max;
  const s2 = ay / max;
  return max * Math.sqrt(s1 * s1 + s2 * s2);
}

export function detHypot3(a: number, b: number, c: number): number {
  const ax = Math.abs(a);
  const ay = Math.abs(b);
  const az = Math.abs(c);
  const max = Math.max(ax, ay, az);
  if (max === 0) return 0;
  if (!Number.isFinite(max)) return max;
  const s1 = ax / max;
  const s2 = ay / max;
  const s3 = az / max;
  return max * Math.sqrt(s1 * s1 + s2 * s2 + s3 * s3);
}
