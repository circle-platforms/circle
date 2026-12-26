// What was worked out for a text, kept while it is asked for. Two generations: when the newer
// one is full it takes the place of the older one, so what goes is what nobody asked for since.
export class Kept<Value> {
  private older = new Map<string, Value>();
  private newer = new Map<string, Value>();
  private held = 0;
  /**
   * `limit`: the characters of the keys that one generation holds, a few more counted for each
   * entry. What the values take is not counted, and rows take more than their text.
   */
  constructor(private readonly limit: number) {}
  get(key: string): Value | undefined {
    const value = this.newer.get(key);
    if (value !== undefined) return value;
    const old = this.older.get(key);
    if (old !== undefined) this.set(key, old);
    return old;
  }
  /** The value kept for `key`, or what `make` works out, kept from now on. */
  of(key: string, make: () => Value): Value {
    let value = this.get(key);
    if (value === undefined) this.set(key, (value = make()));
    return value;
  }
  set(key: string, value: Value): void {
    const size = key.length + 32;
    if (this.held + size > this.limit) {
      this.older = this.newer;
      this.newer = new Map();
      this.held = 0;
    }
    this.newer.set(key, value);
    this.held += size;
  }
}
