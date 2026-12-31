// kairos/protocol/math — Bit-identical IEEE-754 trig, atan2, and hypot across Bun (JSC), Node (V8), and browsers.
// Uses ONLY +, -, *, /, Math.abs, Math.round, Math.trunc, and Math.sqrt (all IEEE-754 exact to 0.5 ULP).

const TWO_PI = 2 * Math.PI;
const INV_HALF_PI = 0.6366197723675814;
const HALF_PI_HI = 1.5707963267341256;
const HALF_PI_LO = 6.077100506506192e-11;
const HALF_PI = Math.PI / 2;
const QUARTER_PI = Math.PI / 4;
const TAN_PI_8 = Math.SQRT2 - 1;
const MAX_EXACT_REDUCTION = 1e9;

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

function cosKernel(r: number): number {
  const r2 = r * r;
  return (
    1 +
    r2 *
      (-0.5 +
        r2 * (1 / 24 + r2 * (-1 / 720 + r2 * (1 / 40320 + r2 * (-1 / 3628800 + r2 * (1 / 479001600))))))
  );
}

function reduceAngle(rad: number): { readonly q: number; readonly r: number } {
  const wrapped = Math.abs(rad) > MAX_EXACT_REDUCTION ? rad % TWO_PI : rad;
  const k = Math.round(wrapped * INV_HALF_PI);
  const r = wrapped - k * HALF_PI_HI - k * HALF_PI_LO;
  return { q: ((k % 4) + 4) % 4, r };
}

export function detSin(rad: number): number {
  if (!Number.isFinite(rad)) return Number.NaN;
  const { q, r } = reduceAngle(rad);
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
  const { q, r } = reduceAngle(rad);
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

// Accurate atan(u) for |u| <= tan(pi/8) via odd Taylor series (error < 1e-10 across full range)
function atanSmall(u: number): number {
  const u2 = u * u;
  return (
    u *
    (1 +
      u2 *
        (-1 / 3 +
          u2 *
            (1 / 5 +
              u2 *
                (-1 / 7 +
                  u2 *
                    (1 / 9 +
                      u2 *
                        (-1 / 11 +
                          u2 *
                            (1 / 13 +
                              u2 * (-1 / 15 + u2 * (1 / 17 + u2 * (-1 / 19 + u2 * (1 / 21)))))))))))
  );
}

function atanUnit(t: number): number {
  if (t <= TAN_PI_8) return atanSmall(t);
  return QUARTER_PI + atanSmall((t - 1) / (t + 1));
}

export function detAtan2(y: number, x: number): number {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return Number.NaN;
  if (x === 0 && y === 0) return 0;
  const ax = Math.abs(x);
  const ay = Math.abs(y);
  const angle = ax >= ay ? atanUnit(ay / ax) : HALF_PI - atanUnit(ax / ay);
  if (x >= 0) return y < 0 ? -angle : angle;
  return y < 0 ? angle - Math.PI : Math.PI - angle;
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
