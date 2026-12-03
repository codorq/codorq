export function embedTextLocalHash(text: string, dims: number): number[] {
  const dimension = Number.isFinite(dims) && dims > 0 ? Math.floor(dims) : 384
  const vector = new Array<number>(dimension).fill(0)
  const tokens = tokenize(text)

  for (const token of tokens) {
    const h1 = fnv1a32(token)
    const h2 = fnv1a32(`sign:${token}`)
    const index = h1 % dimension
    const sign = h2 % 2 === 0 ? 1 : -1
    vector[index] += sign
  }

  const norm = vectorNorm(vector)
  if (norm === 0) return vector
  return vector.map((value) => value / norm)
}

export function vectorNorm(vector: number[]): number {
  let sum = 0
  for (const value of vector) {
    sum += value * value
  }
  return Math.sqrt(sum)
}

export function cosineSimilarityNormalized(
  leftNormalized: number[],
  rightNormalized: number[]
): number {
  const len = Math.min(leftNormalized.length, rightNormalized.length)
  let dot = 0
  for (let i = 0; i < len; i += 1) {
    dot += leftNormalized[i] * rightNormalized[i]
  }
  return dot
}

function tokenize(text: string): string[] {
  const out: string[] = []
  const matches = text.toLowerCase().match(/[a-z0-9]{2,}/g)
  if (!matches) return out
  for (const token of matches) {
    out.push(token)
  }
  return out
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}
