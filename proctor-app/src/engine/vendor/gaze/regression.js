// Ridge regression with second-order polynomial terms. Pure functions, no dependencies.

/** [1, f0..fn, f_i*f_j for i<=j] */
export function expandPoly2(f) {
  const out = [1, ...f];
  for (let i = 0; i < f.length; i++) {
    for (let j = i; j < f.length; j++) out.push(f[i] * f[j]);
  }
  return out;
}

/** [1, f0..fn, f_i^2] : no cross terms, so it cannot blow up on mixed extrapolation. */
export function expandQuadDiag(f) {
  return [1, ...f, ...f.map((v) => v * v)];
}

/** [1, f0..fn] */
export function expandLinear(f) {
  return [1, ...f];
}

export const MODEL_KINDS = ["linear", "quad-diag", "poly2"];
const EXPANDERS = { linear: expandLinear, "quad-diag": expandQuadDiag, poly2: expandPoly2 };

export function expandFeatures(kind, f) {
  const fn = EXPANDERS[kind];
  if (!fn) throw new Error(`Unknown model kind: ${kind}`);
  return fn(f);
}

/** Solve A x = B for square A (n x n) and B (n x m) by Gaussian elimination with partial pivoting. */
export function solveLinear(A, B) {
  const n = A.length;
  const M = A.map((row, i) => [...row, ...B[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-14) throw new Error("Singular matrix");
    [M[col], M[pivot]] = [M[pivot], M[col]];
    for (let r = col + 1; r < n; r++) {
      const k = M[r][col] / M[col][col];
      if (k === 0) continue;
      for (let c = col; c < M[r].length; c++) M[r][c] -= k * M[col][c];
    }
  }
  const m = B[0].length;
  const X = Array.from({ length: n }, () => new Array(m).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let k = 0; k < m; k++) {
      let s = M[i][n + k];
      for (let j = i + 1; j < n; j++) s -= M[i][j] * X[j][k];
      X[i][k] = s / M[i][i];
    }
  }
  return X;
}

/**
 * samples: [{ f: number[], y: [x, y], w?: number }]
 * Features are standardised (mean/std stored in the model) so lambda is scale independent.
 * The bias term is not penalised. `lambda` is absolute (it is added to the diagonal of A, which sums over
 * all samples), so callers that want a "relative" penalty pass multiplier * n_samples.
 * kind defaults to "poly2" so old callers keep working.
 */
export function fitRidge(samples, { lambda = 1e-3, kind = "poly2" } = {}) {
  if (!samples.length) throw new Error("No samples");
  const d = samples[0].f.length;
  const mean = new Array(d).fill(0);
  const std = new Array(d).fill(0);
  for (const s of samples) for (let i = 0; i < d; i++) mean[i] += s.f[i] / samples.length;
  for (const s of samples) for (let i = 0; i < d; i++) std[i] += (s.f[i] - mean[i]) ** 2 / samples.length;
  for (let i = 0; i < d; i++) std[i] = Math.sqrt(std[i]) || 1;

  const phis = samples.map((s) => expandFeatures(kind, s.f.map((v, i) => (v - mean[i]) / std[i])));
  const p = phis[0].length;
  const A = Array.from({ length: p }, () => new Array(p).fill(0));
  const B = Array.from({ length: p }, () => [0, 0]);
  samples.forEach((s, n) => {
    const w = s.w ?? 1;
    const phi = phis[n];
    for (let i = 0; i < p; i++) {
      B[i][0] += w * phi[i] * s.y[0];
      B[i][1] += w * phi[i] * s.y[1];
      for (let j = 0; j < p; j++) A[i][j] += w * phi[i] * phi[j];
    }
  });
  for (let i = 1; i < p; i++) A[i][i] += lambda;
  A[0][0] += 1e-12; // keep the system numerically non-singular
  const coef = solveLinear(A, B);
  return { type: `ridge-${kind}`, kind, lambda, mean, std, coef, n: samples.length };
}

export function predict(model, f) {
  const phi = expandFeatures(model.kind ?? "poly2", f.map((v, i) => (v - model.mean[i]) / model.std[i]));
  let x = 0;
  let y = 0;
  for (let i = 0; i < phi.length; i++) {
    x += phi[i] * model.coef[i][0];
    y += phi[i] * model.coef[i][1];
  }
  return [x, y];
}

/** Mean Euclidean error in normalised units (isotropic, treats x and y as the same scale). */
export function meanError(model, samples) {
  let sum = 0;
  for (const s of samples) {
    const [px, py] = predict(model, s.f);
    sum += Math.hypot(px - s.y[0], py - s.y[1]);
  }
  return sum / samples.length;
}
