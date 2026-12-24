import crypto from 'node:crypto';
import type { CacheHitType } from '../types.ts';

export interface CachedPayload {
  output: string;
  provider: string;
  model: string;
  tokensUsed: number;
  originalCostUsd: number;
}

interface CacheEntry {
  keyHash: string;
  namespace: string;
  normalizedPrompt: string;
  rawPrompt: string;
  vector: Float32Array;
  payload: CachedPayload;
  createdAtMs: number;
  expiresAtMs: number;
  hits: number;
}

export interface CacheLookupResult {
  hit: boolean;
  type: CacheHitType;
  similarity: number;
  payload?: CachedPayload;
  matchedPrompt?: string;
}

const VECTOR_DIM = 256;

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'to', 'of', 'in', 'on', 'at', 'for', 'with', 'by', 'about', 'into',
  'how', 'do', 'does', 'did', 'can', 'could', 'would', 'should', 'please',
  'me', 'my', 'i', 'we', 'our', 'you', 'your', 'it', 'this', 'that',
  'what', 'tell', 'give', 'explain', 'steps', 'way', 'guide', 'help'
]);

/**
 * Lightweight deterministic English suffix stemmer for semantic token alignment.
 */
function stemWord(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith('ies') && word.length > 4) return word.slice(0, -3) + 'y';
  if (word.endsWith('ing') && word.length > 5) return word.slice(0, -3);
  if (word.endsWith('tion') && word.length > 5) return word.slice(0, -4) + 't';
  if (word.endsWith('ment') && word.length > 6) return word.slice(0, -4);
  if (word.endsWith('ed') && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('es') && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss') && word.length > 3) return word.slice(0, -1);
  return word;
}

/**
 * FNV-1a 32-bit hash for fast signed feature hashing (Weinberger et al. trick).
 */
function fnv1a32(str: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Embeds text into a 256-dim L2-normalized vector using stemmed content tokens,
 * sorted token pairs (order-invariant context), and character 4-grams (typo resilience).
 */
export function embedText(text: string): Float32Array {
  const vec = new Float32Array(VECTOR_DIM);
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return vec;

  const rawTokens = cleaned.split(' ');
  const contentStems: string[] = [];

  for (const tok of rawTokens) {
    if (!tok) continue;
    const isStop = STOP_WORDS.has(tok);
    const stem = stemWord(tok);
    const weight = isStop ? 0.15 : 1.0;

    addFeature(vec, `w:${stem}`, weight);

    if (!isStop) {
      contentStems.push(stem);
      // Add character 3-grams on content stems for morphological & typo similarity
      if (stem.length >= 4) {
        for (let i = 0; i <= stem.length - 3; i++) {
          addFeature(vec, `c3:${stem.slice(i, i + 3)}`, 0.25);
        }
      }
    }
  }

  // Order-invariant semantic co-occurrence pairs among content words
  const uniqueStems = Array.from(new Set(contentStems)).sort();
  for (let i = 0; i < uniqueStems.length; i++) {
    for (let j = i + 1; j < Math.min(uniqueStems.length, i + 4); j++) {
      addFeature(vec, `pair:${uniqueStems[i]}_${uniqueStems[j]}`, 0.65);
    }
  }

  // L2 normalize so dot product == cosine similarity
  let normSq = 0;
  for (let i = 0; i < VECTOR_DIM; i++) {
    normSq += vec[i] * vec[i];
  }
  if (normSq > 0) {
    const invNorm = 1 / Math.sqrt(normSq);
    for (let i = 0; i < VECTOR_DIM; i++) {
      vec[i] *= invNorm;
    }
  }
  return vec;
}

function addFeature(vec: Float32Array, feature: string, weight: number): void {
  const h1 = fnv1a32(feature, 0x811c9dc5);
  const h2 = fnv1a32(feature, 0x9e3779b9);
  const idx = h1 % VECTOR_DIM;
  const sign = (h2 & 1) === 0 ? 1 : -1;
  vec[idx] += sign * weight;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < VECTOR_DIM; i++) {
    dot += a[i] * b[i];
  }
  return Math.max(-1, Math.min(1, dot));
}

/**
 * Two-Tier Response Cache:
 *  - Tier 1: O(1) Canonical SHA-256 Exact Match
 *  - Tier 2: Cosine-Similarity Semantic Vector Match (>= similarityThreshold)
 * Enforces bounded memory via LRU (Least Recently Used) eviction + TTL expiration.
 */
export class SemanticResponseCache {
  // JS Map preserves insertion order; deleting & re-inserting moves item to MRU tail
  private readonly store = new Map<string, CacheEntry>();
  private maxEntries: number;
  private ttlMs: number;
  private similarityThreshold: number;
  private readonly nowFn: () => number;

  private exactHits = 0;
  private semanticHits = 0;
  private misses = 0;

  constructor(options?: {
    maxEntries?: number;
    ttlMs?: number;
    similarityThreshold?: number;
    nowFn?: () => number;
  }) {
    this.maxEntries = options?.maxEntries ?? 500;
    this.ttlMs = options?.ttlMs ?? 10 * 60 * 1000;
    this.similarityThreshold = options?.similarityThreshold ?? 0.78;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  public updateConfig(config: {
    similarityThreshold?: number;
    ttlMs?: number;
    maxEntries?: number;
  }): void {
    if (config.similarityThreshold !== undefined) {
      this.similarityThreshold = Math.max(0.5, Math.min(0.99, config.similarityThreshold));
    }
    if (config.ttlMs !== undefined) {
      this.ttlMs = Math.max(1000, config.ttlMs);
    }
    if (config.maxEntries !== undefined) {
      this.maxEntries = Math.max(10, config.maxEntries);
      this.evictIfNeeded();
    }
  }

  public getConfig(): {
    similarityThreshold: number;
    ttlMs: number;
    maxEntries: number;
  } {
    return {
      similarityThreshold: this.similarityThreshold,
      ttlMs: this.ttlMs,
      maxEntries: this.maxEntries,
    };
  }

  private normalizeCanonical(prompt: string): string {
    return prompt.trim().toLowerCase().replace(/\s+/g, ' ');
  }

  private computeHash(namespace: string, normalizedPrompt: string): string {
    return crypto
      .createHash('sha256')
      .update(`${namespace}::${normalizedPrompt}`)
      .digest('hex');
  }

  public lookup(namespace: string, prompt: string): CacheLookupResult {
    const now = this.nowFn();
    const normalized = this.normalizeCanonical(prompt);
    const exactKey = this.computeHash(namespace, normalized);

    // Tier 1: O(1) Exact Match
    const exactEntry = this.store.get(exactKey);
    if (exactEntry) {
      if (exactEntry.expiresAtMs <= now) {
        this.store.delete(exactKey);
      } else {
        this.promoteLru(exactKey, exactEntry);
        exactEntry.hits++;
        this.exactHits++;
        return {
          hit: true,
          type: 'EXACT',
          similarity: 1.0,
          payload: exactEntry.payload,
          matchedPrompt: exactEntry.rawPrompt,
        };
      }
    }

    // Tier 2: Semantic Vector Similarity Search within Namespace
    const queryVector = embedText(prompt);
    let bestEntry: CacheEntry | undefined;
    let bestKey = '';
    let bestScore = -1;

    for (const [key, entry] of this.store.entries()) {
      if (entry.expiresAtMs <= now) {
        this.store.delete(key);
        continue;
      }
      if (entry.namespace !== namespace) continue;

      const sim = cosineSimilarity(queryVector, entry.vector);
      if (sim > bestScore) {
        bestScore = sim;
        bestEntry = entry;
        bestKey = key;
      }
    }

    if (bestEntry && bestScore >= this.similarityThreshold) {
      this.promoteLru(bestKey, bestEntry);
      bestEntry.hits++;
      this.semanticHits++;
      return {
        hit: true,
        type: 'SEMANTIC',
        similarity: Math.round(bestScore * 1000) / 1000,
        payload: bestEntry.payload,
        matchedPrompt: bestEntry.rawPrompt,
      };
    }

    this.misses++;
    return {
      hit: false,
      type: 'MISS',
      similarity: bestScore > 0 ? Math.round(bestScore * 1000) / 1000 : 0,
    };
  }

  public set(namespace: string, prompt: string, payload: CachedPayload): void {
    const now = this.nowFn();
    const normalized = this.normalizeCanonical(prompt);
    const keyHash = this.computeHash(namespace, normalized);
    const vector = embedText(prompt);

    if (this.store.has(keyHash)) {
      this.store.delete(keyHash);
    }

    const entry: CacheEntry = {
      keyHash,
      namespace,
      normalizedPrompt: normalized,
      rawPrompt: prompt,
      vector,
      payload,
      createdAtMs: now,
      expiresAtMs: now + this.ttlMs,
      hits: 0,
    };

    this.store.set(keyHash, entry);
    this.evictIfNeeded();
  }

  private promoteLru(key: string, entry: CacheEntry): void {
    this.store.delete(key);
    this.store.set(key, entry);
  }

  private evictIfNeeded(): void {
    while (this.store.size > this.maxEntries) {
      const lruKey = this.store.keys().next().value;
      if (lruKey === undefined) break;
      this.store.delete(lruKey);
    }
  }

  public clear(): void {
    this.store.clear();
    this.exactHits = 0;
    this.semanticHits = 0;
    this.misses = 0;
  }

  public stats(): {
    entries: number;
    maxEntries: number;
    exactHits: number;
    semanticHits: number;
    misses: number;
    hitRate: number;
    similarityThreshold: number;
  } {
    const total = this.exactHits + this.semanticHits + this.misses;
    return {
      entries: this.store.size,
      maxEntries: this.maxEntries,
      exactHits: this.exactHits,
      semanticHits: this.semanticHits,
      misses: this.misses,
      hitRate: total === 0 ? 0 : Math.round(((this.exactHits + this.semanticHits) / total) * 1000) / 10,
      similarityThreshold: this.similarityThreshold,
    };
  }
}
