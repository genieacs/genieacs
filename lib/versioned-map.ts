const NONEXISTENT = Symbol();
const UNDEFINED: undefined = undefined;

interface Revisions<V> {
  [rev: number]: V;
  delete?: number;
}

export default class VersionedMap<K, V> {
  declare private _sizeDiff: number[];
  declare private _revision: number;
  declare private map: Map<K, (V | symbol)[]>;
  declare private sizeOf?: (key: K, value: V) => number;
  // Sum of sizeOf() over each key's latest value
  declare public dataSize: number;
  declare public dirty: number;

  public constructor(sizeOf?: (key: K, value: V) => number) {
    this._sizeDiff = [0];
    this._revision = 0;
    this.map = new Map();
    this.sizeOf = sizeOf;
    this.dataSize = 0;
    this.dirty = 0;
  }

  private entrySize(key: K, value: V | symbol): number {
    if (!this.sizeOf || value === NONEXISTENT) return 0;
    return this.sizeOf(key, value as V);
  }

  public get size(): number {
    return this.map.size + this._sizeDiff[this.revision];
  }

  public get revision(): number {
    return this._revision;
  }

  public set revision(rev: number) {
    for (let i = this._sizeDiff.length; i <= rev; ++i)
      this._sizeDiff[i] = this._sizeDiff[i - 1];

    this._revision = rev;
  }

  public get(key: K, rev = this._revision): V | undefined {
    const revisions = this.map.get(key);
    if (!revisions) return UNDEFINED;

    const v = revisions[Math.min(revisions.length - 1, rev)];
    if (v === NONEXISTENT) return UNDEFINED;
    return v as V;
  }

  public has(key: K, rev = this._revision): boolean {
    const revisions = this.map.get(key);
    if (!revisions) return false;

    const v = revisions[Math.min(revisions.length - 1, rev)];
    if (v === NONEXISTENT) return false;
    return true;
  }

  public set(key: K, value: V, rev = this._revision): this | null {
    let revisions = this.map.get(key);
    if (!revisions) {
      this.dirty |= 1 << rev;
      for (let i = 0; i < rev; ++i) this._sizeDiff[i] -= 1;

      revisions = [];
      for (let i = 0; i < rev; ++i) revisions[i] = NONEXISTENT;
      revisions[rev] = value;
      this.map.set(key, revisions);
      this.dataSize += this.entrySize(key, value);
      return this;
    }

    // Can't modify old revisions
    if (rev < revisions.length - 1) return null;

    const old = revisions[revisions.length - 1];

    this.dirty |= 1 << rev;
    if (old === NONEXISTENT) ++this._sizeDiff[rev];

    for (let i = revisions.length; i < rev; ++i) revisions[i] = old;
    revisions[rev] = value;
    this.dataSize += this.entrySize(key, value) - this.entrySize(key, old);

    return this;
  }

  public delete(key: K, rev = this._revision): boolean {
    const revisions = this.map.get(key);
    if (!revisions) return false;

    // Can't modify old revisions
    if (rev < revisions.length - 1)
      throw new Error("Cannot modify old revisions");

    const old = revisions[revisions.length - 1];
    if (old === NONEXISTENT) return false;

    this.dirty |= 1 << rev;
    --this._sizeDiff[rev];

    for (let i = revisions.length; i < rev; ++i) revisions[i] = old;
    revisions[rev] = NONEXISTENT;
    this.dataSize -= this.entrySize(key, old);

    return true;
  }

  public getRevisions(key: K): Revisions<V> | undefined {
    const revisions = this.map.get(key);
    if (!revisions) return undefined;

    const res: Revisions<V> = {};

    let prev: V | symbol = NONEXISTENT;
    for (const [i, v] of revisions.entries()) {
      if (v === prev) continue;
      if (v === NONEXISTENT) res.delete = (res.delete ?? 0) | (1 << i);
      else res[i] = v as V;
      prev = v;
    }

    if (prev === NONEXISTENT && !res.delete) return undefined;

    return res;
  }

  public setRevisions(key: K, revisionsObj: Revisions<V>): void {
    const del = revisionsObj.delete || 0;
    const mutations = Object.keys(revisionsObj).reduce(
      (acc, cur) => (cur === "delete" ? acc : acc | (1 << +cur)),
      del,
    );

    if (!mutations) return;

    const revisions = [];

    let prev: V | symbol = NONEXISTENT;
    for (let i = 0; i < 32 && mutations >> i; ++i) {
      let v: V | symbol = prev;
      if (del & (1 << i)) v = NONEXISTENT;
      else if (i in revisionsObj) v = revisionsObj[i];
      if (v !== prev) this.dirty |= 1 << i;
      revisions[i] = v;
      prev = v;
    }

    const old = this.map.get(key);
    if (old) this.dataSize -= this.entrySize(key, old[old.length - 1]);
    this.dataSize += this.entrySize(key, prev);
    this.map.set(key, revisions);
  }

  public getDiff(key: K): [V | undefined, V | undefined] {
    const revisions = this.map.get(key);
    if (!revisions) return [UNDEFINED, UNDEFINED];
    let first: V | symbol | undefined = revisions[0];
    if (first === NONEXISTENT) first = UNDEFINED;
    let last: V | symbol | undefined = revisions[revisions.length - 1];
    if (last === NONEXISTENT) last = UNDEFINED;
    return [first as V, last as V];
  }

  public *diff(): IterableIterator<[K, V, V]> {
    for (const [key, revisions] of this.map) {
      if (revisions.length <= 1) continue;
      let first: V | symbol | undefined = revisions[0];
      let last: V | symbol | undefined = revisions[revisions.length - 1];
      if (first === NONEXISTENT && last === NONEXISTENT) continue;
      if (first === NONEXISTENT) first = UNDEFINED;
      if (last === NONEXISTENT) last = UNDEFINED;
      yield [key, first as V, last as V];
    }
  }

  public collapse(revision: number): void {
    if (this._sizeDiff.length <= revision) return;

    this._sizeDiff[revision] = this._sizeDiff[this._sizeDiff.length - 1];
    this._sizeDiff.splice(revision + 1, this._sizeDiff.length);

    const d = this.dirty >> revision;
    this.dirty = this.dirty ^ (d << revision);
    this.dirty |= +!!d << revision;

    for (const [k, v] of this.map) {
      const l = v.length - 1;
      if (l <= revision) continue;
      const last = v[l];
      v.splice(revision, l - revision);

      if (last === NONEXISTENT && !v.some((vv) => vv !== NONEXISTENT))
        this.map.delete(k);
    }
  }

  // Discard the revisions after the given one
  public revert(revision: number): void {
    this._sizeDiff.splice(revision + 1);
    this.dirty &= (2 << revision) - 1;

    for (const [k, v] of this.map) {
      if (v.length <= revision + 1) continue;
      this.dataSize +=
        this.entrySize(k, v[revision]) - this.entrySize(k, v[v.length - 1]);
      v.splice(revision + 1);
      if (!v.some((vv) => vv !== NONEXISTENT)) this.map.delete(k);
    }
  }

  public *[Symbol.iterator](): IterableIterator<[K, V]> {
    for (const [key, revisions] of this.map) {
      const last = revisions[revisions.length - 1];
      if (last === NONEXISTENT) continue;
      yield [key, last as V];
    }
  }
}
